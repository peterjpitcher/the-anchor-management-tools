#!/usr/bin/env python3
"""Run the A14 voucher migration in an isolated socket-only PostgreSQL database.

supabase/migrations/20261207100000_voucher_till_qr.sql gives every voucher its own QR code, adds the
till's rules to voucher types, and adds voucher_till_undo_redeem (the till's undo, tied to the till's
transaction reference). The harness builds the voucher tables by cutting the CREATE TABLE statements out
of 20260802000001_voucher_foundation.sql, and loads voucher_generate_batch, voucher_redeem and
voucher_undo_redeem by cutting their function bodies out of the migrations that define them (never a
copy), then proves:

  1. a rolled-back run of the migration leaves the schema as it was;
  2. qr_code is filled for every row that existed before (used or not), unique, 32 lower-case hex,
     and a new voucher_generate_batch call fills it;
  3. a voucher redeemed with reference till:7:<id A> is put back by the same reference after more than
     60 seconds: status issued, redemption columns null, one undo_redeem event with channel = till;
  4. the same call again with the same key succeeds as an idempotent replay and adds no event;
  5. a different reference gives TRANSACTION_MISMATCH and the voucher stays redeemed;
  6. a voucher redeemed by the iPad (no reference) gives TRANSACTION_MISMATCH;
  7. an issued voucher with no earlier undo gives NOT_REDEEMED; an unknown number gives NOT_FOUND;
     missing reference or key gives VALIDATION_ERROR;
  8. two sessions: the till's late undo for reference A waits on the row lock while another session
     puts the voucher back and redeems it for reference B, then gets TRANSACTION_MISMATCH, and the
     voucher stays redeemed for B;
  9. the rules columns refuse a bad weekday, one-sided times and an over-long text, and accept good rules;
 10. EXECUTE is refused to anon and authenticated and allowed to service_role; the function is
     SECURITY DEFINER with search_path = public.
 11. (LA18, A5) with the live updated_at trigger on vouchers, the migration leaves every voucher's
     updated_at as it was, and a second run of the whole migration succeeds and changes no code.

Run with: LC_ALL=C python3 scripts/testing/voucher-till-undo-postgres.py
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
    with tempfile.TemporaryDirectory(prefix='voucher-till-pg-') as folder:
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

        def redeem(number: str, ref: str | None, key: str) -> dict:
            ref_sql = 'null' if ref is None else f"'{ref}'"
            return call_json(
                f"select public.voucher_redeem('{number}', '{EMPLOYEE}', 'Test Person', '{USER}', {ref_sql}, null, null, "
                f"'2026-12-05', 'foh', '{key}', null)::text;")

        def till_undo(number: str, ref: str | None, key: str | None) -> dict:
            ref_sql = 'null' if ref is None else f"'{ref}'"
            key_sql = 'null' if key is None else f"'{key}'"
            return call_json(
                f"select public.voucher_till_undo_redeem('{number}', {ref_sql}, '{USER}', '{EMPLOYEE}', 'Test Person', {key_sql})::text;")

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

            sql("""insert into public.employees values ('""" + EMPLOYEE + """');
                   insert into public.terms_versions (version, effective_from, clauses) values ('v1', '2026-01-01', '[]'::jsonb);
                   insert into public.voucher_types (id, display_title, cover_title, value_pence, requires_booking, alcohol, entitlement_html, hero, copy, sort_order)
                   values ('test_type', 'Test voucher', 'Test voucher', 1000, false, false, '<p>Test</p>', '{}'::jsonb, '{}'::jsonb, 1);""")
            batch = call_json("select public.voucher_generate_batch('[{\"type_id\":\"test_type\",\"quantity\":6}]'::jsonb, 'before', "
                              f"'{USER}', 'Test Person')::text;")
            numbers = batch['voucher_numbers']
            # Vouchers that existed before the migration, in different states.
            sql(f"update public.vouchers set status = 'issued', issued_at = now(), issued_by_name = 'Test Person', won_at_label = 'Test', expiry_date = '2027-12-31' where voucher_number in ({','.join(repr(n) for n in numbers[:5])});")
            sql(f"update public.vouchers set status = 'issued', issued_at = now(), issued_by_name = 'Test Person', won_at_label = 'Test', expiry_date = '2027-12-31' where voucher_number = '{numbers[5]}';")
            before_count = sql('select count(*) from public.vouchers;')
            sql("update public.vouchers set updated_at = '2026-01-01 00:00:00+00';")
            stamps_before = sql("select md5(string_agg(id::text || '=' || updated_at::text, ',' order by id)) from public.vouchers;")

            # 1. Rolled back, the migration leaves nothing behind.
            body = '\n'.join(line for line in QR_MIGRATION.read_text().splitlines() if line.strip() not in ('begin;', 'commit;'))
            sql('begin;\n' + body + '\nrollback;')
            check("select count(*) from information_schema.columns where table_name = 'vouchers' and column_name = 'qr_code';",
                  '0', 'a rolled-back run leaves no qr_code column behind')
            check("select count(*) from pg_proc where proname = 'voucher_till_undo_redeem';",
                  '0', 'a rolled-back run leaves no function behind')

            sql(QR_MIGRATION.read_text())

            # 11. No updated_at moved, and the whole migration runs again without error or change.
            check("select md5(string_agg(id::text || '=' || updated_at::text, ',' order by id)) from public.vouchers;", stamps_before,
                  'the migration leaves every voucher updated_at as it was')
            codes_before = sql("select md5(string_agg(id::text || '=' || qr_code, ',' order by id)) from public.vouchers;")
            sql(QR_MIGRATION.read_text())
            print('PASS the migration runs a second time without error')
            check("select md5(string_agg(id::text || '=' || qr_code, ',' order by id)) from public.vouchers;", codes_before,
                  'a second run changes no code')
            check("select md5(string_agg(id::text || '=' || updated_at::text, ',' order by id)) from public.vouchers;", stamps_before,
                  'a second run leaves every voucher updated_at as it was')

            # 2. Codes.
            check('select count(*) from public.vouchers where qr_code is null;', '0', 'every voucher has a qr_code after the migration')
            check(f"select count(*) = {before_count} and count(distinct qr_code) = {before_count} and bool_and(qr_code ~ '^[0-9a-f]{{32}}$') from public.vouchers;",
                  't', 'every code is unique and 32 lower-case hex characters')
            check("select count(*) from pg_indexes where indexname = 'vouchers_qr_code_key';", '1', 'the unique index exists')
            refuses("update public.vouchers set qr_code = 'ABC' where voucher_number = '" + numbers[0] + "';",
                    'vouchers_qr_code_shape', 'a malformed code is refused')
            refuses("update public.vouchers set qr_code = (select qr_code from public.vouchers where voucher_number = '" + numbers[1] + "') where voucher_number = '" + numbers[0] + "';",
                    'vouchers_qr_code_key', 'a duplicate code is refused')
            new_batch = call_json("select public.voucher_generate_batch('[{\"type_id\":\"test_type\",\"quantity\":3}]'::jsonb, 'after', "
                                  f"'{USER}', 'Test Person')::text;")
            check(f"select count(*) from public.vouchers where voucher_number in ({','.join(repr(n) for n in new_batch['voucher_numbers'])}) and qr_code ~ '^[0-9a-f]{{32}}$';",
                  '3', 'a new voucher_generate_batch call fills qr_code')

            # 3. Till undo after the 60 seconds.
            n1, n2, n3, n4, n5, n6 = numbers
            assert redeem(n1, ORDER_A, 'redeem-key-1')['success']
            sql(f"update public.vouchers set redeemed_at = now() - interval '2 minutes' where voucher_number = '{n1}';")
            result = till_undo(n1, ORDER_A, 'undo-key-0001')
            assert result['success'] is True, result
            check(f"select status || '|' || coalesce(redeemed_at::text, 'null') || '|' || coalesce(redeemed_by_name, 'null') || '|' || coalesce(transaction_ref, 'null') || '|' || coalesce(redeemed_value_pence::text, 'null') from public.vouchers where voucher_number = '{n1}';",
                  'issued|null|null|null|null', 'the till put the voucher back and cleared every redemption column')
            check(f"select e.source || '|' || (e.detail ->> 'channel') || '|' || (e.detail ->> 'transaction_ref') || '|' || (e.detail ->> 'require_recent') from public.voucher_events e join public.vouchers v on v.id = e.voucher_id where v.voucher_number = '{n1}' and e.action = 'undo_redeem';",
                  f'foh|till|{ORDER_A}|false', 'the undo event carries channel till and the reference')
            if events(n1, 'undo_redeem') != 1:
                raise AssertionError('expected one undo_redeem event')

            # 4. Same key again: replay, no second event.
            replay = till_undo(n1, ORDER_A, 'undo-key-0001')
            assert replay['success'] is True and replay.get('idempotent_replay') is True, replay
            if events(n1, 'undo_redeem') != 1:
                raise AssertionError('a replay added an event')
            print('PASS the same call again is an idempotent replay with no new event')
            # A different key on an issued voucher is not a replay.
            result = till_undo(n1, ORDER_A, 'undo-key-0002')
            assert result['success'] is False and result['error_code'] == 'NOT_REDEEMED', result
            print('PASS an issued voucher with no earlier undo for that key gives NOT_REDEEMED')

            # 5. A different reference.
            assert redeem(n2, ORDER_A, 'redeem-key-2')['success']
            result = till_undo(n2, ORDER_B, 'undo-key-0003')
            assert result['success'] is False and result['error_code'] == 'TRANSACTION_MISMATCH' and result['current_status'] == 'redeemed', result
            assert status(n2) == 'redeemed'
            print('PASS a different reference gives TRANSACTION_MISMATCH and the voucher stays redeemed')

            # 6. Redeemed by the iPad, no reference.
            assert redeem(n3, None, 'redeem-key-3')['success']
            result = till_undo(n3, ORDER_A, 'undo-key-0004')
            assert result['success'] is False and result['error_code'] == 'TRANSACTION_MISMATCH', result
            assert status(n3) == 'redeemed'
            print('PASS a voucher redeemed by the iPad gives TRANSACTION_MISMATCH')

            # 7. Other refusals.
            result = till_undo('AN-0000-0000', ORDER_A, 'undo-key-0005')
            assert result['error_code'] == 'NOT_FOUND', result
            print('PASS an unknown number gives NOT_FOUND')
            result = till_undo(n4, ORDER_A, 'undo-key-0006')
            assert result['error_code'] == 'NOT_REDEEMED', result
            print('PASS an issued voucher gives NOT_REDEEMED')
            for label, ref, key in (('a missing reference', None, 'undo-key-0007'), ('a blank reference', '  ', 'undo-key-0007'), ('a missing key', ORDER_A, None)):
                result = till_undo(n2, ref, key)
                assert result['success'] is False and result['error_code'] == 'VALIDATION_ERROR', (label, result)
                print(f'PASS {label} gives VALIDATION_ERROR')
            assert status(n2) == 'redeemed'

            # 8. Two sessions: a late till undo for A must not put back a voucher now held by B.
            assert redeem(n5, ORDER_A, 'redeem-key-5')['success']
            holder = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            holder.stdin.write(f"""begin;
select public.voucher_undo_redeem('{n5}', '{USER}', '{EMPLOYEE}', 'Test Person', false, 'iPad put it back', 'foh', 'ipad-undo-0001')::text;
select public.voucher_redeem('{n5}', '{EMPLOYEE}', 'Test Person', '{USER}', '{ORDER_B}', null, null, '2026-12-05', 'foh', 'redeem-key-5b', null)::text;
select pg_sleep(3);
commit;
""")
            holder.stdin.close()
            time.sleep(1.0)
            started = time.monotonic()
            result = till_undo(n5, ORDER_A, 'undo-key-0008')
            waited = time.monotonic() - started
            holder.wait(timeout=30)
            if holder.returncode:
                raise AssertionError('the holding session failed: ' + holder.stderr.read())
            assert waited > 1.0, f'the till undo did not wait on the row lock ({waited:.2f}s)'
            assert result['success'] is False and result['error_code'] == 'TRANSACTION_MISMATCH', result
            check(f"select status || '|' || transaction_ref from public.vouchers where voucher_number = '{n5}';",
                  f'redeemed|{ORDER_B}', 'after the wait the voucher is still redeemed for the newer order')
            print(f'PASS the late till undo waited {waited:.1f}s on the row lock, then was refused')

            # 9. The rules columns.
            check("select till_product_ids::text || '|' || till_category_codes::text || '|' || till_weekdays::text || '|' || coalesce(till_time_from::text, 'null') || '|' || coalesce(till_rules_text, 'null') from public.voucher_types where id = 'test_type';",
                  '{}|{}|{}|null|null', 'an existing type has no rules')
            sql("""update public.voucher_types set till_product_ids = array['11111111-1111-4111-8111-111111111111']::uuid[],
                   till_category_codes = array['mains'], till_weekdays = array[1,2,3,4,5]::smallint[],
                   till_time_from = '12:00', till_time_to = '15:00', till_rules_text = 'Food only.' where id = 'test_type';""")
            print('PASS good rules are accepted')
            refuses("update public.voucher_types set till_weekdays = array[7]::smallint[] where id = 'test_type';",
                    'voucher_types_till_weekdays_range', 'a weekday of 7 is refused')
            refuses("update public.voucher_types set till_time_to = null where id = 'test_type';",
                    'voucher_types_till_times_pair', 'a time window with one end is refused')
            refuses("update public.voucher_types set till_rules_text = '   ' where id = 'test_type';",
                    'voucher_types_till_rules_text_length', 'a blank rules text is refused')
            refuses("update public.voucher_types set till_rules_text = repeat('x', 301) where id = 'test_type';",
                    'voucher_types_till_rules_text_length', 'a rules text over 300 characters is refused')

            # 10. Grants and definition.
            signature = 'public.voucher_till_undo_redeem(text, text, uuid, uuid, text, text)'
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
