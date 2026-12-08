#!/usr/bin/env python3
"""Run the till worth migration in an isolated socket-only PostgreSQL database.

supabase/migrations/20261208100000_voucher_till_set_value.sql adds voucher_till_set_redeemed_value: the
till says what a voucher it used now takes off its order (Peter, 8 December 2026). The harness builds
the voucher tables and loads voucher_generate_batch and voucher_redeem by cutting them out of the
migrations that define them (never a copy), as voucher-till-undo-postgres.py does, then proves:

  1. a rolled-back run leaves no function behind, and the migration runs twice without error;
  2. a voucher redeemed by the till for 1000 is set to 600 by the same reference: redeemed_value_pence
     600, status, redeemed_at and transaction_ref unchanged, one 'edited' event with channel till,
     the reference, and before 1000 and after 600;
  3. the same key again is an idempotent replay and adds no event; a new key with the amount already
     held is done and adds no event; a new key with a new amount changes it again; an older revision
     landing late is answered as done and leaves the newer amount;
  4. a different reference gives TRANSACTION_MISMATCH, an iPad redemption (no reference) too, and the
     amount stays as it was;
  5. an issued voucher gives NOT_REDEEMED, an unknown number NOT_FOUND, and a missing reference, key,
     or an amount below 0 or over 1,000,000 gives VALIDATION_ERROR;
  6. two sessions: a late send for reference A waits on the row lock while another session puts the
     voucher back and redeems it for reference B, then gets TRANSACTION_MISMATCH, and B's amount stays;
  7. EXECUTE is refused to anon and authenticated and allowed to service_role; the function is
     SECURITY DEFINER with search_path = public.

Run with: LC_ALL=C python3 scripts/testing/voucher-till-worth-postgres.py
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATIONS = ROOT / 'supabase/migrations'
FOUNDATION = MIGRATIONS / '20260802000001_voucher_foundation.sql'
RPCS = MIGRATIONS / '20260802000002_voucher_rpcs.sql'
LIFECYCLE = MIGRATIONS / '20261102210508_return_visit_lifecycle.sql'
QR_MIGRATION = MIGRATIONS / '20261207100000_voucher_till_qr.sql'
WORTH_MIGRATION = MIGRATIONS / '20261208100000_voucher_till_set_value.sql'

USER = '22222222-2222-4222-8222-222222222222'
EMPLOYEE = '33333333-3333-4333-8333-333333333333'
ORDER_A = 'till:7:aaaaaaaa-0000-4000-8000-00000000000a'
ORDER_B = 'till:8:bbbbbbbb-0000-4000-8000-00000000000b'

SETUP = """
create extension pgcrypto;
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create table public.employees (employee_id uuid primary key);
create table public.events (id uuid primary key);
create table public.customers (id uuid primary key);
create function public.update_updated_at_column() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end; $$;
create function public.voucher_reminders_recompute(p_voucher_id uuid) returns void language plpgsql as $$ begin null; end; $$;
"""


def between(path: Path, start_marker: str, end_marker: str) -> str:
    text = path.read_text()
    start = text.index(start_marker)
    end = text.index(end_marker, start) + len(end_marker)
    return text[start:end]


def foundation_tables() -> str:
    """The seven table statements, without triggers, RLS, storage or seeds."""
    text = FOUNDATION.read_text()
    return text[text.index('create table public.voucher_types'):text.index('-- updated_at maintenance')]


def function_sql(path: Path, name_marker: str, end_marker: str) -> str:
    return between(path, name_marker, end_marker)


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='voucher-worth-pg-') as folder:
        work = Path(folder)
        socket = work / 'socket'
        socket.mkdir()
        cluster = work / 'db'
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([
            str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'),
            '-o', f"-k {socket} -c listen_addresses=''", '-w', 'start'
        ], check=True, capture_output=True)
        command = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1']

        def run(value: str) -> subprocess.CompletedProcess:
            return subprocess.run(command, input=value, text=True, capture_output=True)

        def sql(value: str) -> str:
            result = run(value)
            if result.returncode:
                raise RuntimeError(result.stderr)
            return result.stdout.strip()

        def refuses(value: str, message: str, label: str) -> None:
            result = run(value)
            if result.returncode == 0:
                raise AssertionError(f'{label}: expected an error containing {message!r}, got success')
            if message not in result.stderr:
                raise AssertionError(f'{label}: expected {message!r}, got {result.stderr!r}')
            print(f'PASS {label}')

        def check(value: str, expected: str, label: str) -> None:
            got = sql(value)
            if got != expected:
                raise AssertionError(f'{label}: expected {expected!r}, got {got!r}')
            print(f'PASS {label}')

        def call_json(value: str) -> dict:
            return json.loads(sql(value))

        def redeem(number: str, ref: str | None, key: str, pence: int | None = 1000) -> dict:
            ref_sql = 'null' if ref is None else f"'{ref}'"
            pence_sql = 'null' if pence is None else str(pence)
            return call_json(
                f"select public.voucher_redeem('{number}', '{EMPLOYEE}', 'Test Person', '{USER}', {ref_sql}, null, null, "
                f"'2026-12-05', 'foh', '{key}', {pence_sql})::text;")

        revisions = {'next': 0}

        def worth(number: str, ref: str | None, pence: int | None, key: str | None, revision: int | None = None) -> dict:
            ref_sql = 'null' if ref is None else f"'{ref}'"
            key_sql = 'null' if key is None else f"'{key}'"
            pence_sql = 'null' if pence is None else str(pence)
            if revision is None:
                revisions['next'] += 1
                revision = revisions['next']
            return call_json(
                f"select public.voucher_till_set_redeemed_value('{number}', {ref_sql}, {pence_sql}, {revision}, '{USER}', '{EMPLOYEE}', 'Test Person', {key_sql})::text;")

        def amount(number: str) -> str:
            return sql(f"select coalesce(redeemed_value_pence::text, 'null') from public.vouchers where voucher_number = '{number}';")

        def status(number: str) -> str:
            return sql(f"select status from public.vouchers where voucher_number = '{number}';")

        def events(number: str, action: str) -> int:
            return int(sql(f"select count(*) from public.voucher_events e join public.vouchers v on v.id = e.voucher_id "
                           f"where v.voucher_number = '{number}' and e.action = '{action}';"))

        try:
            sql(SETUP)
            sql(foundation_tables())
            # The live trigger (20260802000001, "updated_at maintenance"), so a backfill that touches
            # every voucher shows up as a changed updated_at.
            sql('create trigger vouchers_set_updated_at before update on public.vouchers for each row execute function public.update_updated_at_column();')
            # Columns the return-visit migration added that the functions read or write.
            sql("""alter table public.voucher_types add column discount_kind text not null default 'fixed', add column percent_off smallint;
                   alter table public.vouchers add column redeemed_value_pence integer;""")
            sql(function_sql(RPCS, 'create or replace function public.voucher_generate_batch(', '\n$func$;'))
            sql(function_sql(LIFECYCLE, 'create function public.voucher_redeem(', '\n$function$;'))
            sql(function_sql(LIFECYCLE, 'create or replace function public.voucher_undo_redeem(', '\n$function$;'))

            sql(QR_MIGRATION.read_text())
            sql("""insert into public.employees values ('""" + EMPLOYEE + """');
                   insert into public.terms_versions (version, effective_from, clauses) values ('v1', '2026-01-01', '[]'::jsonb);
                   insert into public.voucher_types (id, display_title, cover_title, value_pence, requires_booking, alcohol, entitlement_html, hero, copy, sort_order)
                   values ('test_type', 'Test voucher', 'Test voucher', 1000, false, false, '<p>Test</p>', '{}'::jsonb, '{}'::jsonb, 1);""")
            batch = call_json("select public.voucher_generate_batch('[{\"type_id\":\"test_type\",\"quantity\":6}]'::jsonb, 'batch', "
                              f"'{USER}', 'Test Person')::text;")
            numbers = batch['voucher_numbers']
            sql(f"update public.vouchers set status = 'issued', issued_at = now(), issued_by_name = 'Test Person', won_at_label = 'Test', expiry_date = '2027-12-31' where voucher_number in ({','.join(repr(n) for n in numbers)});")

            # 1. Rolled back, then twice.
            body = '\n'.join(line for line in WORTH_MIGRATION.read_text().splitlines() if line.strip() not in ('begin;', 'commit;'))
            sql('begin;\n' + body + '\nrollback;')
            check("select count(*) from pg_proc where proname = 'voucher_till_set_redeemed_value';",
                  '0', 'a rolled-back run leaves no function behind')
            sql(WORTH_MIGRATION.read_text())
            sql(WORTH_MIGRATION.read_text())
            print('PASS the migration runs a second time without error')

            n1, n2, n3, n4, n5, _n6 = numbers

            # 2. The till lowers what it took off.
            assert redeem(n1, ORDER_A, 'redeem-key-1')['success']
            before = sql(f"select status || '|' || redeemed_at::text || '|' || transaction_ref from public.vouchers where voucher_number = '{n1}';")
            result = worth(n1, ORDER_A, 600, 'worth-key-0001')
            assert result['success'] is True, result
            check(f"select redeemed_value_pence from public.vouchers where voucher_number = '{n1}';", '600', 'the new amount is stored')
            check(f"select status || '|' || redeemed_at::text || '|' || transaction_ref from public.vouchers where voucher_number = '{n1}';",
                  before, 'status, redeemed_at and the reference are unchanged')
            check(f"select e.source || '|' || (e.detail ->> 'channel') || '|' || (e.detail ->> 'transaction_ref') || '|' || (e.detail -> 'before' ->> 'redeemed_value_pence') || '|' || (e.detail -> 'after' ->> 'redeemed_value_pence') from public.voucher_events e join public.vouchers v on v.id = e.voucher_id where v.voucher_number = '{n1}' and e.action = 'edited';",
                  f'foh|till|{ORDER_A}|1000|600', 'one edited event with channel till, the reference and both amounts')

            # 3. Replay, then a newer send.
            replay = worth(n1, ORDER_A, 600, 'worth-key-0001', revision=1)
            assert replay['success'] is True and replay.get('idempotent_replay') is True, replay
            if events(n1, 'edited') != 1:
                raise AssertionError('a replay added an event')
            print('PASS the same key again is an idempotent replay with no new event')
            same = worth(n1, ORDER_A, 600, 'worth-key-0009')
            assert same['success'] is True and same.get('unchanged') is True, same
            if events(n1, 'edited') != 1:
                raise AssertionError('a send of the amount already held added an event')
            print('PASS a send of the amount already held, with a new key, is done and adds no event')
            assert worth(n1, ORDER_A, 450, 'worth-key-0002')['success']
            check(f"select redeemed_value_pence from public.vouchers where voucher_number = '{n1}';", '450', 'a newer send with a new key changes it again')
            if events(n1, 'edited') != 2:
                raise AssertionError('expected a second edited event')
            # An older send (revision 1, 900) landing after the newer one changes nothing.
            late = worth(n1, ORDER_A, 900, 'worth-key-0010', revision=1)
            assert late['success'] is True and late.get('stale') is True, late
            check(f"select redeemed_value_pence from public.vouchers where voucher_number = '{n1}';", '450', 'an older send landing late leaves the newer amount')
            if events(n1, 'edited') != 2:
                raise AssertionError('a late older send added an event')
            print('PASS an older revision landing late is answered as done and adds no event')

            # 4. Another order or the iPad.
            assert redeem(n2, ORDER_A, 'redeem-key-2')['success']
            result = worth(n2, ORDER_B, 300, 'worth-key-0003')
            assert result['success'] is False and result['error_code'] == 'TRANSACTION_MISMATCH', result
            assert amount(n2) == '1000'
            print('PASS a different reference gives TRANSACTION_MISMATCH and the amount stays')
            assert redeem(n3, None, 'redeem-key-3')['success']
            result = worth(n3, ORDER_A, 300, 'worth-key-0004')
            assert result['success'] is False and result['error_code'] == 'TRANSACTION_MISMATCH', result
            assert amount(n3) == '1000'
            print('PASS a voucher redeemed by the iPad gives TRANSACTION_MISMATCH')

            # 5. Other refusals.
            result = worth(n4, ORDER_A, 300, 'worth-key-0005')
            assert result['error_code'] == 'NOT_REDEEMED', result
            print('PASS an issued voucher gives NOT_REDEEMED')
            result = worth('AN-0000-0000', ORDER_A, 300, 'worth-key-0006')
            assert result['error_code'] == 'NOT_FOUND', result
            print('PASS an unknown number gives NOT_FOUND')
            for label, ref, pence, key in (
                ('a missing reference', None, 300, 'worth-key-0007'),
                ('a blank reference', '  ', 300, 'worth-key-0007'),
                ('a missing key', ORDER_A, 300, None),
                ('a missing amount', ORDER_A, None, 'worth-key-0007'),
                ('an amount below 0', ORDER_A, -1, 'worth-key-0007'),
                ('an amount over 1,000,000', ORDER_A, 1000001, 'worth-key-0007'),
            ):
                result = worth(n2, ref, pence, key)
                assert result['success'] is False and result['error_code'] == 'VALIDATION_ERROR', (label, result)
                print(f'PASS {label} gives VALIDATION_ERROR')
            for label, revision in (('a revision of 0', 0),):
                result = worth(n2, ORDER_A, 300, 'worth-key-0011', revision=revision)
                assert result['success'] is False and result['error_code'] == 'VALIDATION_ERROR', (label, result)
                print(f'PASS {label} gives VALIDATION_ERROR')
            assert amount(n2) == '1000'

            # 6. Two sessions: a late send for A must not change a voucher now held by B.
            assert redeem(n5, ORDER_A, 'redeem-key-5')['success']
            holder = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            holder.stdin.write(f"""begin;
select public.voucher_undo_redeem('{n5}', '{USER}', '{EMPLOYEE}', 'Test Person', false, 'iPad put it back', 'foh', 'ipad-undo-0001')::text;
select public.voucher_redeem('{n5}', '{EMPLOYEE}', 'Test Person', '{USER}', '{ORDER_B}', null, null, '2026-12-05', 'foh', 'redeem-key-5b', 800)::text;
select pg_sleep(3);
commit;
""")
            holder.stdin.close()
            time.sleep(1.0)
            started = time.monotonic()
            result = worth(n5, ORDER_A, 200, 'worth-key-0008')
            waited = time.monotonic() - started
            holder.wait(timeout=30)
            if holder.returncode:
                raise AssertionError('the holding session failed: ' + holder.stderr.read())
            assert waited > 1.0, f'the late send did not wait on the row lock ({waited:.2f}s)'
            assert result['success'] is False and result['error_code'] == 'TRANSACTION_MISMATCH', result
            check(f"select status || '|' || transaction_ref || '|' || redeemed_value_pence from public.vouchers where voucher_number = '{n5}';",
                  f'redeemed|{ORDER_B}|800', 'after the wait the newer order keeps its amount')
            print(f'PASS the late send waited {waited:.1f}s on the row lock, then was refused')

            # 7. Grants and definition.
            signature = 'public.voucher_till_set_redeemed_value(text, text, integer, integer, uuid, uuid, text, text)'
            check(f"select has_function_privilege('anon', '{signature}', 'EXECUTE');", 'f', 'anon cannot execute the function')
            check(f"select has_function_privilege('authenticated', '{signature}', 'EXECUTE');", 'f', 'authenticated cannot execute the function')
            check(f"select has_function_privilege('service_role', '{signature}', 'EXECUTE');", 't', 'service_role can execute the function')
            check(f"select prosecdef::text || '|' || coalesce(array_to_string(proconfig, ','), '') from pg_proc where oid = '{signature}'::regprocedure;",
                  'true|search_path=public', 'the function is SECURITY DEFINER with search_path = public')
            print('ALL PASS')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
