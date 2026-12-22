-- Counts the marketing screens asked for by reading whole tables (marketing review, December 2026).
--
-- 1. preview_business_marketing_audience(include, exclude): the audience count a person
--    approves before a business campaign is scheduled. previewAudience read every matching
--    contact (offset-paged on created_at alone, which imported rows share, so pages could
--    repeat or skip contacts) and the whole email_suppressions table, then counted in
--    TypeScript. The predicates below are a deliberate copy of the business branch of
--    promote_due_marketing_campaigns() (latest body: 20261102210508_return_visit_lifecycle.sql):
--      eligibility_status = 'eligible', marketing_status = 'subscribed',
--      tags && include (an empty include means everyone), NOT (tags && exclude) (an empty
--      exclude excludes nobody), not on marketing_do_not_contact (email_normalised = email,
--      removed_at IS NULL), not in email_suppressions (lower(email) = email).
--    The exclusion buckets use the precedence the TypeScript preview used (not eligible, then
--    unsubscribed, then do not contact, then suppressed), so each contact lands in one bucket.
--    Change both functions together or the preview stops predicting the send.
-- 2. count_table_return_visit_audience(filter): how many guests a return-visit rule selects
--    today. countLifecycleAudience fetched every row of get_table_return_visit_audience to
--    count them, which PostgREST caps at its max rows.
-- 3. business_contact_tag_counts() and business_contact_cluster_counts(): the tag and cluster
--    filters on the contacts page, which scanned every contact on every page load.
--
-- All SECURITY INVOKER (they read service-role-only tables through the service-role client;
-- count_table_return_visit_audience calls the SECURITY DEFINER audience function, which is
-- itself service_role only). EXECUTE is for service_role only.
--
-- Tested by scripts/testing/marketing-review-rpcs-postgres.py.
--
-- Rollback: DROP FUNCTION public.preview_business_marketing_audience(text[], text[]);
--           DROP FUNCTION public.count_table_return_visit_audience(jsonb);
--           DROP FUNCTION public.business_contact_tag_counts();
--           DROP FUNCTION public.business_contact_cluster_counts();

BEGIN;

CREATE OR REPLACE FUNCTION public.preview_business_marketing_audience(
  p_include_tags text[] DEFAULT '{}',
  p_exclude_tags text[] DEFAULT '{}'
)
RETURNS TABLE (
  eligible_count integer,
  not_eligible_count integer,
  unsubscribed_count integer,
  do_not_contact_count integer,
  suppressed_count integer
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  WITH pool AS (
    SELECT bc.email, bc.eligibility_status, bc.marketing_status
    FROM public.business_contacts bc
    WHERE (cardinality(COALESCE(p_include_tags, '{}')) = 0 OR bc.tags && p_include_tags)
      AND (cardinality(COALESCE(p_exclude_tags, '{}')) = 0 OR NOT (bc.tags && p_exclude_tags))
  ),
  classified AS (
    SELECT CASE
      WHEN p.eligibility_status IS DISTINCT FROM 'eligible' THEN 'not_eligible'
      WHEN p.marketing_status IS DISTINCT FROM 'subscribed' THEN 'unsubscribed'
      WHEN EXISTS (
        SELECT 1 FROM public.marketing_do_not_contact d
        WHERE d.email_normalised = p.email AND d.removed_at IS NULL
      ) THEN 'do_not_contact'
      WHEN EXISTS (
        SELECT 1 FROM public.email_suppressions es WHERE lower(es.email) = p.email
      ) THEN 'suppressed'
      ELSE 'eligible'
    END AS bucket
    FROM pool p
  )
  SELECT
    count(*) FILTER (WHERE bucket = 'eligible')::integer,
    count(*) FILTER (WHERE bucket = 'not_eligible')::integer,
    count(*) FILTER (WHERE bucket = 'unsubscribed')::integer,
    count(*) FILTER (WHERE bucket = 'do_not_contact')::integer,
    count(*) FILTER (WHERE bucket = 'suppressed')::integer
  FROM classified;
$$;

COMMENT ON FUNCTION public.preview_business_marketing_audience(text[], text[]) IS
  'Counts for a business campaign, mirroring the business branch of promote_due_marketing_campaigns(). '
  'Change both together or the preview stops predicting the send.';

CREATE OR REPLACE FUNCTION public.count_table_return_visit_audience(p_filter jsonb)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  SELECT count(*)::integer FROM public.get_table_return_visit_audience(p_filter);
$$;

COMMENT ON FUNCTION public.count_table_return_visit_audience(jsonb) IS
  'How many guests get_table_return_visit_audience selects today. Read only.';

CREATE OR REPLACE FUNCTION public.business_contact_tag_counts()
RETURNS TABLE (tag text, contact_count integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  SELECT t.tag, count(*)::integer
  FROM public.business_contacts bc
  CROSS JOIN LATERAL unnest(bc.tags) AS t(tag)
  GROUP BY t.tag;
$$;

COMMENT ON FUNCTION public.business_contact_tag_counts() IS
  'Each tag on business_contacts with how many contacts carry it. Read only.';

CREATE OR REPLACE FUNCTION public.business_contact_cluster_counts()
RETURNS TABLE (cluster text, contact_count integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  SELECT btrim(bc.cluster), count(*)::integer
  FROM public.business_contacts bc
  WHERE bc.cluster IS NOT NULL AND btrim(bc.cluster) <> ''
  GROUP BY btrim(bc.cluster);
$$;

COMMENT ON FUNCTION public.business_contact_cluster_counts() IS
  'Each cluster on business_contacts (trimmed) with how many contacts are in it. Read only.';

REVOKE ALL ON FUNCTION public.preview_business_marketing_audience(text[], text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.preview_business_marketing_audience(text[], text[]) TO service_role;
REVOKE ALL ON FUNCTION public.count_table_return_visit_audience(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.count_table_return_visit_audience(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.business_contact_tag_counts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.business_contact_tag_counts() TO service_role;
REVOKE ALL ON FUNCTION public.business_contact_cluster_counts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.business_contact_cluster_counts() TO service_role;

COMMIT;
