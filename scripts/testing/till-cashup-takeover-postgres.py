#!/usr/bin/env python3
"""Run the A16 take-over migration in an isolated socket-only PostgreSQL database.

supabase/migrations/20261207100300_till_cashup_takeover.sql lets a manager take a till-sent cash-up
day over by hand. The harness builds the minimum cash-up schema, loads upsert_cashup_session_atomic by
cutting its block out of supabase/migrations/20260725030000_cashup_session_void.sql, then the two till
migrations (20261207100100, 20261207100200) and this one, all read from their files, and proves:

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
 10. (LA18, A4) the take-over writes its audit_logs row in the same transaction, with the request
     details passed in; a failing audit insert rolls the take-over back; a refusal writes no row.
 11. (LA18, A1) a take-over records that the count includes the float; till_cashup_save_taken_over
     works the cash figure out on the server (count less the float, or the count when the manager
     says it is cash only), gives the same figure on a repeat save, ignores the cash figure sent,
     refuses a count below the float, and refuses a day that was not taken over.
 12. (LA18, A3) with 20261207100400, 20261207100500 and 20261207100600 loaded after it, a direct
     upsert_cashup_session_atomic call on a till-sent row is refused, while the hand save after a
     take-over (case 6) still works.

Run with: LC_ALL=C python3 scripts/testing/till-cashup-takeover-postgres.py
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

-- The shape of public.audit_logs in 20251123120000_squashed.sql, its check included.
create table public.audit_logs (
  id uuid default gen_random_uuid() not null primary key,
  created_at timestamp with time zone default now() not null,
  user_id uuid,
  user_email text,
  operation_type text not null,
  resource_type text not null,
  resource_id text,
  operation_status text not null,
  ip_address inet,
  user_agent text,
  old_values jsonb,
  new_values jsonb,
  error_message text,
  additional_info jsonb,
  constraint audit_logs_operation_status_check check (operation_status = any (array['success'::text, 'failure'::text]))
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
            # The rest of the release, in order, so every case below runs against what ships.
            sql(NEGATIVE.read_text())
            sql(GUARD.read_text())
            sql(TABLE_GUARDS.read_text())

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

            # 8. The check. From 20261207100600 the table trigger refuses these writes first unless the
            # till's marker names the row, so each runs as one of the three marked functions would, to
            # prove the check itself still holds for them; the trigger's own refusal is proved first.
            def marked(session: str, statement: str) -> str:
                return f"begin;\nselect set_config('app.till_cashup_write', '{session}', true);\n{statement}\ncommit;"

            refuses(f"update public.cashup_sessions set till_taken_over_at = now() where id = '{manual}';",
                    'CASHUP_TILL_COLUMNS', 'an unmarked write to a takeover column is refused by the table trigger')
            refuses(marked(manual, f"update public.cashup_sessions set till_taken_over_at = now() where id = '{manual}';"),
                    'cashup_sessions_till_takeover_check', 'only some takeover columns set is refused')
            refuses(marked(fresh, f"update public.cashup_sessions set till_snapshot = '{{}}'::jsonb where id = '{fresh}';"),
                    'cashup_sessions_till_takeover_check', 'a snapshot on an oj_epos row is refused')
            refuses(marked(manual, f"update public.cashup_sessions set till_taken_over_at = now(), till_taken_over_by = '{MANAGER}', till_takeover_reason = '  ', till_snapshot = '{{}}'::jsonb where id = '{manual}';"),
                    'cashup_sessions_till_takeover_check', 'a blank reason is refused by the check')

            # 10. The audit row (A4).
            audit_of = lambda session: (  # noqa: E731
                "select count(*) || '|' || max(user_id::text) || '|' || max(operation_type) || '|' || max(resource_type) || '|' || max(operation_status)"
                " || '|' || max(additional_info->>'action') || '|' || max(additional_info->>'reason') || '|' || max(additional_info->>'previous_status')"
                " || '|' || max(additional_info->>'was_voided') || '|' || max(additional_info->>'till_reference')"
                f" from public.audit_logs where resource_id = '{session}';")
            check(audit_of(row), f'1|{MANAGER}|update|cashup_session|success|take_over_from_till|Counted wrongly at close|submitted|false|c0de0000-0000-4000-8000-000000000006',
                  'the take-over wrote one audit row with who, what and why')
            if sql(audit_of(voided)).split('|')[8] != 'true':
                raise AssertionError('the audit row of a voided day does not say it was voided')
            print('PASS the audit row of a voided day says it was voided')
            if sql(audit_of(approved)).split('|')[7] != 'approved':
                raise AssertionError('the audit row of an approved day does not carry its status')
            print('PASS the audit row of an approved day carries its status')
            check(f"select count(*) from public.audit_logs where resource_id in ('{locked}', '{manual}', '{fresh}');", '0',
                  'a refused take-over wrote no audit row')
            with_context = sql(call_sql('null', '2026-11-15'))
            sql(f"""select public.till_cashup_take_over('{with_context}', '{MANAGER}', 'Recount', 'submitted',
                    '{{"user_email":"manager@example.test","ip_address":"203.0.113.9","user_agent":"Fixture browser","additional_info":{{"via_mcp":{{"key":"fixture-key"}}}}}}'::jsonb);""")
            check(f"select user_email || '|' || host(ip_address) || '|' || user_agent || '|' || (additional_info->'via_mcp'->>'key') || '|' || (additional_info->>'action') from public.audit_logs where resource_id = '{with_context}';",
                  'manager@example.test|203.0.113.9|Fixture browser|fixture-key|take_over_from_till', 'the request details passed in are on the audit row')
            unknown_ip = sql(call_sql('null', '2026-11-16'))
            sql(f"""select public.till_cashup_take_over('{unknown_ip}', '{MANAGER}', 'Recount', 'submitted', '{{"ip_address":"Unknown"}}'::jsonb);""")
            check(f"select (ip_address is null)::text from public.audit_logs where resource_id = '{unknown_ip}';", 'true',
                  'an address that is not an IP is stored as null, not a failed take-over')
            audit_down = sql(call_sql('null', '2026-11-17'))
            sql("""create function public.fixture_audit_down() returns trigger language plpgsql as $$ begin raise exception 'audit down'; end; $$;
                   create trigger fixture_audit_down before insert on public.audit_logs for each row execute function public.fixture_audit_down();""")
            refuses(take(audit_down), 'audit down', 'a failing audit insert fails the take-over')
            sql('drop trigger fixture_audit_down on public.audit_logs; drop function public.fixture_audit_down();')
            check(f"select source || '|' || status || '|' || (till_taken_over_at is null) from public.cashup_sessions where id = '{audit_down}';",
                  'oj_epos|submitted|true', 'a failing audit insert leaves the day as the till sent it')

            # 11. The float on a day taken over (A1).
            check(f"select till_count_includes_float::text from public.cashup_sessions where id = '{row}';", 'true',
                  'a take-over records that the count includes the float')
            refuses(marked(manual, f"update public.cashup_sessions set till_count_includes_float = true where id = '{manual}';"),
                    'cashup_sessions_till_takeover_check', 'the float choice on a day not taken over is refused')

            def save(session: str, includes_float: str, counts: str, status: str = 'draft') -> str:
                payments = ('[{"payment_type_code":"CASH","payment_type_label":"Cash","expected_amount":501.50,"counted_amount":999.99},'
                            '{"payment_type_code":"CARD","payment_type_label":"Card","expected_amount":2775.10,"counted_amount":2775.10}]')
                sales = '[{"sales_category":"drinks_sales","amount":10.00}]'
                return (f"select public.till_cashup_save_taken_over('{session}', '{status}', 'Hand note', '{payments}'::jsonb, "
                        f"'{counts}'::jsonb, '{sales}'::jsonb, '{MANAGER}', {includes_float});")

            drawer_600 = '[{"denomination":50,"quantity":10,"total_amount":500},{"denomination":20,"quantity":5,"total_amount":100}]'
            cash_500 = '[{"denomination":50,"quantity":10,"total_amount":500}]'
            cash_figure = lambda session: (  # noqa: E731
                f"select b.counted_amount || '|' || b.variance_amount || '|' || s.total_counted_amount || '|' || s.till_count_includes_float"
                f" from public.cashup_payment_breakdowns b join public.cashup_sessions s on s.id = b.cashup_session_id"
                f" where b.cashup_session_id = '{session}' and b.payment_type_code = 'CASH';")
            if sql(save(approved, 'true', drawer_600)) != approved:
                raise AssertionError('the save did not return the session id')
            check(cash_figure(approved), '500.00|-1.50|3275.10|true', 'the whole drawer less the 100.00 float is the cash figure, whatever cash figure was sent')
            sql(save(approved, 'true', drawer_600))
            check(cash_figure(approved), '500.00|-1.50|3275.10|true', 'the same save again gives the same cash figure')
            sql(save(approved, 'false', cash_500))
            check(cash_figure(approved), '500.00|-1.50|3275.10|false', 'a count of cash only is saved as it is, and the choice is kept')
            state = snapshot()
            refuses(save(approved, 'true', '[{"denomination":20,"quantity":2,"total_amount":40}]'),
                    'TILL_CASHUP_SAVE:count_below_float', 'a count below the float is refused')
            refuses(save(approved, 'null', drawer_600), 'TILL_CASHUP_SAVE:float_choice_required', 'a save that does not say whether the float is in the count is refused')
            refuses(save(manual, 'true', drawer_600), 'TILL_CASHUP_SAVE:not_taken_over', 'a day not taken over is refused')
            refuses(save('eeeeeeee-0000-4000-8000-000000000009', 'true', drawer_600), 'Session not found', 'an unknown id is refused')
            if snapshot() != state:
                raise AssertionError('a refused save changed a row')
            print('PASS every refused save changed no row')
            save_signature = 'public.till_cashup_save_taken_over(uuid, text, text, jsonb, jsonb, jsonb, uuid, boolean)'
            check(f"select has_function_privilege('anon', '{save_signature}', 'EXECUTE');", 'f', 'anon cannot execute the save')
            check(f"select has_function_privilege('authenticated', '{save_signature}', 'EXECUTE');", 'f', 'authenticated cannot execute the save')
            check(f"select has_function_privilege('service_role', '{save_signature}', 'EXECUTE');", 't', 'service_role can execute the save')
            check(f"select prosecdef::text || '|' || coalesce(array_to_string(proconfig, ','), '') from pg_proc where oid = '{save_signature}'::regprocedure;",
                  'true|search_path=public', 'the save is SECURITY DEFINER with search_path = public')

            # 12. A direct write to a till-sent row (A3).
            state = snapshot()
            refuses(f"""select public.upsert_cashup_session_atomic('{fresh}', '{SITE}', '2026-11-14', 'draft', 'Overwrite',
                '[{{"payment_type_code":"CASH","payment_type_label":"Cash","expected_amount":1,"counted_amount":1}}]'::jsonb,
                '[]'::jsonb, '[]'::jsonb, '{USER}');""", 'CASHUP_TILL_SENT', 'a direct write to a till-sent row is refused')
            if snapshot() != state:
                raise AssertionError('a refused direct write changed a row')
            print('PASS the refused direct write changed nothing')

            # 9. Grants and definition.
            signature = 'public.till_cashup_take_over(uuid, uuid, text, text, jsonb)'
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
