-- A14: every voucher carries its own random QR code, voucher types carry the till's rules, and the
-- till can put a voucher back by its own transaction reference with no 60 second limit.
--
-- Additive only, one transaction. Nothing is dropped and no existing function is replaced:
-- voucher_redeem, voucher_undo_redeem and voucher_generate_batch are untouched (a new voucher takes
-- its qr_code from the column default).
--
-- Safe to run twice (LA18): each check is dropped if it exists and added again. The backfill does
-- not update any voucher row, so no voucher's updated_at moves (the vouchers_set_updated_at trigger
-- would stamp every row): adding the column with its volatile default gives every existing row its
-- own random code as part of the add.

begin;

-- 1. The voucher's own QR code: 128 random bits as 32 lower-case hex characters. The QR itself
--    holds 'ANV1-' followed by this code, never the voucher number, so a QR cannot be made from a
--    guessed number. Every voucher gets one, used or not.
alter table public.vouchers add column if not exists qr_code text default encode(gen_random_bytes(16), 'hex');
alter table public.vouchers alter column qr_code set default encode(gen_random_bytes(16), 'hex');
alter table public.vouchers alter column qr_code set not null;
alter table public.vouchers drop constraint if exists vouchers_qr_code_shape;
alter table public.vouchers add constraint vouchers_qr_code_shape check (qr_code ~ '^[0-9a-f]{32}$');
create unique index if not exists vouchers_qr_code_key on public.vouchers (qr_code);

-- 2. Till rules on a voucher type. Empty or null means no rule of that kind (the printed terms only).
--    Weekdays are 0 Sunday to 6 Saturday. The times are the London clock; a window whose end is not
--    after its start runs past midnight.
alter table public.voucher_types
  add column if not exists till_product_ids uuid[] not null default '{}',
  add column if not exists till_category_codes text[] not null default '{}',
  add column if not exists till_weekdays smallint[] not null default '{}',
  add column if not exists till_time_from time,
  add column if not exists till_time_to time,
  add column if not exists till_rules_text text;
alter table public.voucher_types drop constraint if exists voucher_types_till_weekdays_range;
alter table public.voucher_types add constraint voucher_types_till_weekdays_range
  check (till_weekdays <@ array[0,1,2,3,4,5,6]::smallint[]);
alter table public.voucher_types drop constraint if exists voucher_types_till_times_pair;
alter table public.voucher_types add constraint voucher_types_till_times_pair
  check ((till_time_from is null) = (till_time_to is null));
alter table public.voucher_types drop constraint if exists voucher_types_till_rules_text_length;
alter table public.voucher_types add constraint voucher_types_till_rules_text_length
  check (till_rules_text is null or length(btrim(till_rules_text)) between 1 and 300);

-- 3. The till's undo. It checks the transaction reference under the row lock, so a late undo from
--    the till can never put back a voucher that another order (or the iPad) used since. The body
--    follows voucher_undo_redeem (20261102210508) except for the reference check and no time limit.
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

commit;
