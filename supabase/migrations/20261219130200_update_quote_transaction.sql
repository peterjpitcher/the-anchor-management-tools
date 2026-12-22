-- update_quote_transaction: edit a quote's header and replace its line items in
-- one transaction.
--
-- The quote edit action (src/app/actions/quotes.ts updateQuote) did three
-- separate PostgREST writes (update header, delete lines, insert lines) with a
-- hand-written "rollback" on failure that could itself fail, leaving a quote whose
-- totals no longer matched its lines, or a quote with no lines at all. This is
-- the atomic twin of create_quote_transaction.
--
-- Security matches create_quote_transaction (SECURITY DEFINER, search_path pinned
-- to public, pg_catalog, no anon or PUBLIC EXECUTE) plus the internal RBAC guard
-- the money RPCs gained in 20260827115216: assert_rpc_permission('invoices',
-- 'edit'), the same check the server action makes first. service_role passes.
--
-- Behaviour kept from the old code path:
-- - Only draft, sent or expired quotes with no converted invoice are edited. Any
--   other state returns NULL (the action reports "Quote changed before this update
--   could be applied") and nothing is written.
-- - reference, notes and internal_notes are changed only when the key is present
--   in p_quote_data. supabase-js drops undefined keys, so an emptied field was never
--   cleared by the old update either; that is preserved rather than changed here.
-- - Line item amount columns are generated, so only the base columns are inserted.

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
    vat_rate
  )
  select
    p_quote_id,
    nullif(item->>'catalog_item_id', '')::uuid,
    item->>'description',
    (item->>'quantity')::numeric,
    (item->>'unit_price')::numeric,
    (item->>'discount_percentage')::numeric,
    (item->>'vat_rate')::numeric
  from jsonb_array_elements(p_line_items) as item;

  select to_jsonb(q) into v_quote_record
  from public.quotes q
  where q.id = p_quote_id;

  return v_quote_record;
end;
$function$;

revoke all on function public.update_quote_transaction(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.update_quote_transaction(uuid, jsonb, jsonb) to authenticated, service_role;
