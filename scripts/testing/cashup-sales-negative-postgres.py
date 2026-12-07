#!/usr/bin/env python3
"""Run 20261207100400_cashup_sales_breakdowns_allow_negative.sql in isolated socket-only PostgreSQL.

The migration drops the amount >= 0 check on cashup_sales_breakdowns so a day of net refunds from the
till can be stored (LA18, A2). A drop by a wrong name would be silent, so the migration then raises if
any check on the amount column that holds it at zero or more is still there. The harness proves:

  1. on the table as 20260701000007_greene_king_pnl_benchmark.sql made it (an inline
     CHECK (amount >= 0), which Postgres names cashup_sales_breakdowns_amount_check), the check is
     gone and a negative amount is stored;
  2. the migration runs twice without error;
  3. when the same check carries another name, the migration raises and changes nothing;
  4. when another named check is written the way pg_get_constraintdef shows it
     (CHECK ((amount >= (0)::numeric))), the migration raises too;
  5. the sales category check is kept.

Run with: LC_ALL=C python3 scripts/testing/cashup-sales-negative-postgres.py
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATION = ROOT / 'supabase/migrations/20261207100400_cashup_sales_breakdowns_allow_negative.sql'

SESSION = '11111111-1111-4111-8111-111111111111'

SESSIONS = f"""
create table public.cashup_sessions (id uuid primary key);
insert into public.cashup_sessions values ('{SESSION}');
"""

# The table as 20260701000007_greene_king_pnl_benchmark.sql creates it.
AS_LIVE = """
create table public.cashup_sales_breakdowns (
  id uuid primary key default gen_random_uuid(),
  cashup_session_id uuid not null references public.cashup_sessions(id) on delete cascade,
  sales_category text not null check (sales_category in ('drinks_sales', 'food_sales', 'other_sales')),
  amount numeric(12, 2) not null default 0 check (amount >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (cashup_session_id, sales_category)
);
"""

OTHER_NAME = AS_LIVE.replace('check (amount >= 0)', 'constraint sales_amount_not_negative check (amount >= 0)')
CAST_FORM = AS_LIVE.replace('check (amount >= 0)', 'constraint sales_amount_cast check ((amount >= (0)::numeric))')


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='cashup-negative-pg-') as folder:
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

        checks = ("select string_agg(conname, ',' order by conname) from pg_constraint "
                  "where conrelid = 'public.cashup_sales_breakdowns'::regclass and contype = 'c';")

        def fresh_table(definition: str) -> None:
            sql('drop table if exists public.cashup_sales_breakdowns; drop table if exists public.cashup_sessions;'
                + SESSIONS + definition)

        try:
            # 1. The table as live.
            fresh_table(AS_LIVE)
            check(checks, 'cashup_sales_breakdowns_amount_check,cashup_sales_breakdowns_sales_category_check',
                  'the live table carries cashup_sales_breakdowns_amount_check')
            sql(MIGRATION.read_text())
            check(checks, 'cashup_sales_breakdowns_sales_category_check', 'the amount check is gone and the category check is kept')
            sql(f"insert into public.cashup_sales_breakdowns (cashup_session_id, sales_category, amount) values ('{SESSION}', 'other_sales', -17.00);")
            check('select amount from public.cashup_sales_breakdowns;', '-17.00', 'a negative amount is stored')

            # 2. Twice.
            sql(MIGRATION.read_text())
            print('PASS the migration runs twice without error')

            # 3 and 4. The check under another name.
            for label, definition, name in (
                ('another name', OTHER_NAME, 'sales_amount_not_negative'),
                ('the cast form pg_get_constraintdef shows', CAST_FORM, 'sales_amount_cast'),
            ):
                fresh_table(definition)
                refuses(MIGRATION.read_text(), 'cashup_sales_breakdowns still holds amount at zero or more',
                        f'a check under {label} makes the migration raise')
                check(checks, f'cashup_sales_breakdowns_sales_category_check,{name}', f'with {label} the migration changed nothing')
            print('ALL PASS')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
