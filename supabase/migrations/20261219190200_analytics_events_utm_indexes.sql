-- Expression indexes for marketing attribution on analytics_events (marketing email review,
-- 19 December 2026).
--
-- src/lib/email/marketing/attribution.ts reads bookings attributed to a campaign with
-- `metadata->>'utm_campaign' = $1` (fetchConversionsByUtmCampaign) and to recipients with
-- `metadata->>'utm_content' IN (...)` (fetchConversionsByRecipientIds). analytics_events has
-- indexes on (customer_id, created_at) and (event_type, created_at) only, so both reads scan
-- the whole table every time a campaign's report is opened.
--
-- Partial indexes: most events carry no UTM values, so only the rows that do are indexed.
-- The planner uses a partial index for an equality or IN on the expression, because both
-- imply the expression IS NOT NULL.
--
-- Additive only: no data, grants or functions change. Plain CREATE INDEX, as the other index
-- migrations here (20261118185130, 20260817120100): CREATE INDEX CONCURRENTLY cannot run
-- inside the migration transaction. Check the table's size before applying. If it has grown
-- large enough that the brief write lock during the build matters, build these by hand with
-- CREATE INDEX CONCURRENTLY outside the migration flow first; IF NOT EXISTS then makes this
-- file a no-op.

create index if not exists idx_analytics_events_utm_campaign
  on public.analytics_events ((metadata->>'utm_campaign'))
  where metadata->>'utm_campaign' is not null;

create index if not exists idx_analytics_events_utm_content
  on public.analytics_events ((metadata->>'utm_content'))
  where metadata->>'utm_content' is not null;
