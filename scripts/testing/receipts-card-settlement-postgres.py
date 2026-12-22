#!/usr/bin/env python3
"""Run the receipts card-settlement and P&L save migration in an isolated socket-only PostgreSQL database.

receipt_transactions, receipt_vendors, receipt_rules, pl_targets and pl_manual_actuals are fixtures
with the production columns these functions read. Checks:
- an Amex purchase, the bank payment to Amex and the Amex "PAYMENT RECEIVED" line are counted once
  in the monthly summary and category breakdown, and the payment line is not income;
- a bank payment to Amex with no matching Amex line stays in;
- save_pl_values upserts and clears in one call, returns old and new values, and a bad entry
  rolls back the whole save;
- the functions keep their search_path pin, SECURITY DEFINER where it was, and service_role-only grants.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATION = ROOT / 'supabase/migrations/20261222100000_receipts_card_settlement_and_pl_save.sql'

SETUP = r"""
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE TABLE public.receipt_vendors (id uuid PRIMARY KEY, canonical_name text);
CREATE TABLE public.receipt_rules (id uuid PRIMARY KEY, set_vendor_name text);
CREATE TABLE public.receipt_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), transaction_date date, details text, source_type text,
  amount_in numeric(12,2), amount_out numeric(12,2), vendor_id uuid, vendor_rule_id uuid, vendor_name text,
  expense_category text);
CREATE TABLE public.pl_targets (metric_key text NOT NULL, timeframe text NOT NULL CHECK (timeframe IN ('1m','3m','12m')),
  target_value numeric(14,2), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (metric_key, timeframe));
CREATE TABLE public.pl_manual_actuals (metric_key text NOT NULL, timeframe text NOT NULL CHECK (timeframe IN ('1m','3m','12m')),
  value numeric(14,2), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (metric_key, timeframe));
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
INSERT INTO public.receipt_transactions (transaction_date, details, source_type, amount_in, amount_out, expense_category) VALUES
  ('2026-11-02', 'TESCO STORES', 'amex', NULL, 100, 'Food'),
  ('2026-11-05', 'AMERICAN EXP 3742', 'bank', NULL, 100, 'Food'),
  ('2026-11-08', 'PAYMENT RECEIVED - THANK YOU', 'amex', 100, NULL, NULL),
  ('2026-11-10', 'AMEX DIRECT DEBIT', 'bank', NULL, 55, NULL),
  ('2026-11-11', 'CARD SALES', 'bank', 500, NULL, NULL);
CREATE FUNCTION fixture_assert(boolean,text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF $1 IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL %',$2; END IF; RAISE NOTICE 'PASS %',$2; END $$;
"""


def main():
    with tempfile.TemporaryDirectory(prefix='receipts-settle-pg-') as folder:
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
            sql(MIGRATION.read_text())

            check("(SELECT string_agg(details, '|' ORDER BY details) FROM public.receipt_transactions WHERE id IN (SELECT transaction_id FROM public.get_receipt_card_settlement_ids())) = 'AMERICAN EXP 3742|PAYMENT RECEIVED - THANK YOU'",
                  'both sides of the Amex settlement are found, the unmatched bank payment is not')
            check("(SELECT total_outgoing FROM public.get_receipt_monthly_summary(12)) = 155",
                  'summary counts the Amex spend once (100) plus the unmatched bank payment (55)')
            check("(SELECT total_income FROM public.get_receipt_monthly_summary(12)) = 500",
                  'the Amex payment line is not income')
            check("(SELECT total_outgoing FROM public.get_receipt_monthly_category_breakdown(12, 6) WHERE category = 'Food') = 100",
                  'category breakdown counts Food once')
            check("(SELECT sum(total_income) FROM public.get_receipt_monthly_income_breakdown(12, 6)) = 500",
                  'income breakdown leaves out the Amex payment line')

            check("(SELECT count(*) FROM public.save_pl_values('pl_targets', '[{\"metric\":\"a\",\"timeframe\":\"1m\",\"value\":5}]')) = 1",
                  'save_pl_values inserts a target and reports it')
            check("(SELECT old_value = 5 AND new_value IS NULL FROM public.save_pl_values('pl_targets', '[{\"metric\":\"a\",\"timeframe\":\"1m\",\"value\":null}]'))",
                  'a null value reports the old value')
            check("NOT EXISTS (SELECT 1 FROM public.pl_targets)", 'a null value clears the target')
            check("(SELECT count(*) FROM public.save_pl_values('pl_targets', '[{\"metric\":\"b\",\"timeframe\":\"1m\",\"value\":null}]')) = 0",
                  'clearing a value that was never set reports nothing')
            result = subprocess.run(cmd, input="SELECT * FROM public.save_pl_values('pl_targets', '[{\"metric\":\"c\",\"timeframe\":\"1m\",\"value\":1},{\"metric\":\"d\",\"timeframe\":\"9m\",\"value\":2}]');", text=True, capture_output=True)
            if not result.returncode: raise RuntimeError('FAIL a bad timeframe was accepted')
            check("NOT EXISTS (SELECT 1 FROM public.pl_targets WHERE metric_key = 'c')", 'a failed save leaves nothing half-saved')
            check("(SELECT new_value = 1.5 FROM public.save_pl_values('pl_manual_actuals', '[{\"metric\":\"x\",\"timeframe\":\"12m\",\"value\":1.5}]'))",
                  'manual actuals save through the same function')

            check("(SELECT bool_and(proconfig @> ARRAY['search_path=public, pg_catalog']) FROM pg_proc WHERE proname IN ('get_receipt_card_settlement_ids','get_receipt_monthly_summary','get_receipt_monthly_income_breakdown','get_receipt_monthly_category_breakdown','save_pl_values'))",
                  'every function keeps its search_path pin')
            check("(SELECT bool_and(prosecdef) FROM pg_proc WHERE proname IN ('get_receipt_monthly_summary','get_receipt_monthly_income_breakdown'))",
                  'summary and income breakdown stay SECURITY DEFINER')
            check("(SELECT bool_and(NOT has_function_privilege(r, p.oid, 'EXECUTE')) FROM pg_proc p, unnest(array['anon','authenticated']) r WHERE p.proname IN ('get_receipt_card_settlement_ids','get_receipt_monthly_summary','get_receipt_monthly_income_breakdown','get_receipt_monthly_category_breakdown','save_pl_values'))",
                  'browser roles cannot call any of them')
            check("(SELECT bool_and(has_function_privilege('service_role', p.oid, 'EXECUTE')) FROM pg_proc p WHERE p.proname IN ('get_receipt_card_settlement_ids','get_receipt_monthly_summary','get_receipt_monthly_income_breakdown','get_receipt_monthly_category_breakdown','save_pl_values'))",
                  'service_role can call all of them')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'fast', 'stop'], capture_output=True)


if __name__ == '__main__':
    main()
