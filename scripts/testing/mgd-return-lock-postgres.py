#!/usr/bin/env python3
"""Run 20261219194500_finance_mem_mgd_return_lock.sql in an isolated socket-only PostgreSQL database.

E7 (finance review). The MGD submitted/paid lock was only in the app; the sync trigger
mgd_collection_sync_return() recalculated a filed return's totals whatever its status. The migration
adds mgd_collection_return_lock, a BEFORE INSERT OR UPDATE OR DELETE trigger on mgd_collections.

The harness builds mgd_collections and mgd_returns with the sync trigger, both read from
20260405130000_mileage_expenses_mgd.sql, and proves:

  1. the migration runs twice without error;
  2. on a submitted return and on a paid return, each refused with nothing changed:
     a. inserting a collection dated inside it;
     b. editing a collection inside it (amount, notes);
     c. moving a collection out of it;
     d. moving a collection into it from an open return;
     e. deleting a collection inside it;
     and the return's totals are as they were;
  3. legitimate paths still work:
     a. the first collection of a quarter creates an open return and its totals;
     b. editing, moving and deleting collections between open returns keeps both totals right;
     c. submitting, paying and reopening a return (writes mgd_returns only);
     d. after reopening, the collections can be changed again and the totals follow;
     e. the period boundaries (first and last day) are inside, the day after is not;
  4. the trigger function is SECURITY DEFINER with search_path = public and not executable by
     anon or authenticated.

Run with: LC_ALL=C python3 scripts/testing/mgd-return-lock-postgres.py
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATIONS = ROOT / 'supabase/migrations'
BASE = MIGRATIONS / '20260405130000_mileage_expenses_mgd.sql'
LOCK = MIGRATIONS / '20261219194500_finance_mem_mgd_return_lock.sql'

SETUP = """
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create schema auth;
create table auth.users (id uuid primary key);
"""


def base_sql() -> str:
    """mgd_collections, mgd_returns, set_updated_at and the sync trigger, cut out of the base migration."""
    text = BASE.read_text()
    start = text.index('CREATE TABLE public.mgd_collections (')
    tables_end = text.index('CREATE INDEX idx_mgd_collections_date')
    returns_start = text.index('CREATE TABLE public.mgd_returns (')
    returns_end = text.index('ALTER TABLE public.mgd_returns ENABLE ROW LEVEL SECURITY;')
    sync_start = text.index('CREATE OR REPLACE FUNCTION public.mgd_collection_sync_return()')
    sync_end = text.index('FOR EACH ROW EXECUTE FUNCTION public.mgd_collection_sync_return();') + len(
        'FOR EACH ROW EXECUTE FUNCTION public.mgd_collection_sync_return();')
    return '\n'.join([
        text[start:tables_end],
        text[returns_start:returns_end],
        """create function public.set_updated_at() returns trigger language plpgsql as $$
           begin new.updated_at = now(); return new; end; $$;
           create trigger trg_mgd_collections_updated_at before update on public.mgd_collections
             for each row execute function public.set_updated_at();
           create trigger trg_mgd_returns_updated_at before update on public.mgd_returns
             for each row execute function public.set_updated_at();""",
        text[sync_start:sync_end],
        "alter table public.mgd_returns add column machine_count integer not null default 1;",
    ])


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='mgd-lock-pg-') as folder:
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
                            for table in ('mgd_collections', 'mgd_returns'))

        def refuses(value: str, label: str) -> None:
            before = state()
            result = run(value)
            if result.returncode == 0:
                raise AssertionError(f'{label}: expected MGD_RETURN_LOCKED, got success')
            if 'MGD_RETURN_LOCKED' not in result.stderr:
                raise AssertionError(f'{label}: expected MGD_RETURN_LOCKED, got {result.stderr!r}')
            if state() != before:
                raise AssertionError(f'{label}: refused, but a row changed')
            print(f'PASS {label}')

        def works(value: str, label: str) -> str:
            result = run(value)
            if result.returncode:
                raise AssertionError(f'{label}: expected success, got {result.stderr!r}')
            print(f'PASS {label}')
            lines = result.stdout.strip().splitlines()
            return lines[-1] if lines else ''

        def check(value: str, expected: str, label: str) -> None:
            got = last(value)
            if got != expected:
                raise AssertionError(f'{label}: expected {expected!r}, got {got!r}')
            print(f'PASS {label}')

        def add(day: str, take: str = '100.00', vat: str = '10.00') -> str:
            return f"insert into public.mgd_collections (collection_date, net_take, vat_on_supplier) values ('{day}', {take}, {vat}) returning id;"

        def totals(start: str) -> str:
            return f"select status || '|' || total_net_take || '|' || total_mgd || '|' || total_vat_on_supplier from public.mgd_returns where period_start = '{start}';"

        def set_status(start: str, status: str) -> str:
            extra = {
                'submitted': ", submitted_at = now()",
                'paid': ", date_paid = current_date",
                'open': ", submitted_at = null, submitted_by = null, date_paid = null",
            }[status]
            return f"update public.mgd_returns set status = '{status}'{extra} where period_start = '{start}';"

        try:
            sql(SETUP)
            sql(base_sql())
            sql(LOCK.read_text())
            sql(LOCK.read_text())
            print('PASS the migration runs twice without error')

            # 3a. First collection of each quarter creates an open return.
            aug = works(add('2026-08-01'), 'a collection on the first day of Aug-Oct')
            works(add('2026-10-31', '50.00', '5.00'), 'a collection on the last day of Aug-Oct')
            nov = works(add('2026-11-15', '200.00', '20.00'), 'a collection in Nov-Jan')
            may = works(add('2026-06-10', '40.00', '4.00'), 'a collection in May-Jul')
            check(totals('2026-08-01'), 'open|150.00|30.00|15.00', 'Aug-Oct is open with both collections')
            check(totals('2026-11-01'), 'open|200.00|40.00|20.00', 'Nov-Jan is open')

            # 3b. Edits, moves and deletes between open returns.
            works(f"update public.mgd_collections set net_take = 60.00 where id = '{may}';", 'editing a collection in an open return works')
            works(f"update public.mgd_collections set collection_date = '2026-07-31' where id = '{may}';", 'moving within an open return works')
            check(totals('2026-05-01'), 'open|60.00|12.00|4.00', 'May-Jul totals follow the edit')

            # 2. Submitted, then paid: every change to Aug-Oct is refused.
            works(set_status('2026-08-01', 'submitted'), 'submitting Aug-Oct works')
            for status in ('submitted', 'paid'):
                if status == 'paid':
                    works(set_status('2026-08-01', 'paid'), 'paying Aug-Oct works')
                refuses(add('2026-09-01'), f'{status}: inserting a collection inside the return is refused')
                refuses(add('2026-08-01'), f'{status}: inserting on the first day of the return is refused')
                refuses(add('2026-10-31'), f'{status}: inserting on the last day of the return is refused')
                refuses(f"update public.mgd_collections set net_take = 1 where id = '{aug}';", f'{status}: editing an amount inside the return is refused')
                refuses(f"update public.mgd_collections set notes = 'x' where id = '{aug}';", f'{status}: editing notes inside the return is refused')
                refuses(f"update public.mgd_collections set collection_date = '2026-11-02' where id = '{aug}';", f'{status}: moving a collection out of the return is refused')
                refuses(f"update public.mgd_collections set collection_date = '2026-09-02' where id = '{nov}';", f'{status}: moving a collection into the return is refused')
                refuses(f"delete from public.mgd_collections where id = '{aug}';", f'{status}: deleting a collection inside the return is refused')
                check(totals('2026-08-01'), f'{status}|150.00|30.00|15.00', f'{status}: the return totals are unchanged')

            # 3e. The day after the period is a different, open return.
            works(add('2026-11-01', '10.00', '1.00'), 'the day after a paid return is not locked')
            check(totals('2026-11-01'), 'open|210.00|42.00|21.00', 'Nov-Jan totals include it')

            # 3c/3d. Reopen from paid, then change again.
            works(set_status('2026-08-01', 'open'), 'reopening a paid return works')
            works(f"update public.mgd_collections set net_take = 120.00 where id = '{aug}';", 'after reopening, an edit works')
            works(f"update public.mgd_collections set collection_date = '2026-11-03' where id = '{aug}';", 'after reopening, a move out works')
            check(totals('2026-08-01'), 'open|50.00|10.00|5.00', 'the reopened return lost the moved collection')
            check(totals('2026-11-01'), 'open|330.00|66.00|31.00', 'the other return gained it')
            works(f"delete from public.mgd_collections where id = '{aug}';", 'after reopening, a delete works')
            works(set_status('2026-08-01', 'submitted'), 'submitting again works')
            works(set_status('2026-08-01', 'open'), 'reopening a submitted return works')
            works(f"update public.mgd_returns set machine_count = 2 where period_start = '2026-08-01';", 'changing the machine count on a return works')

            # 4. The function.
            check("select p.prosecdef::text || '|' || coalesce(array_to_string(p.proconfig, ','), '') || '|' || has_function_privilege('anon', p.oid, 'EXECUTE') || '|' || has_function_privilege('authenticated', p.oid, 'EXECUTE') from pg_proc p where p.proname = 'mgd_collection_return_lock';",
                  'true|search_path=public|false|false', 'mgd_collection_return_lock is SECURITY DEFINER, search_path = public, not executable by anon or authenticated')
            print('ALL PASS')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
