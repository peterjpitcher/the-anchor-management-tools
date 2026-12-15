-- A19: vouchers made on demand and printed on the till's receipt printer (spec
-- OJ-EPOS tasks/build-specs/L26-A19-voucher-slips.md sections 5, 9 and 10; Peter, 15 December 2026).
--
-- One transaction. Nothing is dropped and no existing function is replaced. Schema changes are additive;
-- the data changes are the slip lines, the guarded wording in step 1b and the guarded till rules in step 1c.
-- * voucher_types.slip_text: the short line printed under the prize, filled for the 11 types.
-- * voucher_types.entitlement_html: four item vouchers say they always take the cheapest (guarded).
-- * voucher_types till rules: the free drink covers bottled beer, both roast vouchers any day (guarded).
-- * voucher_batches.slip: a batch made on demand for receipt-printer vouchers (never digital).
-- * vouchers.create_key and approved_by_*: one voucher per key, and who approved it, for the
--   daily limit of 20 per approver per London day, at the till and in AMS together.
-- * terms_versions v2.1: v2.0 with clauses 16 and 17 (positions 15 and 16) reworded. New A4
--   batches take it because batch generation picks the newest by effective_from, created_at.
-- * voucher_print_requests: AMS asking the till to print (waiting, taken, printed, not_printed).
-- * voucher_create_issued: makes one issued voucher in one step, service_role only.
--
-- Safe to run twice: columns and indexes are added if missing, checks are dropped and added again,
-- slip_text is filled only where it is still null (a later edit in AMS is never overwritten), steps 1b
-- and 1c change a type's words or rules only while they are exactly as read live on 15 December 2026, the
-- terms row is inserted only if absent, and the function is created or replaced with its grants.

begin;

-- 1. The short line on each voucher type (140 characters at most, plain text).
alter table public.voucher_types
  add column if not exists slip_text text;

alter table public.voucher_types drop constraint if exists voucher_types_slip_text_length;
alter table public.voucher_types add constraint voucher_types_slip_text_length
  check (slip_text is null or length(btrim(slip_text)) between 1 and 140);

update public.voucher_types t
   set slip_text = v.line
  from (values
    ('free-drink', 'One drink, always the cheapest on the bill: a pint of draught, a bottled beer, a glass of house wine, a single and mixer, or a soft drink.'),
    ('house-wine', 'One 750ml bottle of house red, white or rosé still wine, always the cheapest on the bill. Not sparkling or premium wine.'),
    ('food-10', '£10 towards food from our menu. Not for drinks.'),
    ('drinks-10', '£10 towards drinks. Not for food.'),
    ('food-drink-25', '£25 towards food and drink.'),
    ('roast-two', 'Two standard Sunday roasts, always the two cheapest on the bill. Not starters, desserts, drinks, sides or upgrades. Not on special menus.'),
    ('quiz-four', 'Entry for up to four to one standard public Quiz Night, held on or before the use by date. Not food or drink.'),
    ('bingo-four', 'Entry for up to four to one standard public Music Bingo, held on or before the use by date. Not food or drink.'),
    ('roast-20-six', '20% off up to six Sunday roasts on one bill, always the cheapest. Roasts only. Not on the Christmas menu or special occasion menus.'),
    ('return-10', '10% off food for your booked table, in one visit. Not drinks, the Christmas menu or special occasion menus.'),
    ('return-25', '25% off food for your booked table, in one visit. Not drinks, the Christmas menu or special occasion menus.')
  ) as v(id, line)
 where t.id = v.id
   and t.slip_text is null;

-- 1b. What each item voucher gives, on the terms page: it always takes the cheapest (Peter, 15 December
--     2026: "It's always the cheapest item"), the free drink covers a bottle of beer, and both roast
--     vouchers work on any day. Each type is changed only while its words are exactly as read live on 15 December
--     2026, so an edit made in AMS since is never overwritten; a type that does not match is left and named.
do $$
declare
  v_row record;
begin
  for v_row in
    select * from (values
      ('free-drink', $w$<p>This voucher may be exchanged for one of the following:</p><ul><li>One pint of any available draught product</li><li>One standard glass of house wine</li><li>One single standard spirit with a standard mixer</li><li>One regular soft drink</li></ul><p>Doubles, cocktails, premium spirits, bottles of wine, pitchers, sharers and packaged drinks are excluded unless expressly approved by a manager.</p>$w$, $w$<p>This voucher may be exchanged for one of the following:</p><ul><li>One pint of any available draught product</li><li>One bottle of beer</li><li>One standard glass of house wine</li><li>One single standard spirit with a standard mixer</li><li>One regular soft drink</li></ul><p>Where more than one of these is on the bill, the cheapest is the one that is free.</p><p>Doubles, cocktails, premium spirits, bottles of wine, pitchers, sharers and other packaged drinks are excluded unless expressly approved by a manager.</p>$w$),
      ('house-wine', $w$<p>This voucher may be exchanged for one 750ml bottle of available house red, white or rosé still wine. It does not include sparkling wine, Champagne or premium bottled wine.</p><p>Alcohol may only be supplied to someone aged 18 or over, and valid photographic identification may be required.</p>$w$, $w$<p>This voucher may be exchanged for one 750ml bottle of available house red, white or rosé still wine. It does not include sparkling wine, Champagne or premium bottled wine.</p><p>Where more than one bottle of house wine is on the bill, the cheapest is the one that is free.</p><p>Alcohol may only be supplied to someone aged 18 or over, and valid photographic identification may be required.</p>$w$),
      ('roast-two', $w$<p>This voucher may be exchanged for two standard Sunday roasts from the available Sunday menu.</p><p>It excludes starters, desserts, drinks, additional sides, upgrades and supplements. It is valid during advertised Sunday roast service and is not valid against special menus, private events or separately ticketed occasions unless expressly stated.</p><p>Availability is not guaranteed without an advance booking.</p>$w$, $w$<p>This voucher may be exchanged for two standard Sunday roasts from the available Sunday menu. Where more than two roasts are on the bill, the two cheapest are the ones that are free.</p><p>It excludes starters, desserts, drinks, additional sides, upgrades and supplements. It is valid during advertised Sunday roast service, on any day, and is not valid against special menus, private events or separately ticketed occasions unless expressly stated.</p><p>Availability is not guaranteed without an advance booking.</p>$w$),
      ('roast-20-six', $w$<p>This voucher provides 20% off Sunday roasts ordered from The Anchor’s available Sunday roast menu, for up to six roasts in one transaction.</p><p>The discount applies to the roasts themselves only. All other food and all drinks are excluded, including starters, desserts, additional sides, upgrades and supplements. A seventh roast and beyond is charged in full.</p><p>It is valid on an ordinary Sunday during advertised Sunday roast service. It is not valid against the Christmas menu or any special occasion menu, such as Mother’s Day, Father’s Day or Easter.</p><p>Advance booking is required and availability is not guaranteed. The voucher may be used once only and must be redeemed in a single transaction.</p>$w$, $w$<p>This voucher provides 20% off Sunday roasts ordered from The Anchor’s available Sunday roast menu, for up to six roasts in one transaction. Where more than six roasts are on the bill, the discount applies to the six cheapest.</p><p>The discount applies to the roasts themselves only. All other food and all drinks are excluded, including starters, desserts, additional sides, upgrades and supplements. A seventh roast and beyond is charged in full.</p><p>It is valid during advertised Sunday roast service, on any day. It is not valid against the Christmas menu or any special occasion menu, such as Mother’s Day, Father’s Day or Easter.</p><p>Advance booking is required and availability is not guaranteed. The voucher may be used once only and must be redeemed in a single transaction.</p>$w$)
    ) as v(id, was, now_reads)
  loop
    update public.voucher_types
       set entitlement_html = v_row.now_reads
     where id = v_row.id
       and entitlement_html = v_row.was;
    if not found and not exists (
      select 1 from public.voucher_types where id = v_row.id and entitlement_html = v_row.now_reads
    ) then
      raise notice 'voucher type % has other words than expected; its entitlement was left as it is', v_row.id;
    end if;
  end loop;
end;
$$;

-- 1c. The till rules Peter approved on 15 December 2026: the free drink also covers bottled beer, and both
--     roast vouchers work on any day ("As long as it's a Sunday roast, it can be a Sunday roast for two on
--     any day"; the 20% off roasts the same). Guarded like 1b: a type changes only while its rules and their
--     words are exactly as read live on 15 December 2026; one that does not match is left and named. The
--     new till_rules_text is what AMS itself writes for these rules (rulesInWords in
--     src/lib/vouchers/till-rules.ts, with the till's product and category names).
do $$
begin
  update public.voucher_types
     set till_category_codes = '{beer_cider_draught,beer_cider_shandy,beer_cider_bottled_beer,softs_draught,softs_cocktails_soft_drinks,softs_cocktails_mixers}',
         till_rules_text = $w$Only on: Draught, Shandy, Bottled Beer, Draught Softs, Soft Drinks, Bottled Mixers, Bacardi (Single) and 56 more items. Any day, any time.$w$
   where id = 'free-drink'
     and till_category_codes = '{beer_cider_draught,beer_cider_shandy,softs_draught,softs_cocktails_soft_drinks,softs_cocktails_mixers}'
     and till_rules_text = $w$Only on: Draught, Shandy, Draught Softs, Soft Drinks, Bottled Mixers, Bacardi (Single), Bacardi Carta Negra (Single) and 55 more items. Any day, any time.$w$;
  if not found and not exists (
    select 1 from public.voucher_types where id = 'free-drink' and 'beer_cider_bottled_beer' = any(till_category_codes)
  ) then
    raise notice 'voucher type free-drink has other till rules than expected; they were left as they are';
  end if;

  update public.voucher_types
     set till_weekdays = '{}',
         till_rules_text = $w$Only on: Roast Beef, Kids Roast Pork, Chicken & Wild Mushroom Pie Roast, Beetroot & Butternut Squash Wellington and 4 more items. Any day, any time.$w$
   where id in ('roast-two', 'roast-20-six')
     and till_weekdays = '{0}'
     and till_rules_text = $w$Only on: Roast Beef, Kids Roast Pork, Chicken & Wild Mushroom Pie Roast, Beetroot & Butternut Squash Wellington and 4 more items. Sunday, any time.$w$;
  if exists (
    select 1 from public.voucher_types where id in ('roast-two', 'roast-20-six') and till_weekdays <> '{}'
  ) then
    raise notice 'a roast voucher type has other till rules than expected; it was left as it is';
  end if;
end;
$$;

-- 2. A batch made on demand for receipt-printer vouchers. Never both slip and digital.
alter table public.voucher_batches
  add column if not exists slip boolean not null default false;

alter table public.voucher_batches drop constraint if exists voucher_batches_slip_not_digital;
alter table public.voucher_batches add constraint voucher_batches_slip_not_digital
  check (not (slip and digital));

-- 3. One voucher per create key, and who approved it. The approver columns carry the daily count:
--    approved_by_employee_id for a till manager, approved_by_user_id for a signed-in AMS user.
alter table public.vouchers
  add column if not exists create_key text,
  add column if not exists approved_by_employee_id uuid references public.employees(employee_id) on delete set null,
  add column if not exists approved_by_user_id uuid,
  add column if not exists approved_by_name text;

create unique index if not exists vouchers_create_key_key
  on public.vouchers (create_key);

create index if not exists idx_vouchers_approver_employee_day
  on public.vouchers (approved_by_employee_id, created_at)
  where approved_by_employee_id is not null;

create index if not exists idx_vouchers_approver_user_day
  on public.vouchers (approved_by_user_id, created_at)
  where approved_by_user_id is not null;

-- 4. Terms v2.1: v2.0 with the clauses at positions 15 and 16 (0-based) reworded, the other 19
--    word for word. Refuses to run if v2.0 is not as expected, rather than reword the wrong clause.
do $$
declare
  v_clauses jsonb;
  v_new jsonb;
begin
  if exists (select 1 from public.terms_versions where version = 'v2.1') then
    return;
  end if;

  select clauses into v_clauses from public.terms_versions where version = 'v2.0';
  if v_clauses is null then
    raise exception 'terms version v2.0 is missing, so v2.1 cannot be built from it';
  end if;
  if jsonb_array_length(v_clauses) <> 21 then
    raise exception 'terms version v2.0 has % clauses, expected 21', jsonb_array_length(v_clauses);
  end if;
  if v_clauses -> 15 ->> 'heading' is distinct from 'Invalid vouchers'
     or v_clauses -> 16 ->> 'heading' is distinct from 'Lost or stolen vouchers' then
    raise exception 'terms version v2.0 clauses 16 and 17 are not "Invalid vouchers" and "Lost or stolen vouchers"';
  end if;

  select jsonb_agg(
           case t.ord - 1
             when 15 then jsonb_build_object(
               'heading', 'Invalid vouchers',
               'body', 'A voucher will not be accepted where it is expired, altered, illegible, copied by anyone other than The Anchor, already redeemed, replaced, cancelled in the voucher system or otherwise cannot be verified.')
             when 16 then jsonb_build_object(
               'heading', 'Lost, damaged or stolen vouchers',
               'body', 'If a voucher is lost, damaged or stolen we can print it again, where we can find it in the voucher system and it has not been redeemed, cancelled or expired. A reprint carries the same voucher number. The voucher can still be redeemed only once, by whoever presents it first.')
             else t.elem
           end
           order by t.ord)
    into v_new
    from jsonb_array_elements(v_clauses) with ordinality as t(elem, ord);

  insert into public.terms_versions (version, effective_from, clauses, published_by)
  values ('v2.1', (now() at time zone 'Europe/London')::date, v_new, 'Peter Pitcher, 15 December 2026');
end;
$$;

-- 5. AMS asking the till to print a voucher. Service role only, like the other voucher tables.
create table if not exists public.voucher_print_requests (
  id            uuid primary key default gen_random_uuid(),
  voucher_id    uuid not null references public.vouchers(id),
  kind          text not null check (kind in ('first', 'reprint')),
  asked_by_user_id uuid,
  asked_by_name text not null,
  asked_at      timestamptz not null default now(),
  state         text not null default 'waiting' check (state in ('waiting', 'taken', 'printed', 'not_printed')),
  taken_at      timestamptz,
  finished_at   timestamptz,
  reason        text check (reason is null or length(reason) <= 200)
);

create index if not exists idx_voucher_print_requests_state_asked
  on public.voucher_print_requests (state, asked_at);
create index if not exists idx_voucher_print_requests_voucher_asked
  on public.voucher_print_requests (voucher_id, asked_at desc);
-- One request at a time per voucher: two staff pressing Print together cannot both queue one. A request
-- the till never answered stays 'waiting' or 'taken' until the app closes it (see requestVoucherPrint).
create unique index if not exists uq_voucher_print_requests_active
  on public.voucher_print_requests (voucher_id)
  where state in ('waiting', 'taken');

alter table public.voucher_print_requests enable row level security;
revoke all on public.voucher_print_requests from public, anon, authenticated;
grant all on public.voucher_print_requests to service_role;

-- 6. voucher_create_issued: one issued voucher in one transaction.
--    Order: key lock and replay, validation, type and customer, approver, approver lock and the
--    daily count, the day's slip batch, the next number, the voucher, its events.
--    Failures answer {success:false, error_code, current_status:null, message}.
create or replace function public.voucher_create_issued(
  p_type_id text,
  p_customer_id uuid,
  p_event_id uuid,
  p_won_at_label text,
  p_expiry_date date,
  p_london_today date,
  p_source text,
  p_actor_employee_id uuid,
  p_actor_user_id uuid,
  p_actor_name text,
  p_approver_employee_id uuid,
  p_approver_user_id uuid,
  p_approver_name text,
  p_create_key text,
  p_daily_limit integer default 20
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_key text := btrim(coalesce(p_create_key, ''));
  v_existing vouchers%rowtype;
  v_voucher vouchers%rowtype;
  v_type voucher_types%rowtype;
  v_label text;
  v_event_name text;
  v_event_date date;
  v_approver employees%rowtype;
  v_approver_name text;
  v_approver_lock text;
  v_approver_emp uuid;
  v_approver_user uuid;
  v_count integer;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_terms text;
  v_batch_id uuid;
  v_month_key text;
  v_seq integer;
  v_number text;
  v_constraint text;
  v_actor_name text := btrim(coalesce(p_actor_name, ''));
begin
  -- a. The key is required. A second request with the same key waits here for the first to finish,
  --    then finds its voucher and answers as a replay (two sessions, one key, one voucher).
  if v_key = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'create_key is required');
  end if;
  perform pg_advisory_xact_lock(hashtext('voucher-create-key:' || v_key));

  select * into v_existing from vouchers where create_key = v_key;
  if found then
    return jsonb_build_object('success', true, 'replay', true, 'voucher', to_jsonb(v_existing));
  end if;

  -- b. Validation.
  if p_source is null or p_source not in ('foh', 'management') then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'source must be foh or management');
  end if;
  if v_actor_name = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'actor_name is required');
  end if;
  if p_london_today is null then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'london_today is required');
  end if;
  if p_expiry_date is null or p_expiry_date < p_london_today or p_expiry_date > p_london_today + 90 then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'The use by date must be from today to 90 days ahead');
  end if;
  if p_daily_limit is null or p_daily_limit < 1 then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'daily_limit must be at least 1');
  end if;

  v_label := nullif(btrim(coalesce(p_won_at_label, '')), '');
  if v_label is null and p_event_id is not null then
    select e.name, e.date into v_event_name, v_event_date from events e where e.id = p_event_id;
    if v_event_name is not null and btrim(v_event_name) <> '' then
      v_label := case
        when v_event_date is null then btrim(v_event_name)
        else btrim(v_event_name) || ', ' || to_char(v_event_date, 'FMDD FMMonth YYYY')
      end;
    end if;
  end if;
  if v_label is null then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'Pick an event or type where the voucher was won');
  end if;

  -- c. Type and customer.
  select * into v_type from voucher_types where id = p_type_id;
  if not found then
    return jsonb_build_object('success', false, 'error_code', 'NOT_FOUND', 'current_status', null,
      'message', 'That voucher type could not be found');
  end if;
  if not v_type.active or v_type.digital_only or v_type.slip_text is null then
    return jsonb_build_object('success', false, 'error_code', 'TYPE_NOT_PRINTABLE', 'current_status', null,
      'message', 'This voucher type cannot be printed on the till yet.');
  end if;
  if p_customer_id is null or not exists (select 1 from customers where id = p_customer_id) then
    return jsonb_build_object('success', false, 'error_code', 'NOT_FOUND', 'current_status', null,
      'message', 'That customer could not be found');
  end if;

  -- d. The approver. From the till: a current employee holding an enabled manager till role. A
  --    current employee is Active, or Started Separation up to and including the last working day
  --    (src/lib/employees/current-staff.ts); no last working day recorded counts as current.
  if p_source = 'foh' then
    select e.* into v_approver
      from employees e
      join till_staff_access a on a.employee_id = e.employee_id
     where e.employee_id = p_approver_employee_id
       and a.is_enabled
       and a.till_role = 'manager'
       and e.status in ('Active', 'Started Separation')
       and not (e.status = 'Started Separation'
                and e.employment_end_date is not null
                and e.employment_end_date < p_london_today);
    if p_approver_employee_id is null or not found then
      return jsonb_build_object('success', false, 'error_code', 'NOT_MANAGER', 'current_status', null,
        'message', 'Only a manager can approve this.');
    end if;
    v_approver_name := coalesce(
      nullif(btrim(coalesce(p_approver_name, '')), ''),
      nullif(btrim(coalesce(v_approver.first_name, '') || ' ' || coalesce(v_approver.last_name, '')), ''),
      'Manager');
  else
    if p_approver_user_id is null then
      return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
        'message', 'approver_user_id is required');
    end if;
    v_approver_name := coalesce(nullif(btrim(coalesce(p_approver_name, '')), ''), v_actor_name);
  end if;

  -- e. The daily limit: every voucher this person approved on the London day, at the till and in AMS
  --    together (spec decision 2), whatever its status now. A till manager and an AMS user are one
  --    person when employees.auth_user_id links them. The lock is on the person (their AMS user when
  --    they have one), so two sessions for one approver, from either place, count one after the other.
  if p_source = 'foh' then
    v_approver_emp := p_approver_employee_id;
    select e.auth_user_id into v_approver_user from employees e where e.employee_id = p_approver_employee_id;
  else
    v_approver_user := p_approver_user_id;
  end if;
  v_approver_lock := coalesce('u:' || v_approver_user::text, 'e:' || v_approver_emp::text);
  perform pg_advisory_xact_lock(hashtext('voucher-approver:' || v_approver_lock));

  v_day_start := p_london_today::timestamp at time zone 'Europe/London';
  v_day_end := (p_london_today + 1)::timestamp at time zone 'Europe/London';
  select count(*) into v_count from vouchers v
   where v.created_at >= v_day_start and v.created_at < v_day_end
     and ((v_approver_emp is not null and v.approved_by_employee_id = v_approver_emp)
       or (v_approver_user is not null and v.approved_by_user_id = v_approver_user)
       or (v_approver_user is not null and v.approved_by_employee_id in
             (select e.employee_id from employees e where e.auth_user_id = v_approver_user)));
  if v_count >= p_daily_limit then
    return jsonb_build_object('success', false, 'error_code', 'DAILY_LIMIT', 'current_status', null,
      'message', format('That manager has approved %s vouchers today, the most allowed. Ask another manager.', p_daily_limit));
  end if;

  -- f. The day's slip batch for this type: ready, made on the London day, carrying the newest
  --    terms and the live type as it is now. Anything else starts a new one. Two approvers
  --    arriving together are serialised on type and day.
  select version into v_terms from terms_versions order by effective_from desc, created_at desc limit 1;
  if v_terms is null then
    raise exception 'No terms version is seeded; cannot issue vouchers';
  end if;

  perform pg_advisory_xact_lock(hashtext('voucher-slip-batch:' || p_type_id || ':' || p_london_today::text));
  select id into v_batch_id from voucher_batches
   where slip
     and pdf_status = 'ready'
     and (created_at at time zone 'Europe/London')::date = p_london_today
     and terms_version = v_terms
     and type_definitions -> p_type_id = to_jsonb(v_type)
   order by created_at
   limit 1;

  if v_batch_id is null then
    insert into voucher_batches (created_by, created_by_name, note, terms_version, type_definitions,
                                 total_count, pdf_status, slip)
    values (null, 'Receipt printer slips', 'Made on demand and printed on the receipt printer', v_terms,
            jsonb_build_object(p_type_id, to_jsonb(v_type)), 0, 'ready', true)
    returning id into v_batch_id;
  end if;

  -- g and h. The number, the voucher and its events. In their own block so that a lost race on
  --    the key (which the key lock above makes impossible in practice) rolls the number and the
  --    batch count back with the failed insert and answers as a replay.
  begin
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
                          won_at_label, expiry_date, customer_id, create_key,
                          approved_by_employee_id, approved_by_user_id, approved_by_name)
    values (v_number, v_type.id, v_batch_id, 'issued', v_type.value_pence, v_terms,
            now(), p_actor_employee_id, v_actor_name, p_actor_user_id, p_event_id,
            v_label, p_expiry_date, p_customer_id, v_key,
            case when p_source = 'foh' then p_approver_employee_id end,
            case when p_source = 'management' then p_approver_user_id end,
            v_approver_name)
    returning * into v_voucher;

    update voucher_batches set total_count = total_count + 1 where id = v_batch_id;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint is distinct from 'vouchers_create_key_key' then
      raise;
    end if;
    select * into v_existing from vouchers where create_key = v_key;
    return jsonb_build_object('success', true, 'replay', true, 'voucher', to_jsonb(v_existing));
  end;

  insert into voucher_events (voucher_id, action, actor_user_id, actor_employee_id, actor_name, source, detail) values
    (v_voucher.id, 'generated', p_actor_user_id, p_actor_employee_id, v_actor_name, p_source,
     jsonb_build_object('batch_id', v_batch_id, 'voucher_number', v_number, 'slip', true,
                        'create_key', v_key)),
    (v_voucher.id, 'issued', p_actor_user_id, p_actor_employee_id, v_actor_name, p_source,
     jsonb_strip_nulls(jsonb_build_object(
       'event_id', p_event_id,
       'won_at_label', v_label,
       'expiry_date', p_expiry_date,
       'customer_id', p_customer_id,
       'create_key', v_key,
       'slip', true,
       'approver_employee_id', case when p_source = 'foh' then p_approver_employee_id end,
       'approver_user_id', case when p_source = 'management' then p_approver_user_id end)));

  perform voucher_reminders_recompute(v_voucher.id);

  return jsonb_build_object('success', true, 'replay', false, 'voucher', to_jsonb(v_voucher));
end;
$function$;

revoke all on function public.voucher_create_issued(text, uuid, uuid, text, date, date, text, uuid, uuid, text, uuid, uuid, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.voucher_create_issued(text, uuid, uuid, text, date, date, text, uuid, uuid, text, uuid, uuid, text, text, integer)
  to service_role;

commit;
