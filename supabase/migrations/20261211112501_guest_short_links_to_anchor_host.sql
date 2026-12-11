-- Guest short links: point the stored destination at The Anchor's own address.
--
-- Every guest link (/g/<token>/manage-booking, table-manage, table-payment, event-payment,
-- confirm-booking and the rest) is now built on https://l.the-anchor.pub instead of
-- https://management.orangejelly.co.uk (owner decision, 11 December 2026; code change
-- "fix/guest-links-anchor-host"). Short links already sent to guests still store the old
-- destination, so this moves them across: the short code a guest holds is unchanged, only where
-- it redirects to changes.
--
-- Safe to run before or after the code and the NEXT_PUBLIC_GUEST_APP_URL switch, and safe to run
-- twice: the guest pages are served on both hosts, so a link on either host works.
--
-- Checked before writing this (read from supabase/migrations):
--   * short_links has no unique constraint or index on destination_url, so the rewrite cannot
--     violate one. The only unique index besides short_code and id is the partial
--     short_links_event_channel_canonical_key on (metadata event_id, channel) for promotion links,
--     which this does not touch (it only rewrites /g/ destinations).
--   * The only trigger on destination_url is trg_set_short_link_name, which keeps a name that is
--     already set (every guest link has one) and only derives one from the path, which does not
--     change. trg_prevent_short_link_alias_code_reuse fires on short_code, which is not touched.
--   * updated_at is deliberately left alone: nothing maintains it by trigger, and leaving it keeps
--     the rollback an exact reversal.
--   * The dedupe lookup (findShortLinkByDestinationUrl) takes the oldest row for a destination, so
--     two rows with one destination are tolerated, but a row is skipped here when the target
--     destination already exists, so no new twin is created. A skipped row keeps working on the
--     management host.
--
-- Rollback: tasks/guest-anchor-host/rollback.sql.

DO $$
DECLARE
  v_before_management integer;
  v_before_guest integer;
  v_updated integer;
  v_skipped integer;
BEGIN
  SELECT count(*) INTO v_before_management
  FROM public.short_links
  WHERE destination_url LIKE 'https://management.orangejelly.co.uk/g/%';

  SELECT count(*) INTO v_before_guest
  FROM public.short_links
  WHERE destination_url LIKE 'https://l.the-anchor.pub/g/%';

  RAISE NOTICE 'guest short links before: % on management.orangejelly.co.uk, % on l.the-anchor.pub',
    v_before_management, v_before_guest;

  UPDATE public.short_links AS s
  SET destination_url = 'https://l.the-anchor.pub'
    || substr(s.destination_url, length('https://management.orangejelly.co.uk') + 1)
  WHERE s.destination_url LIKE 'https://management.orangejelly.co.uk/g/%'
    AND NOT EXISTS (
      SELECT 1
      FROM public.short_links AS other
      WHERE other.id <> s.id
        AND other.parent_link_id IS NOT DISTINCT FROM s.parent_link_id
        AND other.destination_url = 'https://l.the-anchor.pub'
          || substr(s.destination_url, length('https://management.orangejelly.co.uk') + 1)
    );

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  SELECT count(*) INTO v_skipped
  FROM public.short_links
  WHERE destination_url LIKE 'https://management.orangejelly.co.uk/g/%';

  RAISE NOTICE 'guest short links after: % moved to l.the-anchor.pub, % left on management.orangejelly.co.uk (target already existed)',
    v_updated, v_skipped;
END $$;
