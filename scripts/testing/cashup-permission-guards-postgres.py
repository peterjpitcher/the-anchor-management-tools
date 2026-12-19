#!/usr/bin/env python3
"""Run 20261219190000_cashup_permission_guards.sql in an isolated socket-only PostgreSQL database.

Cashing up review (C1, C3, C8, C9). Before it, upsert_cashup_session_atomic checked no permission
and trusted p_user_id and p_status, and the cashup_sessions UPDATE policy let any one of edit,
submit, approve, lock, unlock or manage change any column. The migration checks permissions in the
function and adds triggers on the session and child tables.

The harness builds the cash-up tables and their policies as cashup-till-sent-guard-postgres.py does,
loads the LA18 release and its guards from their files, then this migration, with
user_has_permission reading a small table so each signed-in user holds only the permissions given
here. It proves:

  1. the migration runs twice without error;
  2. an editor (create, edit, submit, view, delete) is refused, with nothing changed:
     a. saving a new day as approved or locked through the function;
     b. approving or locking with a direct update (an approver set on a day below approved is
        cleared);
     c. changing an approved day through the function, a direct update or its child rows;
     d. deleting a submitted day; voiding without manage;
  3. legitimate paths still work:
     a. the editor's own draft, recorded as the editor whatever p_user_id says, then submitted;
     b. the approver approves (approver set), keeps the day approved through a save, sends it back
        to submitted (approver cleared, C9), approves, locks and unlocks;
     c. the service role (no signed-in user) saves as approved, and the till's write still works;
     d. a draft is deleted, its child rows going by cascade;
  4. a locked day refuses child row changes and figure changes, even from the approver;
  5. the trigger functions are SECURITY DEFINER with search_path = public and not executable by
     anon or authenticated, and upsert_cashup_session_atomic keeps its definer, search_path and
     grants.

Run with: LC_ALL=C python3 scripts/testing/cashup-permission-guards-postgres.py
"""
import importlib.util
from pathlib import Path
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('cashup_till_guard', HERE / 'cashup-till-sent-guard-postgres.py')
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)  # type: ignore[union-attr]

PG = base.PG
MIGRATIONS = base.MIGRATIONS
MIGRATION = MIGRATIONS / '20261219190000_cashup_permission_guards.sql'
SITE = base.SITE
PAYMENTS = base.PAYMENTS
COUNTS = base.COUNTS

EDITOR = '55555555-5555-4555-8555-555555555555'
APPROVER = '66666666-6666-4666-8666-666666666666'
SOMEONE_ELSE = '77777777-7777-4777-8777-777777777777'

ALL_PERMISSIONS_FUNCTION = """create function public.user_has_permission(p_user uuid, p_module text, p_action text) returns boolean
  language sql stable as $$ select p_user is not null $$;"""
TABLE_PERMISSIONS_FUNCTION = f"""create table public.test_permissions (user_id uuid not null, action text not null);
grant select on public.test_permissions to authenticated, service_role;
insert into public.test_permissions (user_id, action)
  select '{EDITOR}'::uuid, a from unnest(array['view', 'create', 'edit', 'submit', 'delete']) a
  union all
  select '{APPROVER}'::uuid, a from unnest(array['view', 'create', 'edit', 'submit', 'approve', 'lock', 'unlock', 'manage', 'delete']) a;
create function public.user_has_permission(p_user uuid, p_module text, p_action text) returns boolean
  language sql stable as $$
    select exists (select 1 from public.test_permissions where user_id = p_user and action = p_action)
  $$;"""

assert ALL_PERMISSIONS_FUNCTION in base.SETUP
SETUP = base.SETUP.replace(ALL_PERMISSIONS_FUNCTION, TABLE_PERMISSIONS_FUNCTION) + """
create policy "delete sessions" on public.cashup_sessions for delete to authenticated
  using ((select user_has_permission(auth.uid(), 'cashing_up', 'delete')));
"""


def as_user(user: str, statement: str) -> str:
    return (f"set role authenticated; select set_config('request.jwt.claim.sub', '{user}', false);\n"
            f"{statement}")


def save(existing: str, day: str, status: str, user_arg: str, notes: str = 'Hand note') -> str:
    return ("select public.upsert_cashup_session_atomic("
            f"{existing}, '{SITE}', '{day}', '{status}', '{notes}', "
            f"'{PAYMENTS}'::jsonb, '{COUNTS}'::jsonb, '{base.sales()}'::jsonb, '{user_arg}');")


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='cashup-perm-pg-') as folder:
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

        try:
            sql(SETUP)
            sql(base.upsert_atomic_sql())
            for name in base.RELEASE:
                sql((MIGRATIONS / name).read_text())
            sql(base.GUARDS.read_text())

            # 1. Twice.
            sql(MIGRATION.read_text())
            sql(MIGRATION.read_text())
            print('PASS the migration runs twice without error')

            # 2a. The editor cannot create an approved or locked day.
            refuses(as_user(EDITOR, save('null', '2026-12-01', 'approved', EDITOR)), 'CASHUP_PERMISSION', 'an editor cannot save a new day as approved')
            refuses(as_user(EDITOR, save('null', '2026-12-01', 'locked', EDITOR)), 'CASHUP_PERMISSION', 'an editor cannot save a new day as locked')
            refuses(as_user(EDITOR, f"""insert into public.cashup_sessions (site_id, session_date, status, prepared_by_user_id, created_by_user_id, updated_by_user_id)
                    values ('{SITE}', '2026-12-01', 'approved', '{EDITOR}', '{EDITOR}', '{EDITOR}');"""),
                    'CASHUP_PERMISSION', 'an editor cannot insert an approved day directly')

            # 3a. The editor's own draft, recorded as the editor.
            day = works(as_user(EDITOR, save('null', '2026-12-01', 'draft', SOMEONE_ELSE)), "the editor saves a draft")
            check(f"select prepared_by_user_id || '|' || updated_by_user_id from public.cashup_sessions where id = '{day}';",
                  f'{EDITOR}|{EDITOR}', 'the day is recorded as the editor, not the user the call named')
            works(as_user(EDITOR, save(f"'{day}'", '2026-12-01', 'submitted', EDITOR)), 'the editor submits the day')

            # 2b. The editor cannot approve, lock or set the approver directly.
            refuses(as_user(EDITOR, f"update public.cashup_sessions set status = 'approved', approved_by_user_id = '{EDITOR}' where id = '{day}';"),
                    'CASHUP_PERMISSION', 'an editor cannot approve with a direct update')
            works(as_user(EDITOR, f"update public.cashup_sessions set approved_by_user_id = '{EDITOR}' where id = '{day}';"),
                  'a direct update setting the approver on a submitted day runs')
            check(f"select coalesce(approved_by_user_id::text, '-') from public.cashup_sessions where id = '{day}';",
                  '-', 'but a day below approved never keeps an approver (C9)')
            refuses(as_user(EDITOR, save(f"'{day}'", '2026-12-01', 'approved', EDITOR)), 'CASHUP_PERMISSION', 'an editor cannot approve through the save')
            refuses(as_user(EDITOR, f"delete from public.cashup_sessions where id = '{day}';"),
                    'CASHUP_WORKFLOW', 'a submitted day cannot be deleted')
            refuses(as_user(EDITOR, f"update public.cashup_sessions set voided_at = now(), voided_by = '{EDITOR}', void_reason = 'x' where id = '{day}';"),
                    'CASHUP_PERMISSION', 'an editor without manage cannot void')

            # 3b. The approver's flow.
            works(as_user(APPROVER, f"update public.cashup_sessions set status = 'approved', approved_by_user_id = '{APPROVER}' where id = '{day}';"),
                  'the approver approves the day')

            # 2c. The editor cannot change the approved day.
            refuses(as_user(EDITOR, save(f"'{day}'", '2026-12-01', 'draft', EDITOR)), 'CASHUP_PERMISSION', 'an editor cannot save over an approved day')
            refuses(as_user(EDITOR, f"update public.cashup_sessions set notes = 'Edited' where id = '{day}';"),
                    'CASHUP_PERMISSION', "an editor cannot change an approved day's notes directly")
            refuses(as_user(EDITOR, f"update public.cashup_sessions set status = 'draft' where id = '{day}';"),
                    'CASHUP_PERMISSION', 'an editor cannot move an approved day back to draft')
            refuses(as_user(EDITOR, f"update public.cashup_cash_counts set quantity = quantity + 1 where cashup_session_id = '{day}';"),
                    'CASHUP_PERMISSION', "an editor cannot change an approved day's cash count rows")

            works(as_user(APPROVER, save(f"'{day}'", '2026-12-01', 'approved', APPROVER, notes='Recounted')), 'the approver saves the day and keeps it approved')
            check(f"select status || '|' || coalesce(approved_by_user_id::text, '-') from public.cashup_sessions where id = '{day}';",
                  f'approved|{APPROVER}', 'the day is still approved with its approver')
            works(as_user(APPROVER, save(f"'{day}'", '2026-12-01', 'submitted', APPROVER)), 'the approver sends the day back to submitted')
            check(f"select status || '|' || coalesce(approved_by_user_id::text, '-') from public.cashup_sessions where id = '{day}';",
                  'submitted|-', 'the approver is cleared below approved (C9)')
            works(as_user(APPROVER, f"update public.cashup_sessions set status = 'approved', approved_by_user_id = '{APPROVER}' where id = '{day}';"),
                  'the approver approves again')
            works(as_user(APPROVER, f"update public.cashup_sessions set status = 'locked' where id = '{day}';"), 'the approver locks the day')

            # 4. A locked day.
            refuses(as_user(APPROVER, f"insert into public.cashup_cash_counts (cashup_session_id, denomination, quantity, total_amount) values ('{day}', 50, 1, 50);"),
                    'CASHUP_WORKFLOW', 'a locked day refuses a new child row, even from the approver')
            refuses(as_user(APPROVER, f"update public.cashup_sessions set notes = 'Late edit' where id = '{day}';"),
                    'CASHUP_WORKFLOW', "a locked day's notes cannot change")
            refuses(as_user(EDITOR, f"update public.cashup_sessions set status = 'approved' where id = '{day}';"),
                    'CASHUP_PERMISSION', 'an editor cannot unlock')
            works(as_user(APPROVER, f"update public.cashup_sessions set status = 'approved' where id = '{day}';"), 'the approver unlocks the day')
            check(f"select status || '|' || coalesce(approved_by_user_id::text, '-') from public.cashup_sessions where id = '{day}';",
                  f'approved|{APPROVER}', 'unlocking keeps the approver')

            # 3c. The service role is unchanged.
            service_day = works(save('null', '2026-12-02', 'approved', SOMEONE_ELSE), 'the service role can still save a day as approved')
            check(f"select prepared_by_user_id || '|' || coalesce(approved_by_user_id::text, '-') from public.cashup_sessions where id = '{service_day}';",
                  f'{SOMEONE_ELSE}|{SOMEONE_ELSE}', 'the service role save keeps the named user, approver set on an approved insert')
            till_day = works(base.till_send('null', '2026-12-03'), "the till's write still works")
            works(base.till_send(f"'{till_day}'", '2026-12-03'), "the till's re-send still works")

            # 3d. A draft is deleted.
            draft = works(as_user(EDITOR, save('null', '2026-12-04', 'draft', EDITOR)), 'the editor saves another draft')
            works(as_user(EDITOR, f"delete from public.cashup_sessions where id = '{draft}';"), 'a draft is deleted')
            check(f"select count(*) from public.cashup_payment_breakdowns where cashup_session_id = '{draft}';", '0', 'its child rows went by cascade')

            # 5. Definitions.
            for name in ('cashup_sessions_workflow_guard', 'cashup_child_workflow_guard'):
                check(f"select p.prosecdef::text || '|' || coalesce(array_to_string(p.proconfig, ','), '') || '|' || has_function_privilege('anon', p.oid, 'EXECUTE') || '|' || has_function_privilege('authenticated', p.oid, 'EXECUTE') from pg_proc p where p.proname = '{name}';",
                      'true|search_path=public|false|false', f'{name} is SECURITY DEFINER, search_path = public, not executable by anon or authenticated')
            check("select p.prosecdef::text || '|' || coalesce(array_to_string(p.proconfig, ','), '') || '|' || has_function_privilege('anon', p.oid, 'EXECUTE') || '|' || has_function_privilege('authenticated', p.oid, 'EXECUTE') || '|' || has_function_privilege('service_role', p.oid, 'EXECUTE') from pg_proc p where p.proname = 'upsert_cashup_session_atomic';",
                  'true|search_path=public|false|true|true', 'upsert_cashup_session_atomic keeps SECURITY DEFINER, search_path and its grants')
            print('ALL PASS')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
