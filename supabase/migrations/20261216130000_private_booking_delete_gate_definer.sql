-- Deleting a private booking failed for every staff member with
-- "permission denied for table email_messages" (owner report, 16 December 2026).
--
-- The BEFORE DELETE trigger private_bookings_delete_gate calls
-- prevent_hard_delete_when_sms_sent(), which checks email_messages, payments,
-- documents and the SMS queue before allowing a hard delete. It ran as the
-- signed-in user (SECURITY INVOKER), and email_messages is readable only by the
-- service role, so the check itself errored. Running as the invoker also meant
-- RLS could hide rows from the check and let a delete through that should have
-- been refused.
--
-- The function only reads and raises, so it now runs as its owner. ALTER keeps the
-- body and its pinned search_path (public, pg_catalog). A trigger function needs no
-- EXECUTE grant to fire, so nobody needs to call it directly: revoke from PUBLIC
-- first (a revoke from named roles leaves a PUBLIC grant in place), then the roles.

ALTER FUNCTION public.prevent_hard_delete_when_sms_sent() SECURITY DEFINER;
ALTER FUNCTION public.prevent_hard_delete_when_sms_sent() SET search_path = public, pg_catalog;

REVOKE EXECUTE ON FUNCTION public.prevent_hard_delete_when_sms_sent() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.prevent_hard_delete_when_sms_sent() FROM anon, authenticated;
