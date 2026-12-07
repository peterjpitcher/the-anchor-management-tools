#!/usr/bin/env python3
"""Run the till cash-up migrations in an isolated socket-only PostgreSQL database.

supabase/migrations/20261207100100_cashup_sessions_till_columns.sql marks the cash-ups the new till
(OJ-EPOS) writes, and supabase/migrations/20261207100200_till_upsert_cashup_session.sql is the till's
one-transaction write (spec part 2 sections 15.6 and 15.8). The harness builds the minimum of the
cash-up schema (sites, employees, cashup_sessions with the void columns and the unique index on site
and date, and the three child tables), loads upsert_cashup_session_atomic by cutting its
CREATE OR REPLACE FUNCTION block out of supabase/migrations/20260725030000_cashup_session_void.sql
(never a copy), then proves:

  1. a rolled-back run of both migrations leaves the schema as it was;
  2. existing rows read source = 'manual', and a manual row with null till fields passes the check;
  3. create: a new row marked oj_epos, the four till columns, service charge 0 when passed null,
     and its child rows;
  4. replace: a till-sent submitted row is replaced in place (same id), child rows replaced;
  5. the wrapper refuses a voided, a manual, an approved and a locked row, each by its reason,
     with no change to any row;
  6. a failure after the inner write (close no 0, null close no, null reference) leaves no session
     row at all, so a retry with good values succeeds;
  6b. (LA18, A2) with 20261207100400 loaded, a day of net refunds (a negative sales amount) is stored;
  6c. (LA18, A3) with 20261207100500 and 20261207100600 loaded, the till's own replace still works, and a direct
      upsert_cashup_session_atomic call on a till-sent row is refused with CASHUP_TILL_SENT;
  7. a hand-made row for the date makes a create raise "A session for this site and date already
     exists.";
  8. EXECUTE is refused to anon and authenticated and allowed to service_role; the function is
     SECURITY DEFINER with search_path = public.

Run with: LC_ALL=C python3 scripts/testing/till-upsert-cashup-session-postgres.py
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
COLUMNS = ROOT / 'supabase/migrations/20261207100100_cashup_sessions_till_columns.sql'
WRAPPER = ROOT / 'supabase/migrations/20261207100200_till_upsert_cashup_session.sql'
TAKEOVER = ROOT / 'supabase/migrations/20261207100300_till_cashup_takeover.sql'
NEGATIVE = ROOT / 'supabase/migrations/20261207100400_cashup_sales_breakdowns_allow_negative.sql'
GUARD = ROOT / 'supabase/migrations/20261207100500_cashup_upsert_refuses_till_sent.sql'
TABLE_GUARDS = ROOT / 'supabase/migrations/20261207100600_cashup_till_sent_table_guards.sql'
VOID_MIGRATION = ROOT / 'supabase/migrations/20260725030000_cashup_session_void.sql'

SITE = '11111111-1111-4111-8111-111111111111'
USER = '22222222-2222-4222-8222-222222222222'
EMPLOYEE = '33333333-3333-4333-8333-333333333333'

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
    with tempfile.TemporaryDirectory(prefix='till-cashup-pg-') as folder:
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

        try:
            sql(SETUP)
            sql(upsert_atomic_sql())

            # A row that exists before the migration: it must read as a hand entry afterwards.
            sql(f"""insert into public.cashup_sessions (id, site_id, session_date, status, prepared_by_user_id, created_by_user_id, updated_by_user_id)
                    values ('aaaaaaaa-0000-4000-8000-000000000001', '{SITE}', '2026-11-01', 'submitted', '{USER}', '{USER}', '{USER}');""")

            # 1. Both migrations, rolled back, leave the schema as it was.
            sql('begin;\n' + COLUMNS.read_text() + '\n' + WRAPPER.read_text() + '\nrollback;')
            check("select count(*) from information_schema.columns where table_name = 'cashup_sessions' and column_name = 'source';",
                  '0', 'a rolled-back run of both migrations leaves no column behind')
            check("select count(*) from pg_proc where proname = 'till_upsert_cashup_session';",
                  '0', 'a rolled-back run of both migrations leaves no function behind')

            sql(COLUMNS.read_text())
            sql(WRAPPER.read_text())
            # The rest of the release, in order, so every case below runs against what ships.
            sql(TAKEOVER.read_text())
            sql(NEGATIVE.read_text())
            sql(GUARD.read_text())
            sql(TABLE_GUARDS.read_text())

            # 2. Existing rows and hand entries.
            check("select source from public.cashup_sessions where id = 'aaaaaaaa-0000-4000-8000-000000000001';",
                  'manual', "an existing row reads source = 'manual'")
            sql(f"""insert into public.cashup_sessions (site_id, session_date, status, prepared_by_user_id, created_by_user_id, updated_by_user_id, source)
                    values ('{SITE}', '2026-11-02', 'draft', '{USER}', '{USER}', '{USER}', 'manual');""")
            print('PASS a manual row with null till fields passes the check')
            # From 20261207100600 the table trigger refuses a new row that is not plain 'manual' before
            # any check runs. The trigger's refusal is proved, then the checks with it switched off for
            # that one transaction, so they still hold as a second line.
            oj_epos_insert = f"""insert into public.cashup_sessions (site_id, session_date, status, prepared_by_user_id, created_by_user_id, updated_by_user_id, source)
                        values ('{SITE}', '2026-11-03', 'draft', '{USER}', '{USER}', '{USER}', 'oj_epos');"""
            other_insert = oj_epos_insert.replace("'oj_epos');", "'other');")
            refuses(oj_epos_insert, 'CASHUP_TILL_COLUMNS', 'a new oj_epos row is refused by the table trigger')
            refuses(other_insert, 'CASHUP_TILL_COLUMNS', 'a new row with an unknown source is refused by the table trigger')
            without_trigger = 'begin;\nalter table public.cashup_sessions disable trigger cashup_sessions_till_guard;\n{}\ncommit;'
            refuses(without_trigger.format(oj_epos_insert),
                    'cashup_sessions_till_fields_check', 'an oj_epos row with null till fields is refused')
            refuses(without_trigger.format(other_insert),
                    'cashup_sessions_source_check', 'an unknown source is refused')

            # 3. Create.
            created = sql(call_sql('null', '2026-11-10'))
            check(f"select source || '|' || till_reference || '|' || till_close_no || '|' || till_closed_by_employee_id || '|' || till_float_amount || '|' || till_service_charge_amount from public.cashup_sessions where id = '{created}';",
                  f'oj_epos|c0de0000-0000-4000-8000-000000000006|1|{EMPLOYEE}|100.00|0.00',
                  'create marks the row oj_epos with the till columns and a service charge of 0 for null')
            check(f"select (select count(*) from public.cashup_payment_breakdowns where cashup_session_id = '{created}') || '|' || (select count(*) from public.cashup_cash_counts where cashup_session_id = '{created}') || '|' || (select count(*) from public.cashup_sales_breakdowns where cashup_session_id = '{created}');",
                  '2|2|3', 'create writes the child rows (a zero quantity row is dropped)')

            # 4. Replace in place.
            replaced = sql(call_sql(f"'{created}'", '2026-11-10', status='draft', reference="'c0de0000-0000-4000-8000-000000000007'", close_no='2', service='12.50', cash_count='480.00'))
            if replaced != created:
                raise AssertionError('replace changed the session id')
            check(f"select status || '|' || till_reference || '|' || till_close_no || '|' || till_service_charge_amount from public.cashup_sessions where id = '{created}';",
                  'draft|c0de0000-0000-4000-8000-000000000007|2|12.50', 'replace updates the same row in place')
            check(f"select count(*) from public.cashup_payment_breakdowns where cashup_session_id = '{created}';",
                  '2', 'replace replaces the child rows, not adds to them')
            check(f"select counted_amount from public.cashup_payment_breakdowns where cashup_session_id = '{created}' and payment_type_code = 'CASH';",
                  '480.00', 'replace carries the new cash figure')

            # 5. Refusals, each leaving every row as it was.
            def snapshot() -> str:
                return sql("select md5(string_agg(t::text, '|' order by id)) from public.cashup_sessions t;")

            for reason, setup_sql, day in (
                ('voided', "update public.cashup_sessions set voided_at = now(), voided_by = '{u}', void_reason = 'test' where id = '{id}';", '2026-11-11'),
                ('approved', "update public.cashup_sessions set status = 'approved' where id = '{id}';", '2026-11-12'),
                ('locked', "update public.cashup_sessions set status = 'locked' where id = '{id}';", '2026-11-13'),
            ):
                row = sql(call_sql('null', day))
                sql(setup_sql.format(id=row, u=USER))
                before = snapshot()
                refuses(call_sql(f"'{row}'", day), f'TILL_CASHUP_NOT_WRITABLE:{reason}', f'the wrapper refuses a {reason} row')
                if snapshot() != before:
                    raise AssertionError(f'a refused {reason} write changed a row')
            manual = sql("select id from public.cashup_sessions where session_date = '2026-11-02';")
            before = snapshot()
            refuses(call_sql(f"'{manual}'", '2026-11-02'), 'TILL_CASHUP_NOT_WRITABLE:manual_session', 'the wrapper refuses a manual row')
            if snapshot() != before:
                raise AssertionError('a refused manual write changed a row')
            print('PASS every refusal changed no row')

            # A voided row that is also manual reports voided first.
            sql("update public.cashup_sessions set voided_at = now(), voided_by = '" + USER + "', void_reason = 'test' where id = '" + manual + "';")
            refuses(call_sql(f"'{manual}'", '2026-11-02'), 'TILL_CASHUP_NOT_WRITABLE:voided', 'voided wins over manual')
            refuses(call_sql(f"'{created}'", '2026-11-10', status='approved'), 'TILL_CASHUP_BAD_STATUS', 'a status other than draft or submitted is refused')
            refuses(call_sql("'eeeeeeee-0000-4000-8000-000000000009'", '2026-11-10'), 'Session not found', 'a replace of a row that does not exist is refused')

            # 6. A failure after the inner write leaves no row at all.
            for label, kwargs in (
                ('a close number of 0', {'close_no': '0'}),
                ('a null close number', {'close_no': 'null'}),
                ('a null till reference', {'reference': 'null'}),
            ):
                refuses(call_sql('null', '2026-11-20', **kwargs), 'cashup_sessions_till_fields_check', f'{label} is refused by the check')
                check("select count(*) from public.cashup_sessions where session_date = '2026-11-20';", '0', f'{label} leaves no session row')
                check("select (select count(*) from public.cashup_payment_breakdowns where cashup_session_id not in (select id from public.cashup_sessions)) + (select count(*) from public.cashup_cash_counts where cashup_session_id not in (select id from public.cashup_sessions));",
                      '0', f'{label} leaves no orphan child rows')
            retry = sql(call_sql('null', '2026-11-20'))
            check(f"select source from public.cashup_sessions where id = '{retry}';", 'oj_epos', 'a retry with good values succeeds')

            # 6b. 20261207100400 drops the amount >= 0 check, so a day of net refunds is stored as sent.
            negative_sales = call_sql('null', '2026-11-21').replace("amount\":17.00", "amount\":-17.00")
            negative = sql(negative_sales)
            check(f"select amount from public.cashup_sales_breakdowns where cashup_session_id = '{negative}' and sales_category = 'other_sales';",
                  '-17.00', 'a negative sales amount from the till is stored')

            # 6c. A direct write to a till-sent row is refused; the till's own write is not.
            before = snapshot()
            refuses(f"""select public.upsert_cashup_session_atomic('{negative}', '{SITE}', '2026-11-21', 'draft', 'Overwrite',
                '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{USER}');""", 'CASHUP_TILL_SENT', 'a direct write to a till-sent row is refused')
            if snapshot() != before:
                raise AssertionError('a refused direct write changed a row')
            # One session: the call, then the marker as that session sees it afterwards.
            replaced_again = sql('begin;\n' + call_sql(f"'{negative}'", '2026-11-21', status='draft')
                                 + "\nselect '[' || coalesce(current_setting('app.till_cashup_write', true), '') || ']';\ncommit;")
            if replaced_again != f'{negative}\n[]':
                raise AssertionError(f"the till's own replace answered {replaced_again!r}")
            print('PASS no till marker is left set after the call')
            check(f"select status from public.cashup_sessions where id = '{negative}';", 'draft', "the till's own replace of a till-sent row still works")

            # 7. A hand-made row for the date.
            refuses(call_sql('null', '2026-11-01'), 'A session for this site and date already exists.', 'a create over a hand-made row raises the race message')

            # 8. Grants and definition.
            signature = 'public.till_upsert_cashup_session(uuid, uuid, date, text, text, jsonb, jsonb, jsonb, uuid, text, integer, uuid, numeric, numeric)'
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
