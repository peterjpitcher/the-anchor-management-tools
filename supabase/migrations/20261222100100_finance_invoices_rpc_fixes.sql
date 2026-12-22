-- Finance / invoices review fixes (22 December 2026). Apply only after approval of this exact SQL.
--
-- I1  create_credit_note_atomic: the VAT rate is now worked out on the taxable amount
--     (subtotal - invoice discount), not the subtotal, so a credit note on a discounted invoice
--     no longer under-charges VAT. The next credit note number is the highest numeric suffix
--     for the year, not the last one in text order (CN-2026-1000 sorted below CN-2026-999), and
--     a number past 999 is no longer cut to three digits by lpad (1000 became 100, a duplicate).
-- I4  create_invoice_transaction, update_invoice_with_line_items and
--     convert_quote_to_invoice_atomic now write invoice_line_items.display_order (1, 2, 3 ...)
--     in the order the lines were given, so invoices, PDFs and emails keep the order the user
--     typed. Before this every line was 0 and the order was undefined.
-- I8  get_invoice_summary_stats: drafts no longer count as outstanding; overdue is any unpaid
--     sent / part-paid / overdue invoice past its due date (London today), not only rows whose
--     stored status happens to be 'overdue'; "This Month" is money actually received
--     (invoice_payments dated in the current London month), not the full value of invoices
--     marked paid that were dated this month. Same columns and types.
-- I10 New update_quote_with_line_items: the quote and its lines in one transaction, replacing
--     the update / delete / insert / hand-rolled rollback in the updateQuote server action.
--
-- Bodies are taken from the latest definitions:
--   create_credit_note_atomic        20260918160300_private_booking_supplementary_invoices.sql
--   get_invoice_summary_stats        20260918160300_private_booking_supplementary_invoices.sql
--   create_invoice_transaction       20260827115216_revoke_anon_execute_security_definer_rpcs.sql
--   convert_quote_to_invoice_atomic  20260827115216_revoke_anon_execute_security_definer_rpcs.sql
--   update_invoice_with_line_items   20251123120000_squashed.sql (search_path public, extensions;
--                                    grants from 20260710000000)
-- Signatures, SECURITY DEFINER / INVOKER, search_path and grants are unchanged and restated.
-- Re-runnable.

SET lock_timeout = '5s';

BEGIN;

-- ---------------------------------------------------------------------------
-- I1 create_credit_note_atomic
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_credit_note_atomic(p_invoice_id uuid, p_amount_ex_vat numeric, p_reason text, p_created_by uuid)
 RETURNS TABLE(id uuid, credit_note_number text, amount_inc_vat numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_invoice public.invoices%ROWTYPE;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_year integer := extract(year from timezone('Europe/London', now()))::integer;
  v_next_seq integer := 1;
  v_last_seq integer;
  v_taxable numeric;
  v_vat_rate numeric;
  v_amount_inc_vat numeric;
  v_credit_note public.credit_notes%ROWTYPE;
BEGIN
  PERFORM public.assert_rpc_permission('invoices','create');
  IF COALESCE(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role','') <> 'service_role' AND (auth.uid() IS NULL OR NOT public.user_has_permission(auth.uid(), 'invoices', 'create')) THEN
    RAISE EXCEPTION 'permission_denied';
  END IF;

  IF p_created_by IS NULL OR (COALESCE(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role','') <> 'service_role' AND p_created_by <> auth.uid()) THEN
    RAISE EXCEPTION 'permission_denied';
  END IF;

  IF p_invoice_id IS NULL OR v_reason = '' THEN
    RAISE EXCEPTION 'invoice_id_and_reason_required';
  END IF;

  IF p_amount_ex_vat IS NULL OR p_amount_ex_vat <= 0 OR p_amount_ex_vat::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'credit_note_amount_must_be_positive';
  END IF;

  PERFORM public.lock_invoice_settlement(p_invoice_id);
  SELECT *
    INTO v_invoice
    FROM public.invoices
   WHERE invoices.id = p_invoice_id
     AND invoices.deleted_at IS NULL
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice_not_found';
  END IF;

  -- VAT is charged on the amount after the invoice-level discount, so the effective rate is
  -- vat / (subtotal - discount).
  v_taxable := coalesce(v_invoice.subtotal_amount, 0) - coalesce(v_invoice.discount_amount, 0);
  v_vat_rate := CASE
    WHEN v_taxable > 0
      THEN round((coalesce(v_invoice.vat_amount, 0) / v_taxable) * 10000) / 100
    ELSE 20
  END;
  v_amount_inc_vat := round((p_amount_ex_vat * (1 + v_vat_rate / 100)) * 100) / 100;

  IF v_amount_inc_vat > public.invoice_effective_amount(p_invoice_id) THEN RAISE EXCEPTION 'Credit exceeds remaining invoice charges'; END IF;

  PERFORM pg_advisory_xact_lock(hashtext('credit_notes:' || v_year::text));

  -- Highest numeric suffix, so CN-2026-1000 follows CN-2026-999.
  SELECT max(substring(cn.credit_note_number from '^CN-[0-9]{4}-([0-9]+)$')::integer)
    INTO v_last_seq
    FROM public.credit_notes cn
   WHERE cn.credit_note_number ~ ('^CN-' || v_year::text || '-[0-9]+$');

  IF v_last_seq IS NOT NULL THEN
    v_next_seq := v_last_seq + 1;
  END IF;

  INSERT INTO public.credit_notes (
    credit_note_number,
    invoice_id,
    vendor_id,
    amount_ex_vat,
    vat_rate,
    amount_inc_vat,
    reason,
    status,
    created_by
  )
  VALUES (
    -- lpad truncates a longer string, so pad only up to three digits: 1000 stays 1000.
    'CN-' || v_year::text || '-' || lpad(v_next_seq::text, greatest(3, length(v_next_seq::text)), '0'),
    v_invoice.id,
    v_invoice.vendor_id,
    p_amount_ex_vat,
    v_vat_rate,
    v_amount_inc_vat,
    v_reason,
    'issued',
    p_created_by
  )
  RETURNING * INTO v_credit_note;

  RETURN QUERY SELECT
    v_credit_note.id,
    v_credit_note.credit_note_number::text,
    v_credit_note.amount_inc_vat::numeric;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_credit_note_atomic(uuid,numeric,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_credit_note_atomic(uuid,numeric,text,uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- I4 create_invoice_transaction
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_invoice_transaction(p_invoice_data jsonb, p_line_items jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_invoice_id UUID;
  v_invoice_record JSONB;
BEGIN
  PERFORM public.assert_rpc_permission('invoices', 'create');

  -- 1. Insert Invoice
  INSERT INTO invoices (
    invoice_number,
    vendor_id,
    invoice_date,
    due_date,
    reference,
    invoice_discount_percentage,
    subtotal_amount,
    discount_amount,
    vat_amount,
    total_amount,
    notes,
    internal_notes,
    status
  ) VALUES (
    p_invoice_data->>'invoice_number',
    (p_invoice_data->>'vendor_id')::UUID,
    (p_invoice_data->>'invoice_date')::DATE,
    (p_invoice_data->>'due_date')::DATE,
    p_invoice_data->>'reference',
    (p_invoice_data->>'invoice_discount_percentage')::DECIMAL,
    (p_invoice_data->>'subtotal_amount')::DECIMAL,
    (p_invoice_data->>'discount_amount')::DECIMAL,
    (p_invoice_data->>'vat_amount')::DECIMAL,
    (p_invoice_data->>'total_amount')::DECIMAL,
    p_invoice_data->>'notes',
    p_invoice_data->>'internal_notes',
    (p_invoice_data->>'status') -- status is text/varchar, not an enum
  )
  RETURNING id INTO v_invoice_id;

  -- 2. Insert Line Items, numbered in the order given
  IF jsonb_array_length(p_line_items) > 0 THEN
    INSERT INTO invoice_line_items (
      invoice_id,
      catalog_item_id,
      description,
      quantity,
      unit_price,
      discount_percentage,
      vat_rate,
      display_order
    )
    SELECT
      v_invoice_id,
      (item->>'catalog_item_id')::UUID,
      item->>'description',
      (item->>'quantity')::DECIMAL,
      (item->>'unit_price')::DECIMAL,
      (item->>'discount_percentage')::DECIMAL,
      (item->>'vat_rate')::DECIMAL,
      ord::integer
    FROM jsonb_array_elements(p_line_items) WITH ORDINALITY AS s(item, ord);
  END IF;

  -- 3. Return the created invoice
  SELECT to_jsonb(i) INTO v_invoice_record
  FROM invoices i
  WHERE i.id = v_invoice_id;

  RETURN v_invoice_record;

EXCEPTION WHEN OTHERS THEN
  RAISE;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_invoice_transaction(p_invoice_data jsonb, p_line_items jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_invoice_transaction(p_invoice_data jsonb, p_line_items jsonb) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- I4 update_invoice_with_line_items
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_invoice_with_line_items(
  p_invoice_id uuid,
  p_invoice_data jsonb,
  p_line_items jsonb
)
RETURNS invoices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
declare
  existing_invoice invoices%rowtype;
  updated_invoice invoices%rowtype;
begin
  if p_invoice_id is null then
    raise exception 'invoice_id is required';
  end if;

  if p_line_items is null
     or jsonb_typeof(p_line_items) <> 'array'
     or jsonb_array_length(p_line_items) = 0 then
    raise exception 'line_items must be a non-empty array';
  end if;

  select *
  into existing_invoice
  from invoices
  where id = p_invoice_id
  for update;

  if not found then
    raise exception 'Invoice % not found', p_invoice_id;
  end if;

  if existing_invoice.status <> 'draft' then
    raise exception 'Only draft invoices can be edited';
  end if;

  update invoices
  set
    vendor_id = coalesce((p_invoice_data->>'vendor_id')::uuid, existing_invoice.vendor_id),
    invoice_date = coalesce((p_invoice_data->>'invoice_date')::date, existing_invoice.invoice_date),
    due_date = coalesce((p_invoice_data->>'due_date')::date, existing_invoice.due_date),
    reference = nullif(p_invoice_data->>'reference', ''),
    invoice_discount_percentage = coalesce(
      (p_invoice_data->>'invoice_discount_percentage')::numeric,
      existing_invoice.invoice_discount_percentage
    ),
    subtotal_amount = coalesce((p_invoice_data->>'subtotal_amount')::numeric, existing_invoice.subtotal_amount),
    discount_amount = coalesce((p_invoice_data->>'discount_amount')::numeric, existing_invoice.discount_amount),
    vat_amount = coalesce((p_invoice_data->>'vat_amount')::numeric, existing_invoice.vat_amount),
    total_amount = coalesce((p_invoice_data->>'total_amount')::numeric, existing_invoice.total_amount),
    notes = case
      when p_invoice_data ? 'notes' then nullif(p_invoice_data->>'notes', '')
      else existing_invoice.notes
    end,
    internal_notes = case
      when p_invoice_data ? 'internal_notes' then nullif(p_invoice_data->>'internal_notes', '')
      else existing_invoice.internal_notes
    end,
    updated_at = timezone('utc', now())
  where id = p_invoice_id
  returning * into updated_invoice;

  delete from invoice_line_items
  where invoice_id = p_invoice_id;

  insert into invoice_line_items (
    invoice_id,
    catalog_item_id,
    description,
    quantity,
    unit_price,
    discount_percentage,
    vat_rate,
    display_order
  )
  select
    p_invoice_id,
    nullif(item->>'catalog_item_id', '')::uuid,
    coalesce(item->>'description', ''),
    coalesce((item->>'quantity')::numeric, 0),
    coalesce((item->>'unit_price')::numeric, 0),
    coalesce((item->>'discount_percentage')::numeric, 0),
    coalesce((item->>'vat_rate')::numeric, 0),
    ord::integer
  from jsonb_array_elements(p_line_items) with ordinality as s(item, ord);

  return updated_invoice;
end;
$$;
REVOKE EXECUTE ON FUNCTION public.update_invoice_with_line_items(uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_invoice_with_line_items(uuid, jsonb, jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- I4 convert_quote_to_invoice_atomic
-- quote_line_items has no order column, so the lines keep the order the quote page reads them
-- in (created_at, then id).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.convert_quote_to_invoice_atomic(p_quote_id uuid, p_invoice_date date, p_due_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_quote public.quotes;
  v_line_count integer;
  v_sequence integer;
  v_number integer;
  v_remainder integer;
  v_encoded text := '';
  v_invoice_number text;
  v_invoice public.invoices;
BEGIN
  PERFORM public.assert_rpc_permission('invoices', 'create');

  SELECT *
  INTO v_quote
  FROM public.quotes
  WHERE id = p_quote_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quote not found';
  END IF;

  IF v_quote.status <> 'accepted' THEN
    RAISE EXCEPTION 'Only accepted quotes can be converted to invoices';
  END IF;

  IF v_quote.converted_to_invoice_id IS NOT NULL THEN
    RAISE EXCEPTION 'This quote has already been converted to an invoice';
  END IF;

  SELECT count(*)
  INTO v_line_count
  FROM public.quote_line_items
  WHERE quote_id = p_quote_id;

  IF v_line_count = 0 THEN
    RAISE EXCEPTION 'Quote has no line items and cannot be converted';
  END IF;

  SELECT next_sequence
  INTO v_sequence
  FROM public.get_and_increment_invoice_series('INV')
  LIMIT 1;

  v_number := v_sequence + 5000;

  IF v_number = 0 THEN
    v_encoded := '0';
  END IF;

  WHILE v_number > 0 LOOP
    v_remainder := v_number % 36;
    v_encoded := substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', v_remainder + 1, 1) || v_encoded;
    v_number := floor(v_number / 36);
  END LOOP;

  v_invoice_number := 'INV-' || lpad(v_encoded, 5, '0');

  INSERT INTO public.invoices (
    invoice_number,
    vendor_id,
    invoice_date,
    due_date,
    reference,
    invoice_discount_percentage,
    subtotal_amount,
    discount_amount,
    vat_amount,
    total_amount,
    notes,
    internal_notes,
    status
  )
  VALUES (
    v_invoice_number,
    v_quote.vendor_id,
    p_invoice_date,
    p_due_date,
    v_quote.reference,
    v_quote.quote_discount_percentage,
    v_quote.subtotal_amount,
    v_quote.discount_amount,
    v_quote.vat_amount,
    v_quote.total_amount,
    v_quote.notes,
    v_quote.internal_notes,
    'draft'
  )
  RETURNING * INTO v_invoice;

  INSERT INTO public.invoice_line_items (
    invoice_id,
    catalog_item_id,
    description,
    quantity,
    unit_price,
    discount_percentage,
    vat_rate,
    display_order
  )
  SELECT
    v_invoice.id,
    catalog_item_id,
    description,
    quantity,
    unit_price,
    discount_percentage,
    vat_rate,
    (row_number() OVER (ORDER BY created_at, id))::integer
  FROM public.quote_line_items
  WHERE quote_id = p_quote_id;

  UPDATE public.quotes
  SET converted_to_invoice_id = v_invoice.id,
      updated_at = now()
  WHERE id = p_quote_id
    AND status = 'accepted'
    AND converted_to_invoice_id IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quote conversion could not be finalized';
  END IF;

  RETURN jsonb_build_object(
    'invoice', to_jsonb(v_invoice),
    'quote_number', v_quote.quote_number
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.convert_quote_to_invoice_atomic(p_quote_id uuid, p_invoice_date date, p_due_date date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.convert_quote_to_invoice_atomic(p_quote_id uuid, p_invoice_date date, p_due_date date) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- I8 get_invoice_summary_stats (SECURITY INVOKER, as before: RLS decides the rows)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_invoice_summary_stats()
 RETURNS TABLE(total_outstanding numeric, total_overdue numeric, total_draft numeric, total_this_month numeric, count_outstanding integer, count_overdue integer, count_draft integer)
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'Europe/London')::date;
  v_month_start date := date_trunc('month', (now() AT TIME ZONE 'Europe/London'))::date;
BEGIN
  RETURN QUERY
  WITH balances AS (
    SELECT
      i.status,
      i.due_date,
      i.total_amount,
      GREATEST(0, i.total_amount - COALESCE(credits.amount, 0) - COALESCE(i.paid_amount, 0)) AS balance
    FROM public.invoices i
    LEFT JOIN (
      SELECT invoice_id, SUM(amount_inc_vat)::numeric AS amount
      FROM public.credit_notes
      WHERE status = 'issued'
      GROUP BY invoice_id
    ) credits ON credits.invoice_id = i.id
    WHERE i.deleted_at IS NULL
  ),
  flagged AS (
    SELECT
      b.*,
      (b.status IN ('sent', 'partially_paid', 'overdue')) AS is_open,
      (b.status IN ('sent', 'partially_paid', 'overdue') AND b.due_date < v_today) AS is_overdue
    FROM balances b
  )
  SELECT
    COALESCE(SUM(CASE WHEN f.is_open THEN f.balance ELSE 0 END), 0)::numeric AS total_outstanding,
    COALESCE(SUM(CASE WHEN f.is_overdue THEN f.balance ELSE 0 END), 0)::numeric AS total_overdue,
    COALESCE(SUM(CASE WHEN f.status = 'draft' THEN f.total_amount ELSE 0 END), 0)::numeric AS total_draft,
    COALESCE((
      SELECT SUM(p.amount)
      FROM public.invoice_payments p
      JOIN public.invoices pi ON pi.id = p.invoice_id
      WHERE pi.deleted_at IS NULL
        AND p.payment_date >= v_month_start
        AND p.payment_date <= v_today
    ), 0)::numeric AS total_this_month,
    COUNT(CASE WHEN f.is_open AND f.balance > 0 THEN 1 END)::integer AS count_outstanding,
    COUNT(CASE WHEN f.is_overdue AND f.balance > 0 THEN 1 END)::integer AS count_overdue,
    COUNT(CASE WHEN f.status = 'draft' THEN 1 END)::integer AS count_draft
  FROM flagged f;
END;
$function$;

-- ---------------------------------------------------------------------------
-- I10 update_quote_with_line_items (new)
-- The server action has already checked invoices:edit, validated the lines and worked out the
-- totals with calculateInvoiceTotals; this writes the quote and replaces its lines in one
-- transaction, refusing a quote that is no longer editable.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_quote_with_line_items(
  p_quote_id uuid,
  p_quote_data jsonb,
  p_line_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_existing public.quotes%ROWTYPE;
  v_updated public.quotes%ROWTYPE;
BEGIN
  PERFORM public.assert_rpc_permission('invoices', 'edit');

  IF p_quote_id IS NULL THEN
    RAISE EXCEPTION 'quote_id is required';
  END IF;

  IF p_line_items IS NULL
     OR jsonb_typeof(p_line_items) <> 'array'
     OR jsonb_array_length(p_line_items) = 0 THEN
    RAISE EXCEPTION 'line_items must be a non-empty array';
  END IF;

  SELECT * INTO v_existing
  FROM public.quotes
  WHERE id = p_quote_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'quote_not_found';
  END IF;

  IF v_existing.status NOT IN ('draft', 'sent', 'expired') OR v_existing.converted_to_invoice_id IS NOT NULL THEN
    RAISE EXCEPTION 'quote_not_editable';
  END IF;

  UPDATE public.quotes
  SET
    vendor_id = (p_quote_data->>'vendor_id')::uuid,
    quote_date = (p_quote_data->>'quote_date')::date,
    valid_until = (p_quote_data->>'valid_until')::date,
    reference = nullif(p_quote_data->>'reference', ''),
    quote_discount_percentage = coalesce((p_quote_data->>'quote_discount_percentage')::numeric, 0),
    subtotal_amount = (p_quote_data->>'subtotal_amount')::numeric,
    discount_amount = (p_quote_data->>'discount_amount')::numeric,
    vat_amount = (p_quote_data->>'vat_amount')::numeric,
    total_amount = (p_quote_data->>'total_amount')::numeric,
    notes = nullif(p_quote_data->>'notes', ''),
    internal_notes = nullif(p_quote_data->>'internal_notes', ''),
    updated_at = now()
  WHERE id = p_quote_id
  RETURNING * INTO v_updated;

  DELETE FROM public.quote_line_items WHERE quote_id = p_quote_id;

  INSERT INTO public.quote_line_items (
    quote_id,
    catalog_item_id,
    description,
    quantity,
    unit_price,
    discount_percentage,
    vat_rate
  )
  SELECT
    p_quote_id,
    nullif(item->>'catalog_item_id', '')::uuid,
    coalesce(item->>'description', ''),
    coalesce((item->>'quantity')::numeric, 0),
    coalesce((item->>'unit_price')::numeric, 0),
    coalesce((item->>'discount_percentage')::numeric, 0),
    coalesce((item->>'vat_rate')::numeric, 0)
  FROM jsonb_array_elements(p_line_items) AS item;

  RETURN to_jsonb(v_updated);
END;
$function$;
REVOKE ALL ON FUNCTION public.update_quote_with_line_items(uuid, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_quote_with_line_items(uuid, jsonb, jsonb) TO authenticated, service_role;

COMMIT;

RESET lock_timeout;
