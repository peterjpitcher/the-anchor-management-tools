#!/usr/bin/env python3
"""Run the till bill payments migration (A18) in an isolated socket-only PostgreSQL database.

Shows: the two tables are made with RLS on and nothing granted to anon or authenticated (service role
only); a run twice is harmless (additive and idempotent); the constraints that keep a till capture
honest hold (one row per till hold, one charge id, one PaymentIntent id, one refund per request id, the state
list, positive whole pence, GBP only, refunded never above the amount, a refund must belong to a
payment); and nothing here touches `payments` or the online income view (the tables stand alone).
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATION = ROOT / 'supabase/migrations/20261212180000_till_bill_payments.sql'
HOLD = '11111111-1111-4111-8111-111111111111'
HOLD2 = '22222222-2222-4222-8222-222222222222'

SETUP = """
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
"""


def main():
    with tempfile.TemporaryDirectory(prefix='till-bill-pg-') as folder:
        work = Path(folder); socket = work / 'socket'; socket.mkdir(); cluster = work / 'db'
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'), '-o', f"-k {socket} -c listen_addresses=''", '-w', 'start'], check=True, capture_output=True)
        cmd = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1']

        def sql(value):
            result = subprocess.run(cmd, input=value, text=True, capture_output=True)
            if result.returncode: raise RuntimeError(result.stderr)
            return result.stdout.strip()

        def sql_error(value):
            result = subprocess.run(cmd, input=value, text=True, capture_output=True)
            return result.stderr if result.returncode else ''

        def expect(got, want, label):
            if got != want: raise RuntimeError(f'FAIL {label}: got {got!r}, want {want!r}')
            print(f'PASS {label}')

        def refused(statement, needle, label):
            error = sql_error(statement)
            if needle not in error: raise RuntimeError(f'FAIL {label}: {error!r}')
            print(f'PASS {label}')

        def as_role(role, statement):
            return f'BEGIN; SET LOCAL ROLE {role}; {statement}; ROLLBACK;'

        def insert(hold=HOLD, order=None):
            columns = 'till_online_payment_id, amount_pence, label' + (', stripe_payment_intent_id' if order else '')
            values = f"'{hold}', 1250, 'Order 7'" + (f", '{order}'" if order else '')
            return f'INSERT INTO public.till_bill_payments({columns}) VALUES ({values})'

        try:
            sql(SETUP)
            sql(MIGRATION.read_text())
            sql(MIGRATION.read_text())
            print('PASS the migration runs twice without error')

            expect(sql("SELECT string_agg(relname||':'||relrowsecurity::text, ',' ORDER BY relname) FROM pg_class "
                       "WHERE relname IN ('till_bill_payments','till_bill_payment_refunds')"),
                   'till_bill_payment_refunds:true,till_bill_payments:true', 'row level security is on for both tables')
            for table in ('till_bill_payments', 'till_bill_payment_refunds'):
                for role in ('anon', 'authenticated'):
                    expect(sql(f"SELECT has_table_privilege('{role}', 'public.{table}', 'SELECT') OR "
                               f"has_table_privilege('{role}', 'public.{table}', 'INSERT')"), 'f', f'{role} holds nothing on {table}')
                expect(sql(f"SELECT has_table_privilege('service_role', 'public.{table}', 'INSERT')"), 't', f'service_role writes {table}')
            refused(as_role('anon', 'SELECT * FROM public.till_bill_payments'), 'permission denied', 'anon cannot read the table')
            refused(as_role('authenticated', insert()), 'permission denied', 'a signed-in staff login cannot write it')

            sql(insert())
            expect(sql("SELECT state||':'||currency||':'||refunded_pence FROM public.till_bill_payments"), 'created:GBP:0', 'a new row starts created, in GBP, nothing refunded')
            refused(insert(), 'duplicate key', 'one row per till hold')
            sql(insert(HOLD2, 'pi_1'))
            sql("UPDATE public.till_bill_payments SET stripe_charge_id = 'ch_1' WHERE till_online_payment_id = '" + HOLD + "'")
            refused("UPDATE public.till_bill_payments SET stripe_charge_id = 'ch_1' WHERE till_online_payment_id = '" + HOLD2 + "'", 'duplicate key', 'one row per charge id')
            refused("UPDATE public.till_bill_payments SET stripe_payment_intent_id = 'pi_1' WHERE till_online_payment_id = '" + HOLD + "'", 'duplicate key', 'one row per PaymentIntent id')
            sql("UPDATE public.till_bill_payments SET state = 'cancelled' WHERE till_online_payment_id = '" + HOLD2 + "'")
            expect(sql("SELECT state FROM public.till_bill_payments WHERE till_online_payment_id = '" + HOLD2 + "'"), 'cancelled', 'a payment can be cancelled')
            sql("UPDATE public.till_bill_payments SET state = 'created' WHERE till_online_payment_id = '" + HOLD2 + "'")
            refused("UPDATE public.till_bill_payments SET state = 'maybe'", 'check constraint', 'the state list is closed')
            refused("UPDATE public.till_bill_payments SET amount_pence = 0", 'check constraint', 'the amount is positive pence')
            refused("UPDATE public.till_bill_payments SET currency = 'USD'", 'check constraint', 'pounds only')
            refused("UPDATE public.till_bill_payments SET refunded_pence = 1251", 'check constraint', 'refunded can never exceed the amount')
            refused("UPDATE public.till_bill_payments SET fee_pence = -1", 'check constraint', 'a fee is never negative')
            refused("INSERT INTO public.till_bill_payments(till_online_payment_id, amount_pence, label) VALUES ('33333333-3333-4333-8333-333333333333', 100, '   ')",
                    'check constraint', 'a blank label is refused')

            pay = sql("SELECT id FROM public.till_bill_payments WHERE till_online_payment_id = '" + HOLD + "'")
            sql(f"INSERT INTO public.till_bill_payment_refunds(bill_payment_id, request_id, amount_pence) VALUES ('{pay}', 'req-1', 500)")
            refused(f"INSERT INTO public.till_bill_payment_refunds(bill_payment_id, request_id, amount_pence) VALUES ('{pay}', 'req-1', 500)", 'duplicate key', 'one refund per request id')
            sql(f"UPDATE public.till_bill_payment_refunds SET stripe_refund_id = 're_1' WHERE request_id = 'req-1'")
            sql(f"INSERT INTO public.till_bill_payment_refunds(bill_payment_id, request_id, amount_pence) VALUES ('{pay}', 'req-9', 5)")
            refused("UPDATE public.till_bill_payment_refunds SET stripe_refund_id = 're_1' WHERE request_id = 'req-9'", 'duplicate key', 'one row per Stripe refund id')
            sql("DELETE FROM public.till_bill_payment_refunds WHERE request_id = 'req-9'")
            refused(f"INSERT INTO public.till_bill_payment_refunds(bill_payment_id, request_id, amount_pence) VALUES ('{pay}', 'req-2', 0)", 'check constraint', 'a refund is positive pence')
            refused("INSERT INTO public.till_bill_payment_refunds(bill_payment_id, request_id, amount_pence) VALUES (gen_random_uuid(), 'req-3', 5)", 'foreign key', 'a refund must belong to a payment')
            refused(f"DELETE FROM public.till_bill_payments WHERE id = '{pay}'", 'foreign key', 'a payment with refunds cannot be deleted')
            expect(sql("SELECT count(*) FROM pg_class WHERE relname IN ('payments','online_income_movements')"), '0',
                   'the migration creates and needs neither payments nor the online income view')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', 'stop'], capture_output=True)


if __name__ == '__main__':
    main()
