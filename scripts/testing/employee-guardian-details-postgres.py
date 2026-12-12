#!/usr/bin/env python3
"""Test the parent or guardian columns migration in a disposable local Postgres.

Applies supabase/migrations/20261212170000_employee_guardian_details.sql to a stand-in employees
table that already holds a row, and checks: the two columns exist and are nullable text, the
existing row is untouched (both null), running it twice changes nothing, values can be stored and
cleared, and the rollback in the migration's header removes them again.

Synthetic data only, on a Unix socket with no network listener.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))
MIGRATION = ROOT / 'supabase/migrations/20261212170000_employee_guardian_details.sql'


def main():
    # Short prefix: a Unix socket path over 103 bytes fails.
    with tempfile.TemporaryDirectory(prefix='grd-', dir='/tmp') as folder:
        work = Path(folder)
        socket = work / 's'
        socket.mkdir()
        subprocess.run([str(PG / 'initdb'), '-D', str(work / 'db'), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([str(PG / 'pg_ctl'), '-D', str(work / 'db'), '-l', str(work / 'log'), '-o', f"-k {socket} -c listen_addresses=''", '-w', 'start'], check=True, capture_output=True)

        def sql(statement):
            result = subprocess.run([str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-At', '-v', 'ON_ERROR_STOP=1'], input=statement, text=True, capture_output=True)
            if result.returncode:
                raise AssertionError(result.stderr)
            return result.stdout.strip()

        def columns():
            return sql("""SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable, ',' ORDER BY column_name)
                          FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'employees' AND column_name LIKE 'guardian_%'""")

        try:
            sql("""CREATE TABLE public.employees (employee_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), first_name text, date_of_birth date);
                   INSERT INTO public.employees (first_name, date_of_birth) VALUES ('Sam', '2010-01-01');""")
            assert columns() == ''
            migration = MIGRATION.read_text()
            sql(migration)
            assert columns() == 'guardian_email:text:YES,guardian_name:text:YES', columns()
            assert sql("SELECT guardian_name IS NULL AND guardian_email IS NULL FROM public.employees WHERE first_name = 'Sam'") == 't'
            print('PASS the migration adds two nullable text columns and leaves the existing row alone')

            sql(migration)
            assert columns() == 'guardian_email:text:YES,guardian_name:text:YES'
            print('PASS running it twice changes nothing')

            sql("UPDATE public.employees SET guardian_name = 'Pat Example', guardian_email = 'pat@example.com' WHERE first_name = 'Sam'")
            assert sql("SELECT guardian_name || '|' || guardian_email FROM public.employees") == 'Pat Example|pat@example.com'
            sql("UPDATE public.employees SET guardian_name = NULL, guardian_email = NULL")
            assert sql("SELECT count(*) FROM public.employees WHERE guardian_name IS NULL AND guardian_email IS NULL") == '1'
            print('PASS values can be stored and cleared')

            sql("ALTER TABLE public.employees DROP COLUMN IF EXISTS guardian_name, DROP COLUMN IF EXISTS guardian_email;")
            assert columns() == ''
            print('PASS the rollback in the migration header removes both columns')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(work / 'db'), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
