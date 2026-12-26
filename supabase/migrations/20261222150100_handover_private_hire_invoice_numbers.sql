-- Hand-over to the rebuilt app (SW-20): raise a private hire invoice under a number taken from
-- the new app. Additive only: two new functions that call the existing ones, and an insert trigger
-- that puts the given number on the row as it is written, so the number this app's own series
-- would have used never reaches the table. The trigger does nothing unless one of the new
-- functions has set a number in the same transaction. The existing functions are unchanged.

BEGIN;

CREATE FUNCTION public.handover_use_given_invoice_number() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE v_number text := current_setting('app.handover_invoice_number', true);
BEGIN
  IF COALESCE(v_number, '') <> '' THEN
    NEW.invoice_number := v_number;
    PERFORM set_config('app.handover_invoice_number', '', true);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.handover_use_given_invoice_number() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER handover_use_given_invoice_number
  BEFORE INSERT ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.handover_use_given_invoice_number();

CREATE FUNCTION public.handover_create_private_booking_invoice(
  p_invoice_number text, p_booking_id uuid, p_invoice_date date, p_due_date date, p_reference text,
  p_deposit_treatment text, p_line_items jsonb, p_totals jsonb, p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE v_result jsonb;
BEGIN
  IF p_invoice_number IS NULL OR btrim(p_invoice_number) = '' THEN RAISE EXCEPTION 'invoice_number_required'; END IF;
  PERFORM set_config('app.handover_invoice_number', p_invoice_number, true);
  v_result := public.create_private_booking_invoice_atomic(
    p_booking_id, p_invoice_date, p_due_date, p_reference, p_deposit_treatment, p_line_items, p_totals, p_actor_id);
  PERFORM set_config('app.handover_invoice_number', '', true);
  RETURN v_result;
END $$;

CREATE FUNCTION public.handover_issue_private_booking_charge_batch(
  p_invoice_number text, p_booking_id uuid, p_batch_id uuid, p_expected_revision integer, p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE v_result jsonb;
BEGIN
  IF p_invoice_number IS NULL OR btrim(p_invoice_number) = '' THEN RAISE EXCEPTION 'invoice_number_required'; END IF;
  PERFORM set_config('app.handover_invoice_number', p_invoice_number, true);
  v_result := public.issue_private_booking_charge_batch(p_booking_id, p_batch_id, p_expected_revision, p_actor_id);
  PERFORM set_config('app.handover_invoice_number', '', true);
  RETURN v_result;
END $$;

REVOKE ALL ON FUNCTION public.handover_create_private_booking_invoice(text, uuid, date, date, text, text, jsonb, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handover_create_private_booking_invoice(text, uuid, date, date, text, text, jsonb, jsonb, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.handover_issue_private_booking_charge_batch(text, uuid, uuid, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handover_issue_private_booking_charge_batch(text, uuid, uuid, integer, uuid) TO service_role;

COMMIT;
