-- Rollback for supabase/migrations/20261211120000_guest_short_links_to_anchor_host.sql
--
-- Points every guest short link back at the management host. The guest pages are served on both
-- hosts, so this is only needed if the l.the-anchor.pub address has to be abandoned.
--
-- It also moves back any guest short link created on l.the-anchor.pub after the code switch, which
-- is what you want: after a rollback nothing should point at the guest host. It is not run by the
-- migration tooling (it lives outside supabase/migrations). Run it by hand, once approved.

UPDATE public.short_links
SET destination_url = 'https://management.orangejelly.co.uk'
  || substr(destination_url, length('https://l.the-anchor.pub') + 1)
WHERE destination_url LIKE 'https://l.the-anchor.pub/g/%';
