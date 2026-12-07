#!/usr/bin/env python3
"""Run 20261207100600_cashup_till_sent_table_guards.sql in an isolated socket-only PostgreSQL database.

LA18 review, second round. Row level security lets a signed-in user with cashing_up edit permission
write to cashup_sessions and its three child tables directly, past upsert_cashup_session_atomic and
its till-sent guard. The migration adds triggers so that:

  * a till-sent day (source 'oj_epos', not taken over) keeps its figures and child rows unless the
    till's own write, the take-over or the save after a take-over is running (the transaction-local
    marker app.till_cashup_write names the row);
  * nobody else changes source or any till column (till_float_amount, till_count_includes_float and
    the rest) on any row, or creates a row with them set;
  * a negative sales amount is refused unless its day was sent by the till or taken over from it
    (checked at commit, so the till's first send of a day, which is still 'manual' while its rows go
    in, is judged on the finished row).

The harness builds the cash-up tables with their row level security policies, loads
upsert_cashup_session_atomic from 20260725030000 and then the whole release in order, all read from
their files, and proves, as the authenticated role where it says so:

  1. the migration runs twice without error;
  2. attacks, each refused with nothing changed:
     a. setting source to 'manual' on a till-sent day;
     b. changing till_float_amount on a till-sent day;
     c. changing till_count_includes_float on a day taken over;
     d. setting source to 'oj_epos' on a staff day, and creating a day with source 'oj_epos';
     e. changing a till-sent day's figures or notes;
     f. inserting, updating or deleting a till-sent day's payment, cash count or sales rows;
  3. legitimate paths still work:
     a. the till's first send of a day, with a negative sales category;
     b. the till's re-send of the same day;
     c. submit, approve, lock, unlock and void of a till-sent day, as authenticated;
     d. the take-over, then the save after it with the float choice both ways and a negative sales
        category;
     e. a staff-entered day: created, edited directly and through the hand save, its child rows
        written directly, and deleted (the child rows go by cascade);
     f. a till-sent day deleted by the service (the cascade is not refused);
     g. no marker is left set after the till's write, the take-over or the save;
  4. negative sales on a day neither sent by the till nor taken over are refused: through the hand
     save (new day and existing day), a direct insert and a direct update;
  5. the trigger functions are SECURITY DEFINER with search_path = public and not executable by
     anon or authenticated.

Run with: LC_ALL=C python3 scripts/testing/cashup-till-sent-guard-postgres.py
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATIONS = ROOT / 'supabase/migrations'
RELEASE = [
    '20261207100100_cashup_sessions_till_columns.sql',
    '20261207100200_till_upsert_cashup_session.sql',
    '20261207100300_till_cashup_takeover.sql',
    '20261207100400_cashup_sales_breakdowns_allow_negative.sql',
    '20261207100500_cashup_upsert_refuses_till_sent.sql',
]
GUARDS = MIGRATIONS / '20261207100600_cashup_till_sent_table_guards.sql'
VOID_MIGRATION = MIGRATIONS / '20260725030000_cashup_session_void.sql'

SITE = '11111111-1111-4111-8111-111111111111'
USER = '22222222-2222-4222-8222-222222222222'
EMPLOYEE = '33333333-3333-4333-8333-333333333333'
MANAGER = '44444444-4444-4444-8444-444444444444'

SETUP = f"""
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;

create schema auth;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;

-- Every signed-in user in this harness holds every cashing_up permission: the point is what the
-- triggers refuse to someone the policies let through.
create function public.user_has_permission(p_user uuid, p_module text, p_action text) returns boolean
  language sql stable as $$ select p_user is not null $$;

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
  additional_info jsonb
);

-- The policies as 20260725030000 and 20260817120000 leave them (no delete policy on sessions).
alter table public.cashup_sessions enable row level security;
create policy "view sessions" on public.cashup_sessions for select to authenticated
  using ((select user_has_permission(auth.uid(), 'cashing_up', 'view')));
create policy "insert sessions" on public.cashup_sessions for insert to authenticated
  with check ((select user_has_permission(auth.uid(), 'cashing_up', 'create')));
create policy "update sessions" on public.cashup_sessions for update to authenticated
  using ((select user_has_permission(auth.uid(), 'cashing_up', 'edit')));
grant select, insert, update, delete on public.cashup_sessions to authenticated, service_role;

do $$
declare t text;
begin
  foreach t in array array['cashup_payment_breakdowns', 'cashup_cash_counts', 'cashup_sales_breakdowns'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy "view" on public.%I for select to authenticated using ((select user_has_permission(auth.uid(), ''cashing_up'', ''view'')))', t);
    execute format('create policy "insert" on public.%I for insert to authenticated with check ((select user_has_permission(auth.uid(), ''cashing_up'', ''edit'')))', t);
    execute format('create policy "update" on public.%I for update to authenticated using ((select user_has_permission(auth.uid(), ''cashing_up'', ''edit'')))', t);
    execute format('create policy "delete" on public.%I for delete to authenticated using ((select user_has_permission(auth.uid(), ''cashing_up'', ''edit'')))', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated, service_role', t);
  end loop;
end $$;

insert into public.sites (id, name) values ('{SITE}', 'Test pub');
insert into public.employees (employee_id) values ('{EMPLOYEE}');
"""

PAYMENTS = ('[{"payment_type_code":"CASH","payment_type_label":"Cash","expected_amount":501.50,"counted_amount":500.00},'
            '{"payment_type_code":"CARD","payment_type_label":"Card","expected_amount":2775.10,"counted_amount":2775.10}]')
COUNTS = '[{"denomination":20,"quantity":30,"total_amount":600}]'


def sales(other: str = '17.00') -> str:
    return ('[{"sales_category":"drinks_sales","amount":2339.60},'
            '{"sales_category":"food_sales","amount":940.00},'
            '{"sales_category":"other_sales","amount":' + other + '}]')


def upsert_atomic_sql() -> str:
    """The current upsert_cashup_session_atomic, cut out of the void migration."""
    text = VOID_MIGRATION.read_text()
    start = text.index('CREATE OR REPLACE FUNCTION public.upsert_cashup_session_atomic(')
    end = text.index('\n$$;', start) + len('\n$$;')
    return text[start:end]


def till_send(existing: str, day: str, other: str = '17.00', counted: str = '500.00') -> str:
    payments = PAYMENTS.replace('"counted_amount":500.00', f'"counted_amount":{counted}')
    return ("select public.till_upsert_cashup_session("
            f"{existing}, '{SITE}', '{day}', 'submitted', 'Till note', "
            f"'{payments}'::jsonb, '{COUNTS}'::jsonb, '{sales(other)}'::jsonb, '{USER}', "
            f"'c0de0000-0000-4000-8000-000000000006', 1, '{EMPLOYEE}', 100.00, 0);")


def hand_save(existing: str, day: str, other: str = '17.00') -> str:
    return ("select public.upsert_cashup_session_atomic("
            f"{existing}, '{SITE}', '{day}', 'draft', 'Hand note', "
            f"'{PAYMENTS}'::jsonb, '{COUNTS}'::jsonb, '{sales(other)}'::jsonb, '{USER}');")


def as_staff(statement: str) -> str:
    """Run as a signed-in member of staff through the authenticated role, as PostgREST would."""
    return (f"set role authenticated; select set_config('request.jwt.claim.sub', '{USER}', false);\n"
            f"{statement}")


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='cashup-guard-pg-') as folder:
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

        def last(value: str) -> str:
            lines = sql(value).splitlines()
            return lines[-1] if lines else ''

        marker = "select 'marker=' || coalesce(current_setting('app.till_cashup_write', true), '');"


        def state() -> str:
            return '|'.join(sql(f"select md5(coalesce(string_agg(t::text, '|' order by id), '')) from public.{table} t;")
                            for table in ('cashup_sessions', 'cashup_payment_breakdowns', 'cashup_cash_counts', 'cashup_sales_breakdowns'))

        def refuses(value: str, message: str, label: str) -> None:
            before = state()
            result = run(value)
            if result.returncode == 0:
                raise AssertionError(f'{label}: expected an error containing {message!r}, got success')
            if message not in result.stderr:
                raise AssertionError(f'{label}: expected {message!r}, got {result.stderr!r}')
            if state() != before:
                raise AssertionError(f'{label}: refused, but a row changed')
            print(f'PASS {label}')

        def check(value: str, expected: str, label: str) -> None:
            got = last(value)
            if got != expected:
                raise AssertionError(f'{label}: expected {expected!r}, got {got!r}')
            print(f'PASS {label}')

        def works(value: str, label: str) -> str:
            result = run(value)
            if result.returncode:
                raise AssertionError(f'{label}: expected success, got {result.stderr!r}')
            print(f'PASS {label}')
            lines = result.stdout.strip().splitlines()
            return lines[-1] if lines else ''

        def child_id(table: str, session: str) -> str:
            return last(f"select id from public.{table} where cashup_session_id = '{session}' order by id limit 1;")

        try:
            sql(SETUP)
            sql(upsert_atomic_sql())
            for name in RELEASE:
                sql((MIGRATIONS / name).read_text())

            # 1. Twice.
            sql(GUARDS.read_text())
            sql(GUARDS.read_text())
            print('PASS the migration runs twice without error')

            # 3a. The till's first send of a day, with a negative sales category.
            till_day = works(till_send('null', '2026-11-10', other='-17.00'), "the till's first send of a day with a negative category works")
            check(f"select source || '|' || (select amount from public.cashup_sales_breakdowns where cashup_session_id = '{till_day}' and sales_category = 'other_sales') from public.cashup_sessions where id = '{till_day}';",
                  'oj_epos|-17.00', 'the day is till-sent and the negative amount is stored')
            check('begin;\n' + till_send('null', '2026-11-20') + '\n' + marker + '\ncommit;', 'marker=', 'no marker is left set after the till write, in the same transaction')

            # 3b. The till sends the same day again.
            works(till_send(f"'{till_day}'", '2026-11-10', other='-20.00', counted='480.00'), "the till's re-send of the same day works")
            check(f"select (select counted_amount from public.cashup_payment_breakdowns where cashup_session_id = '{till_day}' and payment_type_code = 'CASH') || '|' || (select amount from public.cashup_sales_breakdowns where cashup_session_id = '{till_day}' and sales_category = 'other_sales');",
                  '480.00|-20.00', 'the re-send replaced the figures')

            # 2. Attacks on a till-sent day, as a signed-in member of staff.
            row = f"id = '{till_day}'"
            refuses(as_staff(f"update public.cashup_sessions set source = 'manual' where {row};"),
                    'CASHUP_TILL_COLUMNS', 'a direct update setting source to manual is refused')
            refuses(as_staff(f"update public.cashup_sessions set till_float_amount = 0 where {row};"),
                    'CASHUP_TILL_COLUMNS', 'a direct change to till_float_amount is refused')
            refuses(as_staff(f"update public.cashup_sessions set till_reference = 'forged' where {row};"),
                    'CASHUP_TILL_COLUMNS', 'a direct change to till_reference is refused')
            refuses(as_staff(f"update public.cashup_sessions set total_counted_amount = 1 where {row};"),
                    'CASHUP_TILL_SENT', "a direct change to a till-sent day's totals is refused")
            refuses(as_staff(f"update public.cashup_sessions set notes = 'Edited' where {row};"),
                    'CASHUP_TILL_SENT', "a direct change to a till-sent day's notes is refused")
            refuses(as_staff(f"update public.cashup_sessions set session_date = '2026-11-09' where {row};"),
                    'CASHUP_TILL_SENT', "a direct change to a till-sent day's date is refused")
            for table, insert in (
                ('cashup_payment_breakdowns', "(cashup_session_id, payment_type_code, payment_type_label, expected_amount, counted_amount) values ('{s}', 'AMEX', 'Amex', 0, 5)"),
                ('cashup_cash_counts', "(cashup_session_id, denomination, quantity, total_amount) values ('{s}', 50, 1, 50)"),
                ('cashup_sales_breakdowns', None),
            ):
                target = child_id(table, till_day)
                if insert:
                    refuses(as_staff(f"insert into public.{table} {insert.format(s=till_day)};"),
                            'CASHUP_TILL_SENT', f'a direct insert into {table} on a till-sent day is refused')
                column = 'amount' if table == 'cashup_sales_breakdowns' else ('counted_amount' if table == 'cashup_payment_breakdowns' else 'quantity')
                refuses(as_staff(f"update public.{table} set {column} = {column} + 1 where id = '{target}';"),
                        'CASHUP_TILL_SENT', f'a direct update of {table} on a till-sent day is refused')
                refuses(as_staff(f"delete from public.{table} where id = '{target}';"),
                        'CASHUP_TILL_SENT', f'a direct delete from {table} on a till-sent day is refused')
            # The sales table has a row for every category, so its insert is tested on a till-sent
            # day without one.
            sparse = works(("select public.till_upsert_cashup_session("
                            f"null, '{SITE}', '2026-11-11', 'submitted', 'Till note', '{PAYMENTS}'::jsonb, '{COUNTS}'::jsonb, "
                            f"'[{{\"sales_category\":\"drinks_sales\",\"amount\":10}}]'::jsonb, '{USER}', "
                            f"'c0de0000-0000-4000-8000-000000000007', 2, '{EMPLOYEE}', 100.00, 0);"), 'a till-sent day with one sales category')
            refuses(as_staff(f"insert into public.cashup_sales_breakdowns (cashup_session_id, sales_category, amount) values ('{sparse}', 'food_sales', 5);"),
                    'CASHUP_TILL_SENT', 'a direct insert into cashup_sales_breakdowns on a till-sent day is refused')
            staff_day = last(as_staff(hand_save('null', '2026-11-01')))
            refuses(as_staff(f"update public.cashup_payment_breakdowns set cashup_session_id = '{till_day}' where id = '{child_id('cashup_payment_breakdowns', staff_day)}';"),
                    'CASHUP_TILL_SENT', 'moving a staff row onto a till-sent day is refused')
            refuses(as_staff(f"update public.cashup_sessions set source = 'oj_epos' where id = '{staff_day}';"),
                    'CASHUP_TILL_COLUMNS', 'setting source to oj_epos on a staff day is refused')
            refuses(as_staff(f"update public.cashup_sessions set till_float_amount = 100 where id = '{staff_day}';"),
                    'CASHUP_TILL_COLUMNS', 'setting a till column on a staff day is refused')
            refuses(as_staff(f"""insert into public.cashup_sessions (site_id, session_date, status, prepared_by_user_id, created_by_user_id, updated_by_user_id, source, till_reference, till_close_no, till_closed_by_employee_id, till_float_amount, till_service_charge_amount)
                    values ('{SITE}', '2026-11-02', 'submitted', '{USER}', '{USER}', '{USER}', 'oj_epos', 'forged', 1, '{EMPLOYEE}', 100, 0);"""),
                    'CASHUP_TILL_COLUMNS', 'creating a day marked as sent by the till is refused')
            refuses(as_staff(f"select set_config('app.till_cashup_write', 'x', true); update public.cashup_sessions set source = 'manual' where {row};"),
                    'CASHUP_TILL_COLUMNS', 'a marker naming another row does not open a till-sent day')

            # 3c. Submit, approve, lock, unlock and void a till-sent day, as staff do.
            flow_day = works(till_send('null', '2026-11-12'), 'a till-sent day for the workflow')
            flow = f"id = '{flow_day}'"
            works(as_staff(f"update public.cashup_sessions set status = 'approved', approved_by_user_id = '{MANAGER}', updated_by_user_id = '{MANAGER}', updated_at = now() where {flow};"),
                  'approving a till-sent day works')
            works(as_staff(f"update public.cashup_sessions set status = 'locked', updated_by_user_id = '{MANAGER}', updated_at = now() where {flow};"),
                  'locking a till-sent day works')
            works(as_staff(f"update public.cashup_sessions set status = 'approved', updated_by_user_id = '{MANAGER}', updated_at = now() where {flow};"),
                  'unlocking a till-sent day works')
            works(as_staff(f"update public.cashup_sessions set voided_at = now(), voided_by = '{MANAGER}', void_reason = 'Wrong day', updated_by_user_id = '{MANAGER}', updated_at = now() where {flow};"),
                  'voiding a till-sent day works')
            draft_day = works(till_send('null', '2026-11-13'), 'a till-sent draft')
            works(as_staff(f"update public.cashup_sessions set status = 'draft' where id = '{draft_day}'; update public.cashup_sessions set status = 'submitted', approved_by_user_id = null, updated_by_user_id = '{USER}', updated_at = now() where id = '{draft_day}';"),
                  'submitting a till-sent day works')

            # 3d. The take-over, then the save after it.
            taken = works(f"select public.till_cashup_take_over('{draft_day}', '{MANAGER}', 'Counted wrongly at close', 'submitted');", 'the take-over works')
            check(f"select source || '|' || till_count_includes_float || '|' || (till_taken_over_at is not null) from public.cashup_sessions where id = '{taken}';",
                  'manual|true|true', 'the take-over made the day manual and recorded the float choice')
            other_taken = works(till_send('null', '2026-11-21'), 'a second till-sent day')
            check(f"begin;\nselect public.till_cashup_take_over('{other_taken}', '{MANAGER}', 'Recount', 'submitted');\n" + marker + '\ncommit;',
                  'marker=', 'no marker is left set after the take-over, in the same transaction')

            def save(includes_float: str, other: str = '17.00') -> str:
                return (f"select public.till_cashup_save_taken_over('{taken}', 'draft', 'Hand note', '{PAYMENTS}'::jsonb, "
                        f"'{COUNTS}'::jsonb, '{sales(other)}'::jsonb, '{MANAGER}', {includes_float});")

            works(save('false', other='-5.00'), 'the save after a take-over works with the count as cash only and a negative category')
            check(f"select till_count_includes_float || '|' || (select amount from public.cashup_sales_breakdowns where cashup_session_id = '{taken}' and sales_category = 'other_sales') from public.cashup_sessions where id = '{taken}';",
                  'false|-5.00', 'the float choice and the negative amount are stored')
            works(save('true'), 'the save after a take-over works with the float in the count')
            check(f"select till_count_includes_float::text from public.cashup_sessions where id = '{taken}';", 'true', 'the float choice changed back')
            check('begin;\n' + save('true') + '\n' + marker + '\ncommit;', 'marker=', 'no marker is left set after the save, in the same transaction')
            refuses(as_staff(f"update public.cashup_sessions set till_count_includes_float = false where id = '{taken}';"),
                    'CASHUP_TILL_COLUMNS', 'a direct change to till_count_includes_float on a day taken over is refused')
            refuses(as_staff(f"update public.cashup_sessions set source = 'oj_epos' where id = '{taken}';"),
                    'CASHUP_TILL_COLUMNS', 'a direct change of source on a day taken over is refused')
            works(as_staff(f"update public.cashup_sales_breakdowns set amount = -6 where cashup_session_id = '{taken}' and sales_category = 'other_sales';"),
                  'a day taken over can take a negative amount directly')
            works(as_staff(f"update public.cashup_sessions set notes = 'Recounted' where id = '{taken}';"),
                  'a day taken over can be edited directly like any staff day')

            # 3e. A staff-entered day, end to end.
            works(as_staff(f"update public.cashup_sessions set notes = 'Staff note' where id = '{staff_day}';"), 'a staff day can be edited directly')
            works(as_staff(f"insert into public.cashup_cash_counts (cashup_session_id, denomination, quantity, total_amount) values ('{staff_day}', 50, 1, 50);"),
                  'a staff day takes a direct child insert')
            works(as_staff(f"update public.cashup_sales_breakdowns set amount = 3 where cashup_session_id = '{staff_day}' and sales_category = 'other_sales';"),
                  'a staff day takes a direct child update')
            works(as_staff(f"delete from public.cashup_cash_counts where cashup_session_id = '{staff_day}' and denomination = 50;"),
                  'a staff day takes a direct child delete')
            works(as_staff(hand_save(f"'{staff_day}'", '2026-11-01')), 'a staff day takes the hand save')
            works(f"delete from public.cashup_sessions where id = '{staff_day}';", 'a staff day can be deleted, its child rows going by cascade')
            check(f"select count(*) from public.cashup_payment_breakdowns where cashup_session_id = '{staff_day}';", '0', 'the cascade removed the child rows')

            # 3f. The service deletes a till-sent day.
            works(f"delete from public.cashup_sessions where id = '{sparse}';", 'a till-sent day deleted by the service is not refused by the cascade')

            # 4. Negative sales on a day neither sent by the till nor taken over.
            refuses(as_staff(hand_save('null', '2026-11-03', other='-1.00')), 'CASHUP_SALES_NEGATIVE', 'a new staff day with a negative category is refused')
            other_staff = last(as_staff(hand_save('null', '2026-11-04')))
            refuses(as_staff(hand_save(f"'{other_staff}'", '2026-11-04', other='-1.00')), 'CASHUP_SALES_NEGATIVE', 'a hand save of a staff day with a negative category is refused')
            refuses(as_staff(f"update public.cashup_sales_breakdowns set amount = -1 where cashup_session_id = '{other_staff}' and sales_category = 'other_sales';"),
                    'CASHUP_SALES_NEGATIVE', 'a direct update to a negative amount on a staff day is refused')
            sql(f"delete from public.cashup_sales_breakdowns where cashup_session_id = '{other_staff}' and sales_category = 'food_sales';")
            refuses(as_staff(f"insert into public.cashup_sales_breakdowns (cashup_session_id, sales_category, amount) values ('{other_staff}', 'food_sales', -1);"),
                    'CASHUP_SALES_NEGATIVE', 'a direct insert of a negative amount on a staff day is refused')

            # 5. The trigger functions.
            for name in ('cashup_sessions_till_guard', 'cashup_child_till_guard', 'cashup_sales_negative_guard'):
                check(f"select p.prosecdef::text || '|' || coalesce(array_to_string(p.proconfig, ','), '') || '|' || has_function_privilege('anon', p.oid, 'EXECUTE') || '|' || has_function_privilege('authenticated', p.oid, 'EXECUTE') from pg_proc p where p.proname = '{name}';",
                      'true|search_path=public|false|false', f'{name} is SECURITY DEFINER, search_path = public, not executable by anon or authenticated')
            print('ALL PASS')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
