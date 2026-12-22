-- Hand-over to the rebuilt app (SW-20): raise a private hire invoice under a number taken from
-- the new app. Additive only: two new functions that call the existing ones and set the number in
-- the same transaction. The existing functions are unchanged and still used while the switch is off.

BEGIN;

CREATE FUNCTION public.handover_create_private_booking_invoice(
  p_invoice_number text, p_booking_id uuid, p_invoice_date date, p_due_date date, p_reference text,
  p_deposit_treatment text, p_line_items jsonb, p_totals jsonb, p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE v_result jsonb; v_invoice public.invoices;
BEGIN
  IF p_invoice_number IS NULL OR btrim(p_invoice_number) = '' THEN RAISE EXCEPTION 'invoice_number_required'; END IF;
  v_result := public.create_private_booking_invoice_atomic(
    p_booking_id, p_invoice_date, p_due_date, p_reference, p_deposit_treatment, p_line_items, p_totals, p_actor_id);
  IF (v_result->>'created')::boolean THEN
    UPDATE public.invoices SET invoice_number = p_invoice_number
    WHERE id = (v_result->'invoice'->>'id')::uuid
    RETURNING * INTO v_invoice;
    v_result := jsonb_set(v_result, '{invoice}', to_jsonb(v_invoice));
  END IF;
  RETURN v_result;
END $$;

CREATE FUNCTION public.handover_issue_private_booking_charge_batch(
  p_invoice_number text, p_booking_id uuid, p_batch_id uuid, p_expected_revision integer, p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE v_result jsonb; v_invoice public.invoices;
BEGIN
  IF p_invoice_number IS NULL OR btrim(p_invoice_number) = '' THEN RAISE EXCEPTION 'invoice_number_required'; END IF;
  v_result := public.issue_private_booking_charge_batch(p_booking_id, p_batch_id, p_expected_revision, p_actor_id);
  IF (v_result->>'created')::boolean THEN
    UPDATE public.invoices SET invoice_number = p_invoice_number
    WHERE id = (v_result->'invoice'->>'id')::uuid
    RETURNING * INTO v_invoice;
    v_result := jsonb_set(v_result, '{invoice}', to_jsonb(v_invoice));
  END IF;
  RETURN v_result;
END $$;

REVOKE ALL ON FUNCTION public.handover_create_private_booking_invoice(text, uuid, date, date, text, text, jsonb, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handover_create_private_booking_invoice(text, uuid, date, date, text, text, jsonb, jsonb, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.handover_issue_private_booking_charge_batch(text, uuid, uuid, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handover_issue_private_booking_charge_batch(text, uuid, uuid, integer, uuid) TO service_role;

COMMIT;
