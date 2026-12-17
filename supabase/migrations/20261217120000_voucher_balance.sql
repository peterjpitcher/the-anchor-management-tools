-- Money vouchers can be part-used (Peter, 17 December 2026: "burn the amount down on that voucher, and
-- then print out a new voucher with the remaining balance. We keep their original voucher, and we give
-- them a new one with the remaining balance on it"; the new voucher keeps the original's use by date).
--
-- When a till bill that used a money voucher (a fixed amount: 10 pounds food, 10 pounds drinks, 25 pounds
-- food and drink) is paid and the voucher took off less than its value, the till asks for a balance
-- voucher. The original stays redeemed, with what it took off as its redeemed_value_pence. The new
-- voucher is of the same type, for the same customer, won at the same place, with the same use by date,
-- and its value_pence is what was left. It needs no manager and does not count towards a manager's 20 a
-- day, because it is change from a prize already given, not a new prize.
--
-- Also: quiz and bingo tickets stay single use, and their slip now says to hand them in on the night.
-- And terms v2.2: v2.1 with the single redemption and unused value clauses reworded for money vouchers.
--
-- Additive only, one transaction: one new column, one index, one new function, two slip lines and one
-- terms version. Safe to run twice.

begin;

-- 1. The link from a balance voucher to the voucher it is the balance of. One balance per original.
alter table public.vouchers
  add column if not exists balance_of_id uuid references public.vouchers(id);

create unique index if not exists vouchers_balance_of_id_key
  on public.vouchers (balance_of_id)
  where balance_of_id is not null;

alter table public.vouchers drop constraint if exists vouchers_no_self_balance;
alter table public.vouchers add constraint vouchers_no_self_balance check (balance_of_id is null or balance_of_id <> id);

comment on column public.vouchers.balance_of_id is
  'A balance voucher only: the money voucher whose unused value it carries (Peter, 17 December 2026). Null for every other voucher.';

-- 2. Quiz and bingo tickets: hand them in on the night (Peter, 17 December 2026).
update public.voucher_types
   set slip_text = btrim(slip_text) || ' Hand this in on the night.'
 where id in ('quiz-four', 'bingo-four')
   and slip_text is not null
   and slip_text not like '%Hand this in on the night.%'
   and length(btrim(slip_text) || ' Hand this in on the night.') <= 140;

-- 3. Terms v2.2: v2.1 with "Single redemption" and "Unused value" reworded for money vouchers, the other
--    19 clauses word for word. Refuses to run if v2.1 is not as expected, rather than reword the wrong clause.
do $$
declare
  v_clauses jsonb;
  v_new jsonb;
begin
  if exists (select 1 from public.terms_versions where version = 'v2.2') then
    return;
  end if;

  select clauses into v_clauses from public.terms_versions where version = 'v2.1';
  if v_clauses is null then
    raise exception 'terms version v2.1 is missing, so v2.2 cannot be built from it';
  end if;
  if jsonb_array_length(v_clauses) <> 21 then
    raise exception 'terms version v2.1 has % clauses, expected 21', jsonb_array_length(v_clauses);
  end if;
  if v_clauses -> 5 ->> 'heading' is distinct from 'Single redemption'
     or v_clauses -> 7 ->> 'heading' is distinct from 'Unused value' then
    raise exception 'terms version v2.1 clauses 6 and 8 are not "Single redemption" and "Unused value"';
  end if;

  select jsonb_agg(
           case t.ord - 1
             when 5 then jsonb_build_object(
               'heading', 'Single redemption',
               'body', 'A voucher is used in one transaction or booking. A money voucher (an amount to spend) does not have to be used in full: we keep it, and any amount left is given on a new voucher with the same use by date. Any other voucher must be used in full in one transaction or booking.')
             when 7 then jsonb_build_object(
               'heading', 'Unused value',
               'body', 'Any amount left on a money voucher is only given as a new voucher, never as cash, change or a refund. Where the full entitlement of any other voucher is not used, no change, refund, credit or replacement voucher will be provided.')
             else t.elem
           end
           order by t.ord)
    into v_new
    from jsonb_array_elements(v_clauses) with ordinality as t(elem, ord);

  insert into public.terms_versions (version, effective_from, clauses, published_by)
  values ('v2.2', (now() at time zone 'Europe/London')::date, v_new, 'Peter Pitcher, 17 December 2026');
end;
$$;

-- 4. Makes the balance voucher of a money voucher the till used, or answers the one already made.
--    Checked under the original's row lock: it must be redeemed with this transaction reference (so only
--    the till order that used it can ask), be a fixed amount (no offer, no percentage), and have value
--    left. What is left is worked out here from the voucher's own value and what it took off; the till
--    sends what it expects, and a different figure is refused (BALANCE_MISMATCH) so the till waits for
--    its worth send to land and asks again. The key is the original's id, so a repeat answers the same
--    voucher as a replay.
create or replace function public.voucher_till_issue_balance(
  p_voucher_number text,
  p_transaction_ref text,
  p_expected_balance_pence integer,
  p_london_today date,
  p_user_id uuid,
  p_employee_id uuid,
  p_actor_name text
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_orig vouchers%rowtype;
  v_existing vouchers%rowtype;
  v_voucher vouchers%rowtype;
  v_type voucher_types%rowtype;
  v_balance integer;
  v_terms text;
  v_batch_id uuid;
  v_month_key text;
  v_seq integer;
  v_number text;
  v_key text;
  v_actor_name text := btrim(coalesce(p_actor_name, ''));
begin
  if v_actor_name = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'actor_name is required');
  end if;
  if p_transaction_ref is null or btrim(p_transaction_ref) = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'transaction_ref is required');
  end if;
  if p_london_today is null then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'london_today is required');
  end if;
  if p_expected_balance_pence is null or p_expected_balance_pence < 1 or p_expected_balance_pence > 1000000 then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'expected_balance_pence must be 1 to 1000000');
  end if;

  select * into v_orig from vouchers where voucher_number = upper(btrim(p_voucher_number)) for update;
  if not found then
    return jsonb_build_object('success', false, 'error_code', 'NOT_FOUND', 'current_status', null);
  end if;

  -- A repeat: the balance voucher already made is the answer.
  select * into v_existing from vouchers where balance_of_id = v_orig.id;
  if found then
    return jsonb_build_object('success', true, 'replay', true, 'voucher', to_jsonb(v_existing),
      'balance_pence', v_existing.value_pence);
  end if;

  if v_orig.status <> 'redeemed' then
    return jsonb_build_object('success', false, 'current_status', v_orig.status, 'error_code', 'NOT_REDEEMED');
  end if;
  if v_orig.transaction_ref is distinct from btrim(p_transaction_ref) then
    return jsonb_build_object('success', false, 'error_code', 'TRANSACTION_MISMATCH', 'current_status', 'redeemed');
  end if;

  select * into v_type from voucher_types where id = v_orig.type_id;
  if not found
     or v_type.discount_kind <> 'fixed'
     or v_type.till_offer_kind is not null
     or coalesce(v_orig.value_pence, 0) < 1 then
    return jsonb_build_object('success', false, 'error_code', 'NOT_MONEY', 'current_status', 'redeemed',
      'message', 'Only a money voucher can carry a balance');
  end if;

  v_balance := v_orig.value_pence - coalesce(v_orig.redeemed_value_pence, v_orig.value_pence);
  if v_balance < 1 then
    return jsonb_build_object('success', false, 'error_code', 'NO_BALANCE', 'current_status', 'redeemed',
      'message', 'Nothing is left on this voucher');
  end if;
  if v_balance <> p_expected_balance_pence then
    return jsonb_build_object('success', false, 'error_code', 'BALANCE_MISMATCH', 'current_status', 'redeemed',
      'message', format('The voucher has %s pence left, not %s', v_balance, p_expected_balance_pence));
  end if;

  select version into v_terms from terms_versions order by effective_from desc, created_at desc limit 1;
  if v_terms is null then
    raise exception 'No terms version is seeded; cannot issue vouchers';
  end if;

  -- The day's slip batch for this type, as voucher_create_issued finds or makes it.
  perform pg_advisory_xact_lock(hashtext('voucher-slip-batch:' || v_type.id || ':' || p_london_today::text));
  select id into v_batch_id from voucher_batches
   where slip
     and pdf_status = 'ready'
     and (created_at at time zone 'Europe/London')::date = p_london_today
     and terms_version = v_terms
     and type_definitions -> v_type.id = to_jsonb(v_type)
   order by created_at
   limit 1;
  if v_batch_id is null then
    insert into voucher_batches (created_by, created_by_name, note, terms_version, type_definitions,
                                 total_count, pdf_status, slip)
    values (null, 'Receipt printer slips', 'Made on demand and printed on the receipt printer', v_terms,
            jsonb_build_object(v_type.id, to_jsonb(v_type)), 0, 'ready', true)
    returning id into v_batch_id;
  end if;

  v_key := 'balance:' || v_orig.id::text;
  v_month_key := to_char(now() at time zone 'Europe/London', 'YYMM');
  insert into voucher_number_counters (month_key, last_seq)
  values (v_month_key, 1)
  on conflict (month_key) do update set last_seq = voucher_number_counters.last_seq + 1
  returning last_seq into v_seq;
  if v_seq > 9999 then
    raise exception 'Voucher numbers exhausted for month % (maximum 9999)', v_month_key;
  end if;
  v_number := 'AN-' || v_month_key || '-' || lpad(v_seq::text, 4, '0');

  insert into vouchers (voucher_number, type_id, batch_id, status, value_pence, terms_version,
                        issued_at, issued_by, issued_by_name, issued_by_user_id, event_id,
                        won_at_label, expiry_date, customer_id, create_key, balance_of_id)
  values (v_number, v_type.id, v_batch_id, 'issued', v_balance, v_terms,
          now(), p_employee_id, v_actor_name, p_user_id, v_orig.event_id,
          v_orig.won_at_label, v_orig.expiry_date, v_orig.customer_id, v_key, v_orig.id)
  returning * into v_voucher;

  update voucher_batches set total_count = total_count + 1 where id = v_batch_id;

  insert into voucher_events (voucher_id, action, actor_user_id, actor_employee_id, actor_name, source, detail) values
    (v_voucher.id, 'generated', p_user_id, p_employee_id, v_actor_name, 'foh',
     jsonb_build_object('batch_id', v_batch_id, 'voucher_number', v_number, 'slip', true,
                        'create_key', v_key, 'balance_of', v_orig.voucher_number)),
    (v_voucher.id, 'issued', p_user_id, p_employee_id, v_actor_name, 'foh',
     jsonb_strip_nulls(jsonb_build_object(
       'event_id', v_orig.event_id,
       'won_at_label', v_orig.won_at_label,
       'expiry_date', v_orig.expiry_date,
       'customer_id', v_orig.customer_id,
       'create_key', v_key,
       'slip', true,
       'balance_of', v_orig.voucher_number,
       'balance_pence', v_balance))),
    (v_orig.id, 'note', p_user_id, p_employee_id, v_actor_name, 'foh',
     jsonb_build_object('reason', 'Balance given on a new voucher', 'balance_voucher', v_number,
                        'balance_pence', v_balance, 'transaction_ref', btrim(p_transaction_ref)));

  perform voucher_reminders_recompute(v_voucher.id);

  return jsonb_build_object('success', true, 'replay', false, 'voucher', to_jsonb(v_voucher),
    'balance_pence', v_balance);
end;
$function$;

revoke all on function public.voucher_till_issue_balance(text, text, integer, date, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.voucher_till_issue_balance(text, text, integer, date, uuid, uuid, text)
  to service_role;

commit;
