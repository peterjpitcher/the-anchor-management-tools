-- A WhatsApp group link for a repeating night, so the website can show "Join the WhatsApp group"
-- on the night's page and on each dated event in the same category. Approved by the owner on
-- 3 December 2026 ("Do it properly").
--
-- Additive only: one new nullable column and a CHECK that the existing rows pass (all are null).
-- Nothing is dropped, renamed or rewritten.
-- Rollback: ALTER TABLE public.event_series DROP CONSTRAINT event_series_whatsapp_group_url_https,
--   DROP COLUMN whatsapp_group_url;

ALTER TABLE public.event_series
  ADD COLUMN whatsapp_group_url text,
  ADD CONSTRAINT event_series_whatsapp_group_url_https
    CHECK (whatsapp_group_url IS NULL OR (whatsapp_group_url ~ '^https://' AND length(whatsapp_group_url) <= 500));

COMMENT ON COLUMN public.event_series.whatsapp_group_url IS
  'Optional link to join the night''s WhatsApp group. The website shows it on the night''s page and on dated events in the same category.';
