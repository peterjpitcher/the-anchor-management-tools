-- OJ Projects: revise a draft invoice in one transaction.
--
-- Editing or deleting an entry on a draft OJ invoice rebuilds that draft. The
-- app did it as four separate writes (invoice totals, delete line items,
-- insert line items, detach non-billable entries), so a failure part-way could
-- leave a draft whose total disagreed with its lines, or with no lines at all.
-- This does the same four steps atomically, holding a row lock on the invoice,
-- and refuses an invoice that has been paid, voided, written off, deleted or
-- has any payment recorded. Sent invoices still go through
-- replace_oj_invoice_transaction (void and replace).
--
-- Called only through the service-role admin client.

CREATE OR REPLACE FUNCTION public.revise_oj_draft_invoice_transaction(
  p_invoice_id uuid,
  p_invoice_data jsonb,
  p_line_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  target_invoice public.invoices%ROWTYPE;
  updated_invoice public.invoices%ROWTYPE;
  now_ts timestamptz := timezone('utc', now());
BEGIN
  IF p_invoice_id IS NULL THEN
    RAISE EXCEPTION 'invoice id is required';
  END IF;

  IF p_invoice_data IS NULL OR jsonb_typeof(p_invoice_data) <> 'object' THEN
    RAISE EXCEPTION 'invoice data is required';
  END IF;

  IF p_line_items IS NULL OR jsonb_typeof(p_line_items) <> 'array' OR jsonb_array_length(p_line_items) = 0 THEN
    RAISE EXCEPTION 'line_items must be a non-empty array';
  END IF;

  SELECT *
    INTO target_invoice
    FROM public.invoices
   WHERE id = p_invoice_id
     AND deleted_at IS NULL
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;

  IF target_invoice.status IN ('paid', 'partially_paid', 'void', 'written_off') THEN
    RAISE EXCEPTION 'Invoice could not be revised because it is no longer unpaid';
  END IF;

  IF EXISTS (SELECT 1 FROM public.invoice_payments WHERE invoice_id = p_invoice_id) THEN
    RAISE EXCEPTION 'Invoice could not be revised because a payment has been recorded';
  END IF;

  UPDATE public.invoices
     SET subtotal_amount = COALESCE((p_invoice_data->>'subtotal_amount')::numeric, 0),
         discount_amount = COALESCE((p_invoice_data->>'discount_amount')::numeric, 0),
         vat_amount = COALESCE((p_invoice_data->>'vat_amount')::numeric, 0),
         total_amount = COALESCE((p_invoice_data->>'total_amount')::numeric, 0),
         notes = p_invoice_data->>'notes',
         internal_notes = p_invoice_data->>'internal_notes',
         updated_at = now_ts
   WHERE id = p_invoice_id
  RETURNING * INTO updated_invoice;

  DELETE FROM public.invoice_line_items
   WHERE invoice_id = p_invoice_id;

  INSERT INTO public.invoice_line_items (
    invoice_id,
    catalog_item_id,
    description,
    quantity,
    unit_price,
    discount_percentage,
    vat_rate
  )
  SELECT
    p_invoice_id,
    NULLIF(item->>'catalog_item_id', '')::uuid,
    COALESCE(item->>'description', ''),
    COALESCE((item->>'quantity')::numeric, 0),
    COALESCE((item->>'unit_price')::numeric, 0),
    COALESCE((item->>'discount_percentage')::numeric, 0),
    COALESCE((item->>'vat_rate')::numeric, 0)
  FROM jsonb_array_elements(p_line_items) AS item;

  -- An entry switched to non-billable leaves the invoice and goes back in the queue.
  UPDATE public.oj_entries
     SET invoice_id = NULL,
         billing_run_id = NULL,
         status = 'unbilled',
         billed_at = NULL,
         paid_at = NULL,
         updated_at = now_ts
   WHERE invoice_id = p_invoice_id
     AND billable = false;

  RETURN jsonb_build_object(
    'id', updated_invoice.id,
    'invoice_number', updated_invoice.invoice_number,
    'total_amount', updated_invoice.total_amount
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.revise_oj_draft_invoice_transaction(uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revise_oj_draft_invoice_transaction(uuid, jsonb, jsonb) TO service_role;
