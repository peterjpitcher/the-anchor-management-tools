-- Quote lines keep their order (finance review follow-up, Peter 26 Dec 2026).
--
-- quote_line_items had no order column. create_quote_transaction and update_quote_transaction
-- insert every line in one statement, so the lines share a created_at and the quote page, PDF
-- and converted invoice fell back to id order, which is random. This adds
-- quote_line_items.display_order (1, 2, 3 ... in the order the lines were entered), writes it on
-- create and update, and converts a quote to an invoice in that order.
--
-- Existing quotes are numbered by created_at, then id: lines added one at a time keep their
-- order, lines saved together keep the order they show in today.
--
-- The three functions are restated in full with their security settings unchanged apart from
-- create_quote_transaction's search_path, which 20260527062350 already pinned to the same value.

ALTER TABLE public.quote_line_items
  ADD COLUMN IF NOT EXISTS display_order integer NOT NULL DEFAULT 0;

UPDATE public.quote_line_items q
SET display_order = n.ord
FROM (
  SELECT id, (row_number() OVER (PARTITION BY quote_id ORDER BY created_at, id))::integer AS ord
  FROM public.quote_line_items
) n
WHERE n.id = q.id
  AND q.display_order IS DISTINCT FROM n.ord;

-- ---------------------------------------------------------------------------
-- create_quote_transaction
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_quote_transaction(
  p_quote_data JSONB,
  p_line_items JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_quote_id UUID;
  v_quote_record JSONB;
BEGIN
  -- 1. Insert Quote
  INSERT INTO quotes (
    quote_number,
    vendor_id,
    quote_date,
    valid_until,
    reference,
    quote_discount_percentage,
    subtotal_amount,
    discount_amount,
    vat_amount,
    total_amount,
    notes,
    internal_notes,
    status
  ) VALUES (
    p_quote_data->>'quote_number',
    (p_quote_data->>'vendor_id')::UUID,
    (p_quote_data->>'quote_date')::DATE,
    (p_quote_data->>'valid_until')::DATE,
    p_quote_data->>'reference',
    (p_quote_data->>'quote_discount_percentage')::DECIMAL,
    (p_quote_data->>'subtotal_amount')::DECIMAL,
    (p_quote_data->>'discount_amount')::DECIMAL,
    (p_quote_data->>'vat_amount')::DECIMAL,
    (p_quote_data->>'total_amount')::DECIMAL,
    p_quote_data->>'notes',
    p_quote_data->>'internal_notes',
    (p_quote_data->>'status')::quote_status
  )
  RETURNING id INTO v_quote_id;

  -- 2. Insert Line Items
  IF jsonb_array_length(p_line_items) > 0 THEN
    INSERT INTO quote_line_items (
      quote_id,
      catalog_item_id,
      description,
      quantity,
      unit_price,
      discount_percentage,
      vat_rate,
      display_order
    )
    SELECT
      v_quote_id,
      (item->>'catalog_item_id')::UUID,
      item->>'description',
      (item->>'quantity')::DECIMAL,
      (item->>'unit_price')::DECIMAL,
      (item->>'discount_percentage')::DECIMAL,
      (item->>'vat_rate')::DECIMAL,
      ord::integer
    FROM jsonb_array_elements(p_line_items) WITH ORDINALITY AS s(item, ord);
  END IF;

  -- 3. Return the created quote record
  SELECT to_jsonb(q) INTO v_quote_record
  FROM quotes q
  WHERE q.id = v_quote_id;

  RETURN v_quote_record;

EXCEPTION WHEN OTHERS THEN
  RAISE;
END;
$$;
REVOKE ALL ON FUNCTION public.create_quote_transaction(p_quote_data jsonb, p_line_items jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_quote_transaction(p_quote_data jsonb, p_line_items jsonb) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- update_quote_transaction
-- ---------------------------------------------------------------------------
create or replace function public.update_quote_transaction(
  p_quote_id uuid,
  p_quote_data jsonb,
  p_line_items jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_catalog'
as $function$
declare
  v_updated_id uuid;
  v_quote_record jsonb;
begin
  perform public.assert_rpc_permission('invoices', 'edit');

  if p_quote_id is null then
    raise exception 'p_quote_id is required' using errcode = '22023';
  end if;

  if p_line_items is null
     or jsonb_typeof(p_line_items) <> 'array'
     or jsonb_array_length(p_line_items) = 0 then
    raise exception 'At least one line item is required' using errcode = '22023';
  end if;

  update public.quotes q
  set
    vendor_id = (p_quote_data->>'vendor_id')::uuid,
    quote_date = (p_quote_data->>'quote_date')::date,
    valid_until = (p_quote_data->>'valid_until')::date,
    reference = case when p_quote_data ? 'reference' then p_quote_data->>'reference' else q.reference end,
    quote_discount_percentage = coalesce((p_quote_data->>'quote_discount_percentage')::numeric, 0),
    subtotal_amount = (p_quote_data->>'subtotal_amount')::numeric,
    discount_amount = (p_quote_data->>'discount_amount')::numeric,
    vat_amount = (p_quote_data->>'vat_amount')::numeric,
    total_amount = (p_quote_data->>'total_amount')::numeric,
    notes = case when p_quote_data ? 'notes' then p_quote_data->>'notes' else q.notes end,
    internal_notes = case when p_quote_data ? 'internal_notes' then p_quote_data->>'internal_notes' else q.internal_notes end,
    updated_at = now()
  where q.id = p_quote_id
    and q.status in ('draft', 'sent', 'expired')
    and q.converted_to_invoice_id is null
  returning q.id into v_updated_id;

  if v_updated_id is null then
    return null;
  end if;

  delete from public.quote_line_items where quote_id = p_quote_id;

  insert into public.quote_line_items (
    quote_id,
    catalog_item_id,
    description,
    quantity,
    unit_price,
    discount_percentage,
    vat_rate,
    display_order
  )
  select
    p_quote_id,
    nullif(item->>'catalog_item_id', '')::uuid,
    item->>'description',
    (item->>'quantity')::numeric,
    (item->>'unit_price')::numeric,
    (item->>'discount_percentage')::numeric,
    (item->>'vat_rate')::numeric,
    ord::integer
  from jsonb_array_elements(p_line_items) with ordinality as s(item, ord);

  select to_jsonb(q) into v_quote_record
  from public.quotes q
  where q.id = p_quote_id;

  return v_quote_record;
end;
$function$;

revoke all on function public.update_quote_transaction(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.update_quote_transaction(uuid, jsonb, jsonb) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- convert_quote_to_invoice_atomic: invoice lines follow the quote's display_order.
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
    (row_number() OVER (ORDER BY display_order, created_at, id))::integer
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

--
