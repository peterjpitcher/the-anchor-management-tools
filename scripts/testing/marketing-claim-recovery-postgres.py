#!/usr/bin/env python3
"""Test recover_stale_marketing_claims and hold_marketing_claims in a disposable local Postgres.

Hand-written minimal tables holding only the columns the functions read and write, synthetic
people, and a Unix socket with no network listener. The REAL migration files are applied on
top, so the functions under test come from supabase/migrations.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))
MIGRATIONS = [
    ROOT / 'supabase/migrations/20261219190000_marketing_recover_guest_cap.sql',
    ROOT / 'supabase/migrations/20261219190100_marketing_hold_claims.sql',
]

SCHEMA = """
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE public.marketing_campaigns (id uuid PRIMARY KEY, ignores_frequency_cap boolean NOT NULL DEFAULT false);
CREATE TABLE public.customers (
  id uuid PRIMARY KEY, marketing_last_email_at timestamptz, marketing_last_campaign_id uuid,
  marketing_reserved_until timestamptz);
CREATE TABLE public.business_contacts (
  id uuid PRIMARY KEY, last_marketing_email_at timestamptz, last_marketing_campaign_id uuid,
  marketing_reserved_until timestamptz);
CREATE TABLE public.marketing_campaign_recipients (
  id uuid PRIMARY KEY, campaign_id uuid NOT NULL, contact_id uuid, customer_id uuid,
  status text NOT NULL, sent_at timestamptz, lease_expires_at timestamptz, claimed_at timestamptz,
  email_message_id uuid, failure_class text, error text, next_attempt_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0, max_attempts integer NOT NULL DEFAULT 3,
  last_attempt_at timestamptz);
CREATE TABLE public.email_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), marketing_recipient_id uuid, sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now());
"""

CAMPAIGN = "'c0000000-0000-0000-0000-000000000001'"
EXEMPT = "'c0000000-0000-0000-0000-000000000002'"


def uid(prefix, n):
    return f"'{prefix}0000000-0000-0000-0000-00000000000{n}'"


SEED = f"""
INSERT INTO marketing_campaigns VALUES ({CAMPAIGN}, false), ({EXEMPT}, true);
-- Guests 1 to 3 and contact 4 each had a send whose finalise failed but whose email_messages row exists.
INSERT INTO customers VALUES
  ({uid('a', 1)}, now() - interval '60 days', NULL, now() + interval '5 minutes'),
  ({uid('a', 2)}, NULL, NULL, now() + interval '5 minutes'),
  ({uid('a', 3)}, now() - interval '60 days', NULL, now() + interval '5 minutes'),
  ({uid('a', 5)}, NULL, NULL, now() + interval '5 minutes'),
  ({uid('a', 6)}, NULL, NULL, now() + interval '5 minutes');
INSERT INTO business_contacts VALUES ({uid('b', 4)}, now() - interval '60 days', NULL, now() + interval '5 minutes'),
  ({uid('b', 7)}, NULL, NULL, now() + interval '5 minutes');
INSERT INTO marketing_campaign_recipients (id, campaign_id, contact_id, customer_id, status, lease_expires_at, attempt_count, last_attempt_at) VALUES
  ({uid('d', 1)}, {CAMPAIGN}, NULL, {uid('a', 1)}, 'sending', now() - interval '1 minute', 1, now() - interval '11 minutes'),
  ({uid('d', 2)}, {CAMPAIGN}, NULL, {uid('a', 2)}, 'sending', now() - interval '1 minute', 1, now() - interval '11 minutes'),
  ({uid('d', 3)}, {EXEMPT},   NULL, {uid('a', 3)}, 'sending', now() - interval '1 minute', 1, now() - interval '11 minutes'),
  ({uid('d', 4)}, {CAMPAIGN}, {uid('b', 4)}, NULL, 'sending', now() - interval '1 minute', 1, now() - interval '11 minutes');
INSERT INTO email_messages (marketing_recipient_id, sent_at) VALUES
  ({uid('d', 1)}, now() - interval '11 minutes'), ({uid('d', 2)}, now() - interval '11 minutes'),
  ({uid('d', 3)}, now() - interval '11 minutes'), ({uid('d', 4)}, now() - interval '11 minutes');
-- Rows the cron holds: guest 5 on attempt 1, guest 6 already past its attempts, contact 7, and a settled row.
INSERT INTO marketing_campaign_recipients (id, campaign_id, contact_id, customer_id, status, lease_expires_at, claimed_at, attempt_count, last_attempt_at) VALUES
  ({uid('e', 5)}, {CAMPAIGN}, NULL, {uid('a', 5)}, 'sending', now() + interval '9 minutes', now(), 1, now()),
  ({uid('e', 6)}, {CAMPAIGN}, NULL, {uid('a', 6)}, 'sending', now() + interval '9 minutes', now(), 5, now()),
  ({uid('e', 7)}, {CAMPAIGN}, {uid('b', 7)}, NULL, 'sending', now() + interval '9 minutes', now(), 2, now()),
  ({uid('e', 8)}, {CAMPAIGN}, NULL, {uid('a', 5)}, 'sent', NULL, NULL, 1, now());
"""


def main():
    with tempfile.TemporaryDirectory(prefix='mkt-recovery-') as folder:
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

        def check(expression, label):
            got = sql(f'SELECT {expression}')
            assert got == 't', f'{label}: got {got!r}'
            print(f'PASS {label}')

        try:
            sql(SCHEMA)
            sql(SEED)
            for migration in MIGRATIONS:
                sql(migration.read_text())

            got = sql('SELECT recovered || \'/\' || quarantined FROM recover_stale_marketing_claims()')
            assert got == '4/0', got
            print('PASS recovery closes the four proven sends as sent')

            check(f"(SELECT marketing_last_email_at > now() - interval '12 minutes' AND marketing_last_campaign_id = {CAMPAIGN} AND marketing_reserved_until IS NULL FROM customers WHERE id = {uid('a', 1)})",
                  'a recovered guest send moves the guest cap forward past an older send')
            check(f"(SELECT marketing_last_email_at IS NOT NULL AND marketing_reserved_until IS NULL FROM customers WHERE id = {uid('a', 2)})",
                  'a recovered guest send sets the cap for a guest never emailed before')
            check(f"(SELECT marketing_last_email_at < now() - interval '59 days' AND marketing_last_campaign_id IS NULL AND marketing_reserved_until IS NULL FROM customers WHERE id = {uid('a', 3)})",
                  'a cap-exempt campaign leaves the guest cap alone but clears the reservation')
            check(f"(SELECT last_marketing_email_at > now() - interval '12 minutes' AND last_marketing_campaign_id = {CAMPAIGN} AND marketing_reserved_until IS NULL FROM business_contacts WHERE id = {uid('b', 4)})",
                  'a recovered business send still moves the contact cap')

            held = sql(f"SELECT string_agg(right(recipient_id::text, 1) || '=' || status, ' ' ORDER BY recipient_id) FROM hold_marketing_claims(ARRAY[{uid('e', 5)}, {uid('e', 6)}, {uid('e', 7)}, {uid('e', 8)}]::uuid[], 'Run deadline reached', 0)")
            assert held == '5=pending 6=failed 7=pending', held
            print('PASS hold returns each held row with its new status, and skips a row no longer sending')

            check(f"(SELECT attempt_count = 0 AND status = 'pending' AND lease_expires_at IS NULL AND claimed_at IS NULL AND failure_class = 'retryable' AND error = 'Run deadline reached' AND next_attempt_at <= now() FROM marketing_campaign_recipients WHERE id = {uid('e', 5)})",
                  'a held row gets its attempt back and is released for the next run')
            check(f"(SELECT attempt_count = 1 FROM marketing_campaign_recipients WHERE id = {uid('e', 7)})",
                  'the attempt given back is exactly the one the claim counted')
            check(f"(SELECT status = 'sent' AND attempt_count = 1 FROM marketing_campaign_recipients WHERE id = {uid('e', 8)})",
                  'a settled row is left alone')
            check(f"(SELECT marketing_reserved_until IS NULL FROM customers WHERE id = {uid('a', 5)}) AND (SELECT marketing_reserved_until IS NULL FROM business_contacts WHERE id = {uid('b', 7)})",
                  'held guests and contacts lose their cap reservation')

            sql(f"UPDATE marketing_campaign_recipients SET status = 'sending' WHERE id = {uid('e', 7)}")
            sql(f"SELECT count(*) FROM hold_marketing_claims(ARRAY[{uid('e', 7)}]::uuid[], 'Key refused', 300)")
            check(f"(SELECT next_attempt_at > now() + interval '299 seconds' FROM marketing_campaign_recipients WHERE id = {uid('e', 7)})",
                  'the backoff is applied')
            check("(SELECT count(*) = 0 FROM hold_marketing_claims('{}'::uuid[], 'x', 0)) AND (SELECT count(*) = 0 FROM hold_marketing_claims(NULL, 'x', 0))",
                  'an empty or null list holds nothing')

            check("NOT has_function_privilege('anon', 'public.hold_marketing_claims(uuid[], text, integer)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.hold_marketing_claims(uuid[], text, integer)', 'EXECUTE') AND has_function_privilege('service_role', 'public.hold_marketing_claims(uuid[], text, integer)', 'EXECUTE')",
                  'only the service role may hold claims')
            check("(SELECT bool_and(prosecdef AND proconfig IS NOT NULL) FROM pg_proc WHERE proname IN ('hold_marketing_claims', 'recover_stale_marketing_claims'))",
                  'both functions are SECURITY DEFINER with a pinned search_path')

            for migration in MIGRATIONS:
                sql(migration.read_text())
            print('PASS the migrations can be applied twice')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(work / 'db'), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
