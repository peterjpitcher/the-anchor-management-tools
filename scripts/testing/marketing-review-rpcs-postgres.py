#!/usr/bin/env python3
"""Test the marketing review functions and indexes (December 2026) in a disposable local Postgres.

Hand-written minimal tables holding only the columns the functions read, synthetic rows, and a
Unix socket with no network listener. The REAL migration files are applied on top:

- 20261219180000_marketing_lookup_indexes.sql
- 20261219180001_marketing_campaign_delivery_counts.sql
- 20261219180002_marketing_audience_count_rpcs.sql

The business audience preview is checked against the REAL promote_due_marketing_campaigns()
body, read from 20261102210508_return_visit_lifecycle.sql, so the preview and the send are
proved to pick the same people. Triggers, RLS and the send window are not reproduced.
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))
MIGRATIONS = ROOT / 'supabase/migrations'
NEW = [
    MIGRATIONS / '20261219180000_marketing_lookup_indexes.sql',
    MIGRATIONS / '20261219180001_marketing_campaign_delivery_counts.sql',
    MIGRATIONS / '20261219180002_marketing_audience_count_rpcs.sql',
]
PROMOTE_SOURCE = MIGRATIONS / '20261102210508_return_visit_lifecycle.sql'

SCHEMA = """
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE public.messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), metadata jsonb, sent_at timestamptz);
CREATE TABLE public.sms_promo_context (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event_id uuid NOT NULL, created_at timestamptz DEFAULT now());
CREATE TABLE public.business_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, tags text[] NOT NULL DEFAULT '{}',
  cluster text, eligibility_status text NOT NULL DEFAULT 'pending_review',
  marketing_status text NOT NULL DEFAULT 'subscribed');
CREATE TABLE public.customers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, email_status text,
  marketing_email_opt_in boolean, marketing_email_opted_out_at timestamptz);
CREATE TABLE public.bookings (id serial PRIMARY KEY, customer_id uuid);
CREATE TABLE public.table_bookings (id serial PRIMARY KEY, customer_id uuid);
CREATE TABLE public.marketing_do_not_contact (email_normalised text, removed_at timestamptz);
CREATE TABLE public.email_suppressions (email text NOT NULL);
CREATE TABLE public.email_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), delivered_at timestamptz, opened_at timestamptz,
  bounced_at timestamptz, complained_at timestamptz);
CREATE TABLE public.marketing_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text NOT NULL, kind text NOT NULL DEFAULT 'one_off',
  audience_type text NOT NULL DEFAULT 'business', audience jsonb NOT NULL DEFAULT '{}'::jsonb,
  scheduled_for timestamptz, started_at timestamptz, completed_at timestamptz, last_promoted_on date,
  send_days smallint[], promote_at_local time, holdout_percent integer DEFAULT 0, cooldown_days integer,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.marketing_campaign_recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), campaign_id uuid NOT NULL, contact_id uuid, customer_id uuid,
  email text, status text NOT NULL DEFAULT 'pending', skip_reason text, email_message_id uuid,
  lifecycle_anchor_date date, merge_fields jsonb, voucher_id uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, contact_id));
CREATE FUNCTION public.marketing_send_window_open(p_audience_type text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
-- Stands in for the real audience function: one row per number in the filter's "rows" key.
CREATE FUNCTION public.get_table_return_visit_audience(p_filter jsonb, p_london_today date DEFAULT NULL)
RETURNS TABLE (customer_id uuid, first_name text, email text, anchor_date date, anchor_was_sunday boolean,
  anchor_was_no_show boolean, last_party_size integer, visit_count integer)
LANGUAGE sql AS $$
  SELECT gen_random_uuid(), 'x', 'x@example.invalid', current_date, false, false, 2, 1
  FROM generate_series(1, COALESCE((p_filter ->> 'rows')::integer, 0))
$$;
"""

C1 = "'c0000000-0000-0000-0000-000000000001'"
C2 = "'c0000000-0000-0000-0000-000000000002'"
EMPTY = "'c0000000-0000-0000-0000-000000000003'"


def contact(n):
    return f"'b0000000-0000-0000-0000-{n:012d}'"


def message(n):
    return f"'e0000000-0000-0000-0000-{n:012d}'"


def recipient(n):
    return f"'a0000000-0000-0000-0000-{n:012d}'"


SEED = f"""
INSERT INTO email_messages (id, delivered_at, opened_at, bounced_at, complained_at) VALUES
  ({message(1)}, now(), now(), NULL, NULL),
  ({message(2)}, now(), NULL, NULL, now()),
  ({message(3)}, NULL, NULL, now(), NULL),
  ({message(4)}, now(), now(), NULL, NULL);
INSERT INTO marketing_campaigns (id, status) VALUES ({C1}, 'completed'), ({C2}, 'completed'), ({EMPTY}, 'draft');
INSERT INTO marketing_campaign_recipients (id, campaign_id, status, skip_reason, email_message_id) VALUES
  ({recipient(1)}, {C1}, 'sent', NULL, {message(1)}),
  ({recipient(2)}, {C1}, 'sent', NULL, {message(2)}),
  ({recipient(3)}, {C1}, 'sent', NULL, {message(3)}),
  ({recipient(4)}, {C1}, 'skipped', 'frequency_cap', NULL),
  ({recipient(5)}, {C1}, 'skipped', NULL, NULL),
  ({recipient(6)}, {C1}, 'pending', NULL, NULL),
  ({recipient(7)}, {C1}, 'failed', NULL, NULL),
  ({recipient(8)}, {C1}, 'needs_review', NULL, NULL),
  ({recipient(9)}, {C1}, 'sending', NULL, NULL),
  -- Two recipients pointing at one message: the message counts once.
  ({recipient(10)}, {C2}, 'sent', NULL, {message(4)}),
  ({recipient(11)}, {C2}, 'sent', NULL, {message(4)});
"""

AUDIENCE = f"""
INSERT INTO business_contacts (id, email, tags, cluster, eligibility_status, marketing_status) VALUES
  ({contact(1)}, 'ok-freight@example.invalid', '{{freight}}', ' Heathrow ', 'eligible', 'subscribed'),
  ({contact(2)}, 'ok-hotel@example.invalid', '{{hotel}}', 'Heathrow', 'eligible', 'subscribed'),
  ({contact(3)}, 'ok-both@example.invalid', '{{freight,hotel}}', 'Stanwell', 'eligible', 'subscribed'),
  ({contact(4)}, 'pending@example.invalid', '{{freight}}', NULL, 'pending_review', 'subscribed'),
  ({contact(5)}, 'unsub@example.invalid', '{{freight}}', '  ', 'eligible', 'unsubscribed'),
  ({contact(6)}, 'dnc@example.invalid', '{{freight}}', NULL, 'eligible', 'subscribed'),
  ({contact(7)}, 'suppressed@example.invalid', '{{freight}}', NULL, 'eligible', 'subscribed'),
  ({contact(8)}, 'dnc-removed@example.invalid', '{{}}', NULL, 'eligible', 'subscribed'),
  ({contact(9)}, 'excluded@example.invalid', '{{freight,competitor}}', NULL, 'eligible', 'subscribed'),
  -- Imported together: same created_at would have broken offset paging. Here it simply counts.
  ({contact(10)}, 'unsub-and-dnc@example.invalid', '{{hotel}}', NULL, 'eligible', 'bounced');
INSERT INTO marketing_do_not_contact VALUES ('dnc@example.invalid', NULL), ('dnc-removed@example.invalid', now()),
  ('unsub-and-dnc@example.invalid', NULL);
INSERT INTO email_suppressions VALUES ('Suppressed@Example.invalid');
"""


def main():
    with tempfile.TemporaryDirectory(prefix='mkt-review-') as folder:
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

        def preview(include='{}', exclude='{}'):
            return sql(f"SELECT eligible_count || ' ' || not_eligible_count || ' ' || unsubscribed_count || ' ' || do_not_contact_count || ' ' || suppressed_count FROM preview_business_marketing_audience('{include}', '{exclude}')")

        def promoted(include, exclude):
            audience = '{"include_tags": %s, "exclude_tags": %s}' % (
                '[' + ','.join(f'"{t}"' for t in include) + ']',
                '[' + ','.join(f'"{t}"' for t in exclude) + ']')
            campaign = sql(f"INSERT INTO marketing_campaigns (status, kind, audience_type, audience, scheduled_for) VALUES ('scheduled', 'one_off', 'business', '{audience}', now() - interval '1 minute') RETURNING id").split('\n')[0]
            sql('SELECT count(*) FROM promote_due_marketing_campaigns(false)')
            return sql(f"SELECT count(*) FROM marketing_campaign_recipients WHERE campaign_id = '{campaign}'")

        try:
            sql(SCHEMA)
            sql(SEED)
            sql(AUDIENCE)
            for migration in NEW:
                sql(migration.read_text())

            indexes = sql("SELECT string_agg(indexname, ' ' ORDER BY indexname) FROM pg_indexes WHERE indexname IN ('idx_messages_metadata_event_id', 'idx_sms_promo_context_event_created', 'mcr_contact_idx')")
            assert indexes == 'idx_messages_metadata_event_id idx_sms_promo_context_event_created mcr_contact_idx', indexes
            print('PASS the three lookup indexes are created')

            rows = sql(f"SELECT campaign_id || ' ' || recipients || ' ' || pending || ' ' || sending || ' ' || sent || ' ' || failed || ' ' || skipped || ' ' || needs_review || ' ' || skipped_by_reason::text || ' ' || delivered || ' ' || opened || ' ' || bounced || ' ' || complained FROM marketing_campaign_delivery_counts(ARRAY[{C1}, {C2}, {EMPTY}]::uuid[]) ORDER BY campaign_id")
            lines = rows.split('\n')
            assert len(lines) == 2, rows
            assert lines[0] == 'c0000000-0000-0000-0000-000000000001 9 1 1 3 1 2 1 {"unknown": 1, "frequency_cap": 1} 2 1 1 1', lines[0]
            assert lines[1] == 'c0000000-0000-0000-0000-000000000002 2 0 0 2 0 0 0 {} 1 1 0 0', lines[1]
            print('PASS delivery counts: statuses, skip reasons (NULL as unknown), timestamps per distinct message, no row for an empty campaign')

            clicked = sql(f"SELECT string_agg(right(recipient_id, 2), ' ' ORDER BY recipient_id) FROM marketing_campaign_clicked_recipients(ARRAY[{C1}]::uuid[], ARRAY[{recipient(1)}, {recipient(10)}, 'meta_ads_main', 'not-a-uuid', upper({recipient(2)})])")
            assert clicked == '01 02', clicked
            print("PASS clicked recipients: only this campaign's ids, any case, and a non-UUID utm_content matches nothing instead of failing")

            assert preview() == '5 1 2 1 1', preview()
            print('PASS business preview buckets: eligible, not eligible, unsubscribed (incl. bounced), do not contact, suppressed (case-insensitive)')
            assert preview('{freight}') == '3 1 1 1 1', preview('{freight}')
            assert preview('{freight}', '{competitor}') == '2 1 1 1 1', preview('{freight}', '{competitor}')
            assert preview('{}', '{hotel}') == '3 1 1 1 1', preview('{}', '{hotel}')
            print('PASS include tags on any overlap, exclude tags on any match')

            promote = PROMOTE_SOURCE.read_text().split('drop function if exists public.promote_due_marketing_campaigns();', 1)[1]
            sql(promote.split('revoke all on function public.promote_due_marketing_campaigns', 1)[0])
            for include, exclude in [([], []), (['freight'], []), (['freight'], ['competitor']), ([], ['hotel']), (['hotel', 'freight'], ['freight'])]:
                expected = preview('{' + ','.join(include) + '}', '{' + ','.join(exclude) + '}').split(' ')[0]
                got = promoted(include, exclude)
                assert got == expected, (include, exclude, got, expected)
            print("PASS the preview's eligible count equals what the real promote function inserts, for five tag mixes")

            tags = sql("SELECT string_agg(tag || '=' || contact_count, ' ' ORDER BY tag) FROM business_contact_tag_counts()")
            assert tags == 'competitor=1 freight=7 hotel=3', tags
            clusters = sql("SELECT string_agg(cluster || '=' || contact_count, ' ' ORDER BY cluster) FROM business_contact_cluster_counts()")
            assert clusters == 'Heathrow=2 Stanwell=1', clusters
            print('PASS tag and cluster counts (clusters trimmed, blanks left out)')

            assert sql("SELECT count_table_return_visit_audience('{\"rows\": 1500}')") == '1500'
            print('PASS the return-visit count is a number, not rows capped by PostgREST')

            for fn in ['marketing_campaign_delivery_counts(uuid[])', 'marketing_campaign_clicked_recipients(uuid[],text[])',
                       'preview_business_marketing_audience(text[],text[])', 'count_table_return_visit_audience(jsonb)',
                       'business_contact_tag_counts()', 'business_contact_cluster_counts()']:
                grants = sql(f"SELECT has_function_privilege('anon', 'public.{fn}', 'EXECUTE') || ' ' || has_function_privilege('authenticated', 'public.{fn}', 'EXECUTE') || ' ' || has_function_privilege('service_role', 'public.{fn}', 'EXECUTE') || ' ' || (SELECT prosecdef FROM pg_proc WHERE oid = 'public.{fn}'::regprocedure)")
                assert grants == 'false false true false', (fn, grants)
            print('PASS every new function is SECURITY INVOKER and executable by service_role only')

            for migration in NEW:
                sql(migration.read_text())
            print('PASS the migrations can be applied twice')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(work / 'db'), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
