-- The till tells the management app when a voucher on a till bill now takes off a different amount
-- (Peter, 8 December 2026: "yes, build the voucher value update"). The till lowers a voucher's
-- discount when a line it covers is removed, voided or reduced; until now the management app kept the
-- amount it was told at redeem, so the cash-up's "vouchers redeemed" overstated that day.
--
-- Additive only, one transaction: one new function. Nothing is dropped and no existing function is
-- replaced. The voucher's redeemed_at is never changed, so the day it counts on stays the same.
-- Safe to run twice.

begin;

-- Sets redeemed_value_pence on a voucher the till used, checking the transaction reference under the
-- row lock as voucher_till_undo_redeem (20261207100000) does, so a late send can never change a
-- voucher that another order (or the iPad) used since. Each send carries the till's revision (its attempt
-- number, which only rises), so an older send that lands late never overwrites a newer amount. A repeat of the same key, or a send of the amount
-- already held, is answered as done and adds nothing.
-- The change is kept as an 'edited' event with the before and after amounts.
create or replace function public.voucher_till_set_redeemed_value(p_voucher_number text, p_transaction_ref text, p_redeemed_value_pence integer, p_revision integer, p_user_id uuid, p_employee_id uuid, p_actor_name text, p_idempotency_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_row vouchers%rowtype;
  v_before integer;
begin
  if p_actor_name is null or btrim(p_actor_name) = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'message', 'actor_name is required');
  end if;
  if p_transaction_ref is null or btrim(p_transaction_ref) = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'message', 'transaction_ref is required');
  end if;
  if p_idempotency_key is null or btrim(p_idempotency_key) = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'message', 'idempotency_key is required');
  end if;
  -- The same bound as voucher_redeem's p_redeemed_value_pence.
  if p_redeemed_value_pence is null or p_redeemed_value_pence < 0 or p_redeemed_value_pence > 1000000 then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'message', 'redeemed_value_pence must be 0 to 1000000');
  end if;

  if p_revision is null or p_revision < 1 then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'message', 'revision must be 1 or more');
  end if;

  select * into v_row from vouchers where voucher_number = upper(btrim(p_voucher_number)) for update;
  if not found then
    return jsonb_build_object('success', false, 'error_code', 'NOT_FOUND', 'current_status', null);
  end if;

  if exists (
    select 1 from voucher_events
    where voucher_id = v_row.id and action = 'edited'
      and detail ->> 'idempotency_key' = p_idempotency_key
  ) then
    return jsonb_build_object('success', true, 'voucher', to_jsonb(v_row), 'idempotent_replay', true);
  end if;

  if v_row.status <> 'redeemed' then
    return jsonb_build_object('success', false, 'current_status', v_row.status, 'error_code',
      case v_row.status
        when 'generated' then 'NOT_ISSUED'
        when 'issued' then 'NOT_REDEEMED'
        when 'expired' then 'EXPIRED'
        when 'cancelled' then 'CANCELLED'
        when 'replaced' then 'REPLACED'
      end);
  end if;

  if v_row.transaction_ref is distinct from btrim(p_transaction_ref) then
    return jsonb_build_object('success', false, 'error_code', 'TRANSACTION_MISMATCH', 'current_status', 'redeemed');
  end if;

  -- An older send arriving after a newer one for the same till order (its answer was lost, so the till
  -- sent again with a higher revision): answered as done, and changes nothing, so the newer amount stays.
  if exists (
    select 1 from voucher_events
    where voucher_id = v_row.id and action = 'edited'
      and detail ->> 'channel' = 'till'
      and detail ->> 'transaction_ref' = btrim(p_transaction_ref)
      and (detail ->> 'revision')::integer >= p_revision
  ) then
    return jsonb_build_object('success', true, 'voucher', to_jsonb(v_row), 'stale', true);
  end if;

  -- Already that amount (a send repeated after a lost answer): nothing to change and no history entry.
  if v_row.redeemed_value_pence is not distinct from p_redeemed_value_pence then
    return jsonb_build_object('success', true, 'voucher', to_jsonb(v_row), 'unchanged', true);
  end if;

  v_before := v_row.redeemed_value_pence;
  update vouchers set redeemed_value_pence = p_redeemed_value_pence
  where id = v_row.id
  returning * into v_row;

  insert into voucher_events (voucher_id, action, actor_user_id, actor_employee_id, actor_name, source, detail)
  values (v_row.id, 'edited', p_user_id, p_employee_id, p_actor_name, 'foh',
          jsonb_build_object(
            'reason', 'Discount changed on a till order',
            'channel', 'till',
            'transaction_ref', btrim(p_transaction_ref),
            'idempotency_key', p_idempotency_key,
            'revision', p_revision,
            'before', jsonb_build_object('redeemed_value_pence', v_before),
            'after', jsonb_build_object('redeemed_value_pence', p_redeemed_value_pence)));

  return jsonb_build_object('success', true, 'voucher', to_jsonb(v_row));
end;
$function$;

revoke all on function public.voucher_till_set_redeemed_value(text, text, integer, integer, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.voucher_till_set_redeemed_value(text, text, integer, integer, uuid, uuid, text, text) to service_role;

commit;
