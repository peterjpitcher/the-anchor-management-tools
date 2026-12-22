-- hold_marketing_claims: hand a set of claimed marketing recipients back in one statement,
-- with the attempt the claim counted given back (marketing email review, 19 December 2026).
--
-- The marketing cron holds claimed rows it did not try to send: the run reached its deadline,
-- or the provider refused our key. Until now it did that one row at a time, three round trips
-- each (read attempt_count, guarded write of attempt_count - 1, release_marketing_claim), and
-- then a voucher read per row, all after the deadline had already passed. A held batch of 50
-- was 200 calls in the fifteen seconds the run keeps for exactly this.
--
-- The release half mirrors release_marketing_claim (latest definition
-- 20260815140100_marketing_customer_rpcs.sql) as a retryable release: the row goes back to
-- 'pending' unless it is already past its attempts, the lease is cleared, the backoff is set,
-- and the guest's or contact's cap reservation is cleared because nothing was sent. Only rows
-- still in 'sending' are touched, so a row another path has already settled is left alone.
--
-- Returns each held row and the status it ended in, so the caller can give back the voucher
-- of a return-visit row that ended 'failed'.
--
-- New function: SECURITY DEFINER with a pinned search_path, service_role only.

BEGIN;

CREATE OR REPLACE FUNCTION public.hold_marketing_claims(
  p_recipient_ids uuid[],
  p_error text,
  p_backoff_seconds integer DEFAULT 300
)
RETURNS TABLE (recipient_id uuid, status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  RETURN QUERY
  WITH held AS (
    UPDATE public.marketing_campaign_recipients r
       SET attempt_count = GREATEST(r.attempt_count - 1, 0),
           status = CASE WHEN GREATEST(r.attempt_count - 1, 0) >= r.max_attempts THEN 'failed' ELSE 'pending' END,
           failure_class = 'retryable',
           error = left(COALESCE(p_error, ''), 2000),
           claimed_at = NULL,
           lease_expires_at = NULL,
           next_attempt_at = now() + make_interval(secs => GREATEST(COALESCE(p_backoff_seconds, 0), 0))
     WHERE r.id = ANY (COALESCE(p_recipient_ids, '{}'::uuid[]))
       AND r.status = 'sending'
    RETURNING r.id, r.status, r.customer_id, r.contact_id
  ),
  -- Nothing was sent, so neither population should be held against the cap.
  customers_released AS (
    UPDATE public.customers c
       SET marketing_reserved_until = NULL
      FROM held h
     WHERE h.customer_id IS NOT NULL AND c.id = h.customer_id
    RETURNING 1
  ),
  contacts_released AS (
    UPDATE public.business_contacts bc
       SET marketing_reserved_until = NULL
      FROM held h
     WHERE h.customer_id IS NULL AND bc.id = h.contact_id
    RETURNING 1
  )
  SELECT h.id::uuid, h.status::text FROM held h;
END;
$$;

REVOKE ALL ON FUNCTION public.hold_marketing_claims(uuid[], text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hold_marketing_claims(uuid[], text, integer) TO service_role;

COMMIT;
