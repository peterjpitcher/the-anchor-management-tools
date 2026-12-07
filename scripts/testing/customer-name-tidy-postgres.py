#!/usr/bin/env python3
"""Run the customer-name-tidy migration in an isolated socket-only PostgreSQL database.

customers is a fixture with the columns the trigger touches, production's name propagation trigger
(recording into a table here) and grants. It shows the defect first (a name in capitals is stored
as typed), then runs the migration and checks the rule: capitals and lower case become first-letter
capitals, stray spaces go, mixed case and two-letter values are left alone, a walk-in placeholder is only trimmed, the fixed names the app
writes pass through, an edit is tidied as well as an insert, the tidy-up of an existing row
(SET first_name = first_name) fires the propagation trigger only for rows that change, and a role
with no EXECUTE on the function can still insert. Accented names are checked against production in
the migration packet, because this harness runs without a locale.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATION = ROOT / 'supabase/migrations/20261207190916_customer_name_tidy.sql'

SETUP = r"""
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE TABLE public.customers (id serial PRIMARY KEY, first_name text NOT NULL, last_name text NOT NULL DEFAULT '',
  is_placeholder boolean NOT NULL DEFAULT false,
  CHECK (length(first_name) <= 100 AND length(last_name) <= 100));
GRANT SELECT, INSERT, UPDATE ON public.customers TO authenticated;
GRANT USAGE ON SEQUENCE public.customers_id_seq TO authenticated;
GRANT ALL ON public.customers TO service_role;
CREATE TABLE public.name_trigger_fired (customer_id int);
CREATE FUNCTION public.propagate_customer_name_to_bookings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO public.name_trigger_fired VALUES (NEW.id); RETURN NEW; END $$;
CREATE TRIGGER propagate_customer_name_trigger AFTER UPDATE OF first_name, last_name ON public.customers
  FOR EACH ROW WHEN (OLD.first_name IS DISTINCT FROM NEW.first_name OR OLD.last_name IS DISTINCT FROM NEW.last_name)
  EXECUTE FUNCTION public.propagate_customer_name_to_bookings();
INSERT INTO public.customers (first_name, last_name) VALUES
  ('LOVEDEEP', 'VAID'), ('Paul', 'BATTLE'), ('KALAIY', 'CK'), ('nicola', 'thomson'), ('Lorraine ', ''),
  ('Brooke', ' '), ('Kerry', 'McManus'), ('Pat', 'Real');
CREATE FUNCTION fixture_assert(boolean,text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF $1 IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL %',$2; END IF; RAISE NOTICE 'PASS %',$2; END $$;
"""

# What is typed (first, last) and what must be stored.
CASES = [
    ('LOVEDEEP', 'VAID', 'Lovedeep', 'Vaid'),
    ('Paul', 'BATTLE', 'Paul', 'Battle'),
    ('KALAIY', 'CK', 'Kalaiy', 'CK'),
    ('JR', 'Smith', 'JR', 'Smith'),
    ('BA', 'Jazz', 'BA', 'Jazz'),
    ('nicola', 'thomson', 'Nicola', 'Thomson'),
    ('sam', 'Allan', 'Sam', 'Allan'),
    ('  Mary   Ann ', ' More ', 'Mary Ann', 'More'),
    ('Brooke', ' ', 'Brooke', ''),
    ('Kerry', 'McManus', 'Kerry', 'McManus'),
    ('Ann', 'MacDonald', 'Ann', 'MacDonald'),
    ('Jo', 'LaRosa', 'Jo', 'LaRosa'),
    ('SIOBHAN', "O''BRIEN", 'Siobhan', "O''Brien"),
    ('ANNE-MARIE', 'SMITH-JONES', 'Anne-Marie', 'Smith-Jones'),
    ('MARY ANN', 'VAN DER BERG', 'Mary Ann', 'Van Der Berg'),
    ('Darrel', 'B', 'Darrel', 'B'),
    ('darrel', 'b', 'Darrel', 'B'),
    ('.', '', '.', ''),
    ('Walk-in', '', 'Walk-in', ''),
    ('Walk-in', 'Guest', 'Walk-in', 'Guest'),
    ('Guest', 'Guest', 'Guest', 'Guest'),
    ('Unknown', '', 'Unknown', ''),
    ('Erased', 'Customer', 'Erased', 'Customer'),
    ('Deleted', 'Customer', 'Deleted', 'Customer'),
    ('Merged', 'Customer', 'Merged', 'Customer'),
    ('Table for 2', '', 'Table for 2', ''),
    ('', '', '', ''),
]


def main():
    with tempfile.TemporaryDirectory(prefix='name-tidy-pg-') as folder:
        work = Path(folder); socket = work / 'socket'; socket.mkdir(); cluster = work / 'db'
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'), '-o', f"-k {socket} -c listen_addresses=''", '-w', 'start'], check=True, capture_output=True)
        cmd = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1']

        def sql(value):
            result = subprocess.run(cmd, input=value, text=True, capture_output=True)
            if result.returncode: raise RuntimeError(result.stderr)
            for line in result.stderr.splitlines():
                if 'PASS ' in line: print(line.split('NOTICE:  ', 1)[-1])
            return result.stdout.strip()

        def check(expression, label): sql("SELECT fixture_assert(" + expression + ",'" + label.replace("'", "''") + "');")

        try:
            sql(SETUP)
            check("(SELECT first_name = 'LOVEDEEP' FROM public.customers WHERE id = 1)",
                  'baseline defect: a name typed in capitals is stored in capitals')

            sql('BEGIN;\n' + MIGRATION.read_text() + '\nROLLBACK;')
            check("(SELECT count(*) = 0 FROM pg_trigger WHERE tgname = 'customers_tidy_name')", 'a rolled-back run leaves no trigger')

            sql(MIGRATION.read_text())
            check("(SELECT first_name = 'LOVEDEEP' FROM public.customers WHERE id = 1)",
                  'the migration itself changes no existing row')
            check("(SELECT proconfig = array['search_path=\"\"'] AND NOT prosecdef FROM pg_proc WHERE proname = 'customers_tidy_name')",
                  'the function pins search_path and is not SECURITY DEFINER')
            check("NOT has_function_privilege('anon', 'public.customers_tidy_name()', 'EXECUTE') "
                  "AND NOT has_function_privilege('authenticated', 'public.customers_tidy_name()', 'EXECUTE')",
                  'anon and authenticated hold no EXECUTE on the function')

            for first, last, want_first, want_last in CASES:
                got = sql(f"INSERT INTO public.customers (first_name, last_name) VALUES ('{first}', '{last}') RETURNING first_name || '|' || last_name;")
                want = (want_first + '|' + want_last).replace("''", "'")
                if got != want:
                    raise RuntimeError(f'FAIL insert {first!r} {last!r}: stored {got!r}, wanted {want!r}')
                print(f'PASS insert {first!r} {last!r} is stored as {want!r}')

            got = sql("UPDATE public.customers SET first_name = 'KATHRYN', last_name = 'hersee ' WHERE id = 8 RETURNING first_name || '|' || last_name;")
            if got != 'Kathryn|Hersee': raise RuntimeError(f'FAIL edit stored {got!r}')
            print('PASS an edit is tidied as well as an insert')

            sql('DELETE FROM public.name_trigger_fired;')
            got = sql("UPDATE public.customers SET first_name = first_name, last_name = last_name WHERE id <= 7 RETURNING id || ':' || first_name || '|' || last_name;")
            want = '1:Lovedeep|Vaid\n2:Paul|Battle\n3:Kalaiy|CK\n4:Nicola|Thomson\n5:Lorraine|\n6:Brooke|\n7:Kerry|McManus'
            if got != want: raise RuntimeError(f'FAIL tidy-up of existing rows gave {got!r}')
            print('PASS setting a name to itself tidies the existing rows')
            check("(SELECT string_agg(customer_id::text, ',' ORDER BY customer_id) = '1,2,3,4,5,6' FROM public.name_trigger_fired)",
                  'booking copies are refreshed for the rows that changed and not for the one that did not')

            got = sql("UPDATE public.customers SET first_name = first_name, last_name = last_name WHERE id <= 7 RETURNING 1;")
            check('(SELECT count(*) = 6 FROM public.name_trigger_fired)', 'a second run of the tidy-up changes nothing')

            got = sql("INSERT INTO public.customers (first_name, last_name, is_placeholder) VALUES ('Walk ', 'in  for 2', true) RETURNING first_name || '|' || last_name;")
            if got != 'Walk|in for 2': raise RuntimeError(f'FAIL placeholder stored {got!r}')
            print('PASS a walk-in placeholder is trimmed and keeps its label as written')

            got = sql("SET ROLE authenticated; INSERT INTO public.customers (first_name, last_name) VALUES ('AHMED', 'alenezi') RETURNING first_name || '|' || last_name;")
            if got != 'Ahmed|Alenezi': raise RuntimeError(f'FAIL insert as authenticated stored {got!r}')
            print('PASS a role with no EXECUTE on the function can still add a customer, and the name is tidied')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', 'stop'], capture_output=True)


if __name__ == '__main__':
    main()
