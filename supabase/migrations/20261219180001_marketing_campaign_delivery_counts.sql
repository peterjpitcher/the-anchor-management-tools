-- One aggregate read for campaign recipient and delivery figures (marketing review, December 2026).
--
-- The campaign list (fetchSummaries) and every statistics read (readCampaignDeliveryStats, used
-- by the campaign page, the list's results column and the weekly insights report) paged through
-- every recipient row of every campaign on screen, twice, to count statuses in TypeScript.
-- These two functions let the database count instead. The TypeScript counting rules they
-- replace, kept exactly:
--
--   - recipients and each status counted from marketing_campaign_recipients;
--   - skipped rows grouped by skip_reason, a NULL reason counted as 'unknown';
--   - delivered, opened, bounced and complained counted from TIMESTAMP columns on the
--     email_messages rows that recipients point at (email_message_id), each message once per
--     campaign, never from email_messages.status;
--   - a campaign with no recipients gets no row (the caller fills zeros).
--
-- marketing_campaign_clicked_recipients answers the one question the click figures still need
-- per recipient: which of the utm_content values on human clicks are recipient ids of the
-- campaign. A utm_content that is not shaped like a UUID simply matches nothing.
--
-- Both are SECURITY INVOKER: they read service-role-only tables and are called through the
-- service-role client. EXECUTE is for service_role only.
--
-- Tested by scripts/testing/marketing-review-rpcs-postgres.py.
--
-- Rollback: DROP FUNCTION public.marketing_campaign_delivery_counts(uuid[]);
--           DROP FUNCTION public.marketing_campaign_clicked_recipients(uuid[], text[]);

BEGIN;

CREATE OR REPLACE FUNCTION public.marketing_campaign_delivery_counts(p_campaign_ids uuid[])
RETURNS TABLE (
  campaign_id uuid,
  recipients integer,
  pending integer,
  sending integer,
  sent integer,
  failed integer,
  skipped integer,
  needs_review integer,
  skipped_by_reason jsonb,
  delivered integer,
  opened integer,
  bounced integer,
  complained integer
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  WITH r AS (
    SELECT mcr.campaign_id, mcr.status, mcr.skip_reason, mcr.email_message_id
    FROM public.marketing_campaign_recipients mcr
    WHERE mcr.campaign_id = ANY (p_campaign_ids)
  ),
  status_counts AS (
    SELECT
      r.campaign_id,
      count(*)::integer AS recipients,
      count(*) FILTER (WHERE r.status = 'pending')::integer AS pending,
      count(*) FILTER (WHERE r.status = 'sending')::integer AS sending,
      count(*) FILTER (WHERE r.status = 'sent')::integer AS sent,
      count(*) FILTER (WHERE r.status = 'failed')::integer AS failed,
      count(*) FILTER (WHERE r.status = 'skipped')::integer AS skipped,
      count(*) FILTER (WHERE r.status = 'needs_review')::integer AS needs_review
    FROM r
    GROUP BY r.campaign_id
  ),
  reasons AS (
    SELECT s.campaign_id, jsonb_object_agg(s.reason, s.n) AS skipped_by_reason
    FROM (
      SELECT r.campaign_id, COALESCE(r.skip_reason, 'unknown') AS reason, count(*)::integer AS n
      FROM r
      WHERE r.status = 'skipped'
      GROUP BY r.campaign_id, COALESCE(r.skip_reason, 'unknown')
    ) s
    GROUP BY s.campaign_id
  ),
  messages AS (
    SELECT
      m.campaign_id,
      count(*) FILTER (WHERE em.delivered_at IS NOT NULL)::integer AS delivered,
      count(*) FILTER (WHERE em.opened_at IS NOT NULL)::integer AS opened,
      count(*) FILTER (WHERE em.bounced_at IS NOT NULL)::integer AS bounced,
      count(*) FILTER (WHERE em.complained_at IS NOT NULL)::integer AS complained
    FROM (SELECT DISTINCT r.campaign_id, r.email_message_id FROM r WHERE r.email_message_id IS NOT NULL) m
    JOIN public.email_messages em ON em.id = m.email_message_id
    GROUP BY m.campaign_id
  )
  SELECT
    sc.campaign_id,
    sc.recipients,
    sc.pending,
    sc.sending,
    sc.sent,
    sc.failed,
    sc.skipped,
    sc.needs_review,
    COALESCE(rs.skipped_by_reason, '{}'::jsonb),
    COALESCE(ms.delivered, 0),
    COALESCE(ms.opened, 0),
    COALESCE(ms.bounced, 0),
    COALESCE(ms.complained, 0)
  FROM status_counts sc
  LEFT JOIN reasons rs ON rs.campaign_id = sc.campaign_id
  LEFT JOIN messages ms ON ms.campaign_id = sc.campaign_id;
$$;

COMMENT ON FUNCTION public.marketing_campaign_delivery_counts(uuid[]) IS
  'Recipient status counts, skip reasons and message engagement per campaign, counted as '
  'readCampaignDeliveryStats counted them in TypeScript. Read only.';

CREATE OR REPLACE FUNCTION public.marketing_campaign_clicked_recipients(
  p_campaign_ids uuid[],
  p_recipient_ids text[]
)
RETURNS TABLE (campaign_id uuid, recipient_id text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  SELECT mcr.campaign_id, mcr.id::text
  FROM public.marketing_campaign_recipients mcr
  WHERE mcr.campaign_id = ANY (p_campaign_ids)
    -- Only values shaped like a UUID are cast, so any other utm_content matches nothing
    -- instead of failing the cast; the cast keeps the primary key usable.
    AND mcr.id IN (
      SELECT v::uuid FROM unnest(p_recipient_ids) AS v
      WHERE v ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    );
$$;

COMMENT ON FUNCTION public.marketing_campaign_clicked_recipients(uuid[], text[]) IS
  'Which of the given utm_content values are recipient ids of the given campaigns. Read only.';

REVOKE ALL ON FUNCTION public.marketing_campaign_delivery_counts(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketing_campaign_delivery_counts(uuid[]) TO service_role;
REVOKE ALL ON FUNCTION public.marketing_campaign_clicked_recipients(uuid[], text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketing_campaign_clicked_recipients(uuid[], text[]) TO service_role;

COMMIT;
