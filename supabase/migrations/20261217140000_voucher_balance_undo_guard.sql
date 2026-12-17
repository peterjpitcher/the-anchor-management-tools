-- Part-used money vouchers, review fix (17 December 2026): once a balance voucher has been made for a
-- money voucher, the original's redemption can no longer be undone, from the till or from FOH. Before
-- this, an undo put the original back at its full value while the balance voucher stayed spendable, so
-- the same money could be spent twice. Both undo functions now answer BALANCE_ISSUED instead; the
-- balance voucher is left as it is. Nothing else in either function changes.
--
-- The till never undoes a voucher on a closed bill, and a balance voucher is only asked for once the bill
-- is closed, so the till path is a backstop; the FOH undo (within 60 seconds, or later with a reason) is
-- the case this closes.
--
-- Replaces the definitions from 20261207100000 (voucher_till_undo_redeem) and 20261102210508
-- (voucher_undo_redeem). Same signatures and grants. Safe to run twice.

begin;

create or replace function public.voucher_till_undo_redeem(p_voucher_number text, p_transaction_ref text, p_user_id uuid, p_employee_id uuid, p_actor_name text, p_idempotency_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_row vouchers%rowtype;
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

  select * into v_row from vouchers where voucher_number = upper(btrim(p_voucher_number)) for update;
  if not found then
    return jsonb_build_object('success', false, 'error_code', 'NOT_FOUND', 'current_status', null);
  end if;

  if v_row.status <> 'redeemed' then
    if v_row.status = 'issued' and exists (
      select 1 from voucher_events
      where voucher_id = v_row.id and action = 'undo_redeem'
        and detail ->> 'idempotency_key' = p_idempotency_key
    ) then
      return jsonb_build_object('success', true, 'voucher', to_jsonb(v_row), 'idempotent_replay', true);
    end if;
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

  -- A money voucher whose balance voucher has been made cannot be put back: both would then be spendable
  -- (17 December 2026). The balance voucher stands; nothing is changed.
  if exists (select 1 from vouchers where balance_of_id = v_row.id) then
    return jsonb_build_object('success', false, 'error_code', 'BALANCE_ISSUED', 'current_status', v_row.status);
  end if;

  update vouchers set
    status = 'issued',
    redeemed_at = null,
    redeemed_by = null,
    redeemed_by_name = null,
    redeemed_by_user_id = null,
    transaction_ref = null,
    booking_ref = null,
    redeemed_value_pence = null
  where id = v_row.id
  returning * into v_row;

  insert into voucher_events (voucher_id, action, actor_user_id, actor_employee_id, actor_name, source, detail)
  values (v_row.id, 'undo_redeem', p_user_id, p_employee_id, p_actor_name, 'foh',
          jsonb_strip_nulls(jsonb_build_object(
            'reason', 'Taken off a till order',
            'channel', 'till',
            'transaction_ref', btrim(p_transaction_ref),
            'require_recent', false,
            'idempotency_key', p_idempotency_key)));

  perform voucher_reminders_recompute(v_row.id);
  return jsonb_build_object('success', true, 'voucher', to_jsonb(v_row));
end;
$function$;

revoke all on function public.voucher_till_undo_redeem(text, text, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.voucher_till_undo_redeem(text, text, uuid, uuid, text, text) to service_role;

create or replace function public.voucher_undo_redeem(p_voucher_number text, p_user_id uuid, p_employee_id uuid, p_actor_name text, p_require_recent boolean, p_reason text, p_source text, p_idempotency_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_row vouchers%rowtype;
begin
  if p_actor_name is null or btrim(p_actor_name) = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'message', 'actor_name is required');
  end if;
  if not coalesce(p_require_recent, true) and (p_reason is null or btrim(p_reason) = '') then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'message', 'a reason is required to undo outside the 60-second window');
  end if;

  select * into v_row from vouchers where voucher_number = upper(btrim(p_voucher_number)) for update;
  if not found then
    return jsonb_build_object('success', false, 'error_code', 'NOT_FOUND', 'current_status', null);
  end if;

  if v_row.status <> 'redeemed' then
    if v_row.status = 'issued' and p_idempotency_key is not null and exists (
      select 1 from voucher_events
      where voucher_id = v_row.id and action = 'undo_redeem'
        and detail ->> 'idempotency_key' = p_idempotency_key
    ) then
      return jsonb_build_object('success', true, 'voucher', to_jsonb(v_row), 'idempotent_replay', true);
    end if;
    return jsonb_build_object('success', false, 'current_status', v_row.status, 'error_code',
      case v_row.status
        when 'generated' then 'NOT_ISSUED'
        when 'issued' then 'NOT_REDEEMED'
        when 'expired' then 'EXPIRED'
        when 'cancelled' then 'CANCELLED'
        when 'replaced' then 'REPLACED'
      end);
  end if;

  if coalesce(p_require_recent, true) and v_row.redeemed_at <= now() - interval '60 seconds' then
    return jsonb_build_object('success', false, 'error_code', 'UNDO_WINDOW_CLOSED', 'current_status', v_row.status,
                              'redeemed_at', v_row.redeemed_at);
  end if;

  -- A money voucher whose balance voucher has been made cannot be put back: both would then be spendable
  -- (17 December 2026). The balance voucher stands; nothing is changed.
  if exists (select 1 from vouchers where balance_of_id = v_row.id) then
    return jsonb_build_object('success', false, 'error_code', 'BALANCE_ISSUED', 'current_status', v_row.status);
  end if;

  update vouchers set
    status = 'issued',
    redeemed_at = null,
    redeemed_by = null,
    redeemed_by_name = null,
    redeemed_by_user_id = null,
    transaction_ref = null,
    booking_ref = null,
    redeemed_value_pence = null
  where id = v_row.id
  returning * into v_row;

  insert into voucher_events (voucher_id, action, actor_user_id, actor_employee_id, actor_name, source, detail)
  values (v_row.id, 'undo_redeem', p_user_id, p_employee_id, p_actor_name, coalesce(p_source, 'foh'),
          jsonb_strip_nulls(jsonb_build_object(
            'reason', nullif(btrim(coalesce(p_reason, '')), ''),
            'require_recent', coalesce(p_require_recent, true),
            'idempotency_key', p_idempotency_key)));

  perform voucher_reminders_recompute(v_row.id);
  return jsonb_build_object('success', true, 'voucher', to_jsonb(v_row));
end;
$function$;

revoke all on function public.voucher_undo_redeem(text, uuid, uuid, text, boolean, text, text, text) from public, anon, authenticated;
grant execute on function public.voucher_undo_redeem(text, uuid, uuid, text, boolean, text, text, text) to service_role;

commit;
