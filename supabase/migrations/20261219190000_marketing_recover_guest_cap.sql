-- Recovered guest sends now move the guest's frequency cap (marketing email review, 19 December 2026).
--
-- recover_stale_marketing_claims closes a 'sending' row as sent when an email_messages row
-- proves the email went out, and then applies the contact half of finalise_marketing_send
-- late, so the cap moves even when the original finalise failed. That late half was written
-- before guests (customers) could be marketing recipients (20260815140100) and was never
-- updated: it touched business_contacts only. A guest whose send was recovered this way kept
-- their old customers.marketing_last_email_at, so the next campaign could email them inside
-- the frequency cap the design promises.
--
-- This copies the latest definition (20260814091000_marketing_recovery_hardening.sql) and
-- changes only the late finalise half, which now mirrors finalise_marketing_send
-- (20260909084500): guests and contacts both, a cap-exempt campaign leaves the cap alone, and
-- the reservation is cleared either way. The cap is set to the attempt time rather than
-- kept at any older value (the old COALESCE kept a months-old date, so the cap never moved
-- for anyone emailed before), and never moved backwards past a newer send.
--
-- Everything else (quarantine, the return to 'pending', the expired-reservation sweep) is
-- unchanged. SECURITY DEFINER, search_path and the grants are restated as before.

BEGIN;

CREATE OR REPLACE FUNCTION public.recover_stale_marketing_claims()
RETURNS TABLE (recovered integer, quarantined integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_recovered integer := 0;
  v_quarantined integer := 0;
BEGIN
  -- Proof of a send is an email_messages row for this recipient, NOT the recipient's own
  -- email_message_id: that column is only written by finalise_marketing_send, so relying on
  -- it misses the case where finalise itself is what failed.
  WITH already_sent AS (
    UPDATE public.marketing_campaign_recipients r
       SET status = 'sent',
           sent_at = COALESCE(r.sent_at, now()),
           lease_expires_at = NULL,
           email_message_id = COALESCE(
             r.email_message_id,
             (SELECT em.id FROM public.email_messages em
               WHERE em.marketing_recipient_id = r.id AND em.sent_at IS NOT NULL
               ORDER BY em.created_at LIMIT 1)
           )
     WHERE r.status = 'sending'
       AND r.lease_expires_at < now()
       AND (
         r.email_message_id IS NOT NULL
         OR EXISTS (
           SELECT 1 FROM public.email_messages em
           WHERE em.marketing_recipient_id = r.id AND em.sent_at IS NOT NULL
         )
       )
    RETURNING r.contact_id, r.customer_id, r.campaign_id, COALESCE(r.last_attempt_at, now()) AS sent_at
  ),
  -- The cap half of finalise_marketing_send, applied late, for both populations. Without this
  -- the frequency cap stays unset for somebody who already has the email in their inbox.
  sent_with_exemption AS (
    SELECT a.*, COALESCE(c.ignores_frequency_cap, false) AS exempt
      FROM already_sent a
      LEFT JOIN public.marketing_campaigns c ON c.id = a.campaign_id
  ),
  contact_cap AS (
    UPDATE public.business_contacts bc
       SET last_marketing_email_at = CASE WHEN s.exempt THEN bc.last_marketing_email_at
                                          ELSE GREATEST(COALESCE(bc.last_marketing_email_at, s.sent_at), s.sent_at) END,
           last_marketing_campaign_id = CASE WHEN s.exempt THEN bc.last_marketing_campaign_id
                                             WHEN bc.last_marketing_email_at > s.sent_at THEN bc.last_marketing_campaign_id
                                             ELSE s.campaign_id END,
           marketing_reserved_until = NULL
      FROM sent_with_exemption s
     WHERE s.customer_id IS NULL
       AND bc.id = s.contact_id
    RETURNING 1
  ),
  customer_cap AS (
    UPDATE public.customers cu
       SET marketing_last_email_at = CASE WHEN s.exempt THEN cu.marketing_last_email_at
                                          ELSE GREATEST(COALESCE(cu.marketing_last_email_at, s.sent_at), s.sent_at) END,
           marketing_last_campaign_id = CASE WHEN s.exempt THEN cu.marketing_last_campaign_id
                                             WHEN cu.marketing_last_email_at > s.sent_at THEN cu.marketing_last_campaign_id
                                             ELSE s.campaign_id END,
           marketing_reserved_until = NULL
      FROM sent_with_exemption s
     WHERE s.customer_id IS NOT NULL
       AND cu.id = s.customer_id
    RETURNING 1
  )
  SELECT count(*) INTO v_recovered FROM already_sent;

  -- Already past the provider's idempotency retention, so a retry could genuinely duplicate.
  WITH stale AS (
    UPDATE public.marketing_campaign_recipients r
       SET status = 'needs_review',
           failure_class = 'unknown',
           lease_expires_at = NULL,
           error = 'Lease expired more than 24 hours after the attempt; cannot prove whether the provider accepted it'
     WHERE r.status = 'sending'
       AND r.lease_expires_at < now()
       AND r.last_attempt_at < now() - interval '24 hours'
    RETURNING 1
  )
  SELECT count(*) INTO v_quarantined FROM stale;

  -- Inside the window a retry with the same idempotency key is safe. The row is marked
  -- 'unknown' so the claim step can tell it apart from a never-attempted row and re-check the
  -- window at the moment it actually matters.
  UPDATE public.marketing_campaign_recipients r
     SET status = 'pending',
         failure_class = 'unknown',
         claimed_at = NULL,
         lease_expires_at = NULL,
         next_attempt_at = now()
   WHERE r.status = 'sending'
     AND r.lease_expires_at < now();

  UPDATE public.business_contacts bc
     SET marketing_reserved_until = NULL
   WHERE bc.marketing_reserved_until IS NOT NULL
     AND bc.marketing_reserved_until < now();

  recovered := v_recovered;
  quarantined := v_quarantined;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.recover_stale_marketing_claims() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_stale_marketing_claims() TO service_role;

COMMIT;
