-- Indexes for marketing lookups found in the December 2026 marketing review.
--
-- 1. messages: EventMarketingService.getSentMessages reads outbound messages tagged with an
--    event (metadata->>'event_id', newest first). It used a JSONB containment filter that no
--    index served; the code now filters on the extracted text, which this index serves. Only
--    bulk SMS sent for an event carry the key, so the partial index stays small.
-- 2. sms_promo_context: the same panel reads an event's promo sends newest first. The table
--    had indexes by phone and by customer only.
-- 3. marketing_campaign_recipients: a contact's engagement (fetchRecipientsForContacts) and
--    the ON DELETE CASCADE from business_contacts look recipients up by contact_id. The only
--    index leading with it was none: the unique key leads with campaign_id.
--
-- Plain CREATE INDEX (not CONCURRENTLY): migrations run in a transaction. Each table is
-- small enough here for the brief lock to go unnoticed; check row counts before applying.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_messages_metadata_event_id
  ON public.messages ((metadata ->> 'event_id'), sent_at DESC)
  WHERE (metadata ->> 'event_id') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sms_promo_context_event_created
  ON public.sms_promo_context (event_id, created_at DESC);

CREATE INDEX IF NOT EXISTS mcr_contact_idx
  ON public.marketing_campaign_recipients (contact_id)
  WHERE contact_id IS NOT NULL;

COMMIT;
