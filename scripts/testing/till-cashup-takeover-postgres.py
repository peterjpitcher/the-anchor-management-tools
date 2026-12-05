#!/usr/bin/env python3
"""Run the A16 take-over migration in an isolated socket-only PostgreSQL database.

supabase/migrations/20261205100300_till_cashup_takeover.sql lets a manager take a till-sent cash-up
day over by hand. The harness builds the minimum cash-up schema, loads upsert_cashup_session_atomic by
cutting its block out of supabase/migrations/20260725030000_cashup_session_void.sql, then the two till
migrations (20261205100100, 20261205100200) and this one, all read from their files, and proves:

  1. a rolled-back run of the migration leaves the schema as it was;
  2. a till-sent submitted row is taken over: same id, manual, draft, four columns set, the snapshot
     holding status, totals and every child row, the child rows and till columns unchanged;
  3. an approved row: approver cleared, kept in the snapshot;
  4. a voided row: void cleared, void fields kept in the snapshot;
  5. refused with no change to any row: locked, manual, blank reason, unknown id, wrong expected status;
  6. a hand save (upsert_cashup_session_atomic) after the takeover replaces child rows and leaves
     till_snapshot exactly as it was;
  7. the till's re-send (till_upsert_cashup_session) is refused with manual_session, nothing changes;
  8. the check refuses partly set takeover columns and a snapshot on an oj_epos row;
  9. EXECUTE is refused to anon and authenticated and allowed to service_role; SECURITY DEFINER with
     search_path = public.

Run with: LC_ALL=C python3 scripts/testing/till-cashup-takeover-postgres.py
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
COLUMNS = ROOT / 'supabase/migrations/20261205100100_cashup_sessions_till_columns.sql'
WRAPPER = ROOT / 'supabase/migrations/20261205100200_till_upsert_cashup_session.sql'
TAKEOVER = ROOT / 'supabase/migrations/20261205100300_till_cashup_takeover.sql'
VOID_MIGRATION = ROOT / 'supabase/migrations/20260725030000_cashup_session_void.sql'

SITE = '11111111-1111-4111-8111-111111111111'
USER = '22222222-2222-4222-8222-222222222222'
EMPLOYEE = '33333333-3333-4333-8333-333333333333'
MANAGER = '44444444-4444-4444-8444-444444444444'

SETUP = f"""
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;

create table public.sites (id uuid primary key default gen_random_uuid(), name text not null);
create table public.employees (employee_id uuid primary key);

create table public.cashup_sessions (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references public.sites(id),
  session_date date not null,
  status text not null check (status in ('draft', 'submitted', 'approved', 'locked')),
  prepared_by_user_id uuid not null,
  approved_by_user_id uuid null,
  total_expected_amount numeric(12,2) not null default 0,
  total_counted_amount numeric(12,2) not null default 0,
  total_variance_amount numeric(12,2) not null default 0,
  notes text null,
  created_at timestamptz not null default now(),
  created_by_user_id uuid not null,
  updated_at timestamptz not null default now(),
  updated_by_user_id uuid not null,
  voided_at timestamptz null,
  voided_by uuid null,
  void_reason text null
);
create unique index cashup_sessions_site_id_session_date_idx on public.cashup_sessions (site_id, session_date);

create table public.cashup_payment_breakdowns (
  id uuid primary key default gen_random_uuid(),
  cashup_session_id uuid not null references public.cashup_sessions(id) on delete cascade,
  payment_type_code text not null,
  payment_type_label text not null,
  expected_amount numeric(12,2) not null default 0,
  counted_amount numeric(12,2) not null default 0,
  variance_amount numeric(12,2) not null default 0
);
create table public.cashup_cash_counts (
  id uuid primary key default gen_random_uuid(),
  cashup_session_id uuid not null references public.cashup_sessions(id) on delete cascade,
  denomination numeric(6,2) not null,
  quantity integer not null default 0,
  total_amount numeric(12,2) not null default 0
);
create table public.cashup_sales_breakdowns (
  id uuid primary key default gen_random_uuid(),
  cashup_session_id uuid not null references public.cashup_sessions(id) on delete cascade,
  sales_category text not null check (sales_category in ('drinks_sales', 'food_sales', 'other_sales')),
  amount numeric(12,2) not null default 0 check (amount >= 0),
  unique (cashup_session_id, sales_category)
);

insert into public.sites (id, name) values ('{SITE}', 'Test pub');
insert into public.employees (employee_id) values ('{EMPLOYEE}');
"""


def upsert_atomic_sql() -> str:
    """The current upsert_cashup_session_atomic, cut out of the void migration."""
    text = VOID_MIGRATION.read_text()
    start = text.index('CREATE OR REPLACE FUNCTION public.upsert_cashup_session_atomic(')
    end = text.index('\n$$;', start) + len('\n$$;')
    return text[start:end]


def call_sql(existing: str, day: str, status: str = 'submitted', reference: str = "'c0de0000-0000-4000-8000-000000000006'",
             close_no: str = '1', service: str = 'null', cash_count: str = '500.00') -> str:
    payments = (
        '[{"payment_type_code":"CASH","payment_type_label":"Cash","expected_amount":501.50,"counted_amount":' + cash_count + '},'
        '{"payment_type_code":"CARD","payment_type_label":"Card","expected_amount":2775.10,"counted_amount":2775.10}]'
    )
    counts = (
        '[{"denomination":20,"quantity":12,"total_amount":240},'
        '{"denomination":10,"quantity":0,"total_amount":0},'
        '{"denomination":5,"quantity":4,"total_amount":20}]'
    )
    sales = (
        '[{"sales_category":"drinks_sales","amount":2339.60},'
        '{"sales_category":"food_sales","amount":940.00},'
        '{"sales_category":"other_sales","amount":17.00}]'
    )
    return (
        "select public.till_upsert_cashup_session("
        f"{existing}, '{SITE}', '{day}', '{status}', 'Fixture note', "
        f"'{payments}'::jsonb, '{counts}'::jsonb, '{sales}'::jsonb, '{USER}', "
        f"{reference}, {close_no}, '{EMPLOYEE}', 100.00, {service});"
    )


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='till-takeover-pg-') as folder:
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

        def take(row: str, reason: str = "'Counted wrongly at close'", expected: str = "'submitted'") -> str:
            return f"select public.till_cashup_take_over('{row}', '{MANAGER}', {reason}, {expected});"

        def snapshot() -> str:
            return sql("select md5(string_agg(t::text, '|' order by id)) from public.cashup_sessions t;") + '|' + sql(
                "select md5(coalesce(string_agg(t::text, '|' order by id), '')) from public.cashup_payment_breakdowns t;") + '|' + sql(
                "select md5(coalesce(string_agg(t::text, '|' order by id), '')) from public.cashup_cash_counts t;")

        def children(row: str) -> str:
            return sql(f"""select (select string_agg(payment_type_code || ':' || counted_amount, ',' order by payment_type_code) from public.cashup_payment_breakdowns where cashup_session_id = '{row}')
                    || '|' || (select string_agg(denomination || ':' || quantity, ',' order by denomination) from public.cashup_cash_counts where cashup_session_id = '{row}')
                    || '|' || (select string_agg(sales_category || ':' || amount, ',' order by sales_category) from public.cashup_sales_breakdowns where cashup_session_id = '{row}');""")

        try:
            sql(SETUP)
            sql(upsert_atomic_sql())
            sql(COLUMNS.read_text())
            sql(WRAPPER.read_text())

            # 1. Rolled back run leaves nothing.
            sql('begin;\n' + TAKEOVER.read_text() + '\nrollback;')
            check("select count(*) from information_schema.columns where table_name = 'cashup_sessions' and column_name like 'till_%over%';",
                  '0', 'a rolled-back run leaves no column behind')
            check("select count(*) from pg_proc where proname = 'till_cashup_take_over';", '0', 'a rolled-back run leaves no function behind')
            sql(TAKEOVER.read_text())
            # The migration is safe to run twice.
            sql(TAKEOVER.read_text())
            print('PASS the migration runs twice without error')

            # 2. A submitted till-sent row.
            row = sql(call_sql('null', '2026-11-10'))
            till_columns = f"select source || '|' || till_reference || '|' || till_close_no || '|' || till_closed_by_employee_id || '|' || till_float_amount || '|' || till_service_charge_amount from public.cashup_sessions where id = '{row}';"
            before_till = sql(till_columns)
            before_children = children(row)
            before_all = snapshot()
            got = sql(take(row))
            if got != row:
                raise AssertionError('the function did not return the session id')
            print('PASS the function returns the session id')
            check(f"select source || '|' || status || '|' || (approved_by_user_id is null) || '|' || (voided_at is null) from public.cashup_sessions where id = '{row}';",
                  'manual|draft|true|true', 'a submitted till-sent row becomes a manual draft on the same row')
            check(f"select (till_taken_over_at is not null) || '|' || till_taken_over_by || '|' || till_takeover_reason || '|' || jsonb_typeof(till_snapshot) from public.cashup_sessions where id = '{row}';",
                  f'true|{MANAGER}|Counted wrongly at close|object', 'the four takeover columns are set')
            check(f"select till_snapshot->>'taken_at_status' || '|' || (till_snapshot->>'total_counted_amount') || '|' || jsonb_array_length(till_snapshot->'payment_breakdowns') || '|' || jsonb_array_length(till_snapshot->'cash_counts') || '|' || jsonb_array_length(till_snapshot->'sales_breakdowns') || '|' || (till_snapshot->>'notes') from public.cashup_sessions where id = '{row}';",
                  'submitted|3275.10|2|2|3|Fixture note', 'the snapshot holds the status, totals and every child row')
            check(f"select (select elem->>'counted_amount' from jsonb_array_elements(till_snapshot->'payment_breakdowns') elem where elem->>'payment_type_code' = 'CASH') from public.cashup_sessions where id = '{row}';",
                  '500.00', 'the snapshot holds the till cash figure')
            if children(row) != before_children:
                raise AssertionError('the child rows changed')
            print('PASS the child rows are unchanged')
            after_till = sql(till_columns).replace('manual|', 'oj_epos|', 1)
            if after_till != before_till:
                raise AssertionError(f'the till columns changed: {before_till} vs {after_till}')
            print('PASS the till columns are unchanged')

            # 3. An approved row.
            approved = sql(call_sql('null', '2026-11-12'))
            sql(f"update public.cashup_sessions set status = 'approved', approved_by_user_id = '{USER}' where id = '{approved}';")
            sql(take(approved, expected="'approved'"))
            check(f"select status || '|' || (approved_by_user_id is null) || '|' || (till_snapshot->>'approved_by_user_id') || '|' || (till_snapshot->>'taken_at_status') from public.cashup_sessions where id = '{approved}';",
                  f'draft|true|{USER}|approved', 'an approved row loses its approver, kept in the snapshot')

            # 4. A voided row, and a voided and approved one.
            voided = sql(call_sql('null', '2026-11-11'))
            sql(f"update public.cashup_sessions set voided_at = '2026-11-11 10:00:00+00', voided_by = '{USER}', void_reason = 'Wrong day' where id = '{voided}';")
            sql(take(voided))
            check(f"select (voided_at is null) || '|' || (voided_by is null) || '|' || (void_reason is null) || '|' || (till_snapshot->>'void_reason') || '|' || (till_snapshot->>'voided_by') from public.cashup_sessions where id = '{voided}';",
                  f'true|true|true|Wrong day|{USER}', 'a voided row is un-voided, the void kept in the snapshot')

            # 5. Refusals change nothing.
            locked = sql(call_sql('null', '2026-11-13'))
            sql(f"update public.cashup_sessions set status = 'locked' where id = '{locked}';")
            manual = sql(f"""insert into public.cashup_sessions (site_id, session_date, status, prepared_by_user_id, created_by_user_id, updated_by_user_id)
                    values ('{SITE}', '2026-11-02', 'submitted', '{USER}', '{USER}', '{USER}') returning id;""").splitlines()[0]
            fresh = sql(call_sql('null', '2026-11-14'))
            state = snapshot()
            refuses(take(locked, expected="'locked'"), 'TILL_CASHUP_TAKEOVER:locked', 'a locked row is refused')
            refuses(take(manual), 'TILL_CASHUP_TAKEOVER:not_till_sent', 'a manual row is refused')
            refuses(take(fresh, reason="'   '"), 'TILL_CASHUP_TAKEOVER:reason_required', 'a blank reason is refused')
            refuses(take(fresh, reason='null'), 'TILL_CASHUP_TAKEOVER:reason_required', 'a null reason is refused')
            refuses(take(fresh, expected="'draft'"), 'TILL_CASHUP_TAKEOVER:changed', 'a changed status is refused')
            refuses(take('eeeeeeee-0000-4000-8000-000000000009'), 'Session not found', 'an unknown id is refused')
            if snapshot() != state:
                raise AssertionError('a refused takeover changed a row')
            print('PASS every refusal changed no row')

            # 6. A hand save after the takeover.
            snap_before = sql(f"select till_snapshot::text from public.cashup_sessions where id = '{row}';")
            hand = sql(f"""select public.upsert_cashup_session_atomic('{row}', '{SITE}', '2026-11-10', 'draft', 'Hand note',
                '[{{"payment_type_code":"CASH","payment_type_label":"Cash","expected_amount":501.50,"counted_amount":490.00}}]'::jsonb,
                '[{{"denomination":50,"quantity":9,"total_amount":450}}]'::jsonb,
                '[{{"sales_category":"drinks_sales","amount":10.00}}]'::jsonb, '{MANAGER}');""")
            if hand != row:
                raise AssertionError('the hand save did not return the same id')
            if children(row) != 'CASH:490.00|50.00:9|drinks_sales:10.00':
                raise AssertionError(f'a hand save did not replace the child rows: {children(row)}')
            print('PASS a hand save replaces the child rows')
            check(f"select till_snapshot::text = '{snap_before}' from public.cashup_sessions where id = '{row}';", 't', 'a hand save leaves till_snapshot exactly as it was')

            # 7. The till sends that day again.
            state = snapshot()
            refuses(call_sql(f"'{row}'", '2026-11-10'), 'TILL_CASHUP_NOT_WRITABLE:manual_session', "the till's re-send is refused")
            if snapshot() != state:
                raise AssertionError('the refused re-send changed a row')
            print('PASS the refused re-send changed nothing')

            # 8. The check.
            refuses(f"update public.cashup_sessions set till_taken_over_at = now() where id = '{manual}';",
                    'cashup_sessions_till_takeover_check', 'only some takeover columns set is refused')
            refuses(f"update public.cashup_sessions set till_snapshot = '{{}}'::jsonb where id = '{fresh}';",
                    'cashup_sessions_till_takeover_check', 'a snapshot on an oj_epos row is refused')
            refuses(f"update public.cashup_sessions set till_taken_over_at = now(), till_taken_over_by = '{MANAGER}', till_takeover_reason = '  ', till_snapshot = '{{}}'::jsonb where id = '{manual}';",
                    'cashup_sessions_till_takeover_check', 'a blank reason is refused by the check')

            # 9. Grants and definition.
            signature = 'public.till_cashup_take_over(uuid, uuid, text, text)'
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
