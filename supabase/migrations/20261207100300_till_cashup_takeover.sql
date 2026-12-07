-- A16: a manager can take a cash-up day the till sent over by hand (Peter, 3 December 2026: "Yes.").
--
-- Adds four columns recording who took the day over, when, why and what the till had sent, a fifth
-- recording whether the drawer count on the day includes the till float (LA18), one check that keeps
-- the five all set or all empty, and two functions:
--
-- till_cashup_take_over(): in one transaction under a row lock it turns a till-sent day (source
-- 'oj_epos') into a manual draft on the same row, clearing any void and the approver, keeps the
-- till's figures once in till_snapshot, records that the count includes the float (the till's
-- denominations are the whole drawer), and writes the take-over's audit_logs row (LA18). A failed
-- audit insert fails the whole take-over, so a take-over is never left unaudited. The till columns of
-- 20261207100100 stay as they were. After that the till's own write is refused by the existing
-- till_upsert_cashup_session (TILL_CASHUP_NOT_WRITABLE:manual_session), so the till can never
-- overwrite the hand entry.
--
-- till_cashup_save_taken_over() (LA18): the hand save of a day taken over. The cash figure is worked
-- out here from the denominations and the row's float, never taken from the screen: the count less
-- the float when the count includes it, the count itself when the manager says it is cash only. The
-- choice is stored on the row in the same transaction as the figures.
--
-- Additive: five nullable columns, one check, two functions. No data changes.
-- SECURITY DEFINER with search_path = public; EXECUTE to service_role only.

alter table public.cashup_sessions
  add column if not exists till_taken_over_at timestamptz,
  add column if not exists till_taken_over_by uuid,
  add column if not exists till_takeover_reason text,
  add column if not exists till_snapshot jsonb,
  add column if not exists till_count_includes_float boolean;

alter table public.cashup_sessions drop constraint if exists cashup_sessions_till_takeover_check;
alter table public.cashup_sessions add constraint cashup_sessions_till_takeover_check
  check (
    (till_taken_over_at is null and till_taken_over_by is null and till_takeover_reason is null and till_snapshot is null
     and till_count_includes_float is null)
    or (till_taken_over_at is not null and till_taken_over_by is not null
        and till_takeover_reason is not null and length(btrim(till_takeover_reason)) > 0
        and till_snapshot is not null and jsonb_typeof(till_snapshot) = 'object'
        and till_count_includes_float is not null
        and source = 'manual')
  );

comment on column public.cashup_sessions.till_snapshot is
  'What the till sent, kept when a manager took the day over by hand (A16). Written once, never changed.';
comment on column public.cashup_sessions.till_count_includes_float is
  'On a day taken over by hand: true when the drawer count includes the till float (taken off to give the cash figure), false when the count is cash only. Null on every other day.';

-- The function's arguments changed while it was unapplied (LA18 added p_audit); drop the old form so
-- a rerun on a database that holds it leaves one function, not two.
drop function if exists public.till_cashup_take_over(uuid, uuid, text, text);

-- p_audit carries the request details the app's audit writer would add (all optional):
-- user_email, ip_address, user_agent, and additional_info (the agent marker, merged in).
create or replace function public.till_cashup_take_over(
  p_session_id uuid,
  p_user_id uuid,
  p_reason text,
  p_expected_status text,
  p_audit jsonb default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reason text;
  v_session public.cashup_sessions%rowtype;
  v_snapshot jsonb;
  v_updated integer;
  v_ip inet;
begin
  v_reason := btrim(coalesce(p_reason, ''));
  if v_reason = '' then
    raise exception 'TILL_CASHUP_TAKEOVER:reason_required';
  end if;

  select * into v_session
    from public.cashup_sessions
   where id = p_session_id
     for update;

  if not found then
    raise exception 'Session not found';
  end if;
  if v_session.source is distinct from 'oj_epos' then
    raise exception 'TILL_CASHUP_TAKEOVER:not_till_sent';
  end if;
  if v_session.status = 'locked' then
    raise exception 'TILL_CASHUP_TAKEOVER:locked';
  end if;
  if v_session.status is distinct from p_expected_status then
    raise exception 'TILL_CASHUP_TAKEOVER:changed';
  end if;

  v_snapshot := jsonb_build_object(
    'taken_at_status', v_session.status,
    'notes', v_session.notes,
    'total_expected_amount', v_session.total_expected_amount,
    'total_counted_amount', v_session.total_counted_amount,
    'total_variance_amount', v_session.total_variance_amount,
    'approved_by_user_id', v_session.approved_by_user_id,
    'voided_at', v_session.voided_at,
    'voided_by', v_session.voided_by,
    'void_reason', v_session.void_reason,
    'payment_breakdowns', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'payment_type_code', b.payment_type_code,
        'payment_type_label', b.payment_type_label,
        'expected_amount', b.expected_amount,
        'counted_amount', b.counted_amount,
        'variance_amount', b.variance_amount
      ) order by b.payment_type_code), '[]'::jsonb)
        from public.cashup_payment_breakdowns b
       where b.cashup_session_id = p_session_id
    ),
    'cash_counts', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'denomination', c.denomination,
        'quantity', c.quantity,
        'total_amount', c.total_amount
      ) order by c.denomination desc), '[]'::jsonb)
        from public.cashup_cash_counts c
       where c.cashup_session_id = p_session_id
    ),
    'sales_breakdowns', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'sales_category', s.sales_category,
        'amount', s.amount
      ) order by s.sales_category), '[]'::jsonb)
        from public.cashup_sales_breakdowns s
       where s.cashup_session_id = p_session_id
    )
  );

  -- From 20261207100600 the table trigger refuses a change to source and the till columns unless
  -- this transaction-local marker names the row. Set for this one update, cleared straight after.
  perform set_config('app.till_cashup_write', p_session_id::text, true);

  update public.cashup_sessions
     set source = 'manual',
         status = 'draft',
         approved_by_user_id = null,
         voided_at = null,
         voided_by = null,
         void_reason = null,
         till_taken_over_at = now(),
         till_taken_over_by = p_user_id,
         till_takeover_reason = v_reason,
         till_snapshot = v_snapshot,
         till_count_includes_float = true,
         updated_by_user_id = p_user_id,
         updated_at = now()
   where id = p_session_id;
  get diagnostics v_updated = row_count;

  perform set_config('app.till_cashup_write', '', true);

  if v_updated <> 1 then
    raise exception 'Could not take the cash-up over by hand';
  end if;

  -- The audit row, in this transaction: if it cannot be written the take-over is undone (LA18).
  -- The same columns AuditService writes. An address that is not an IP (the app sends 'Unknown'
  -- when it has none) is stored as null rather than failing the take-over.
  begin
    v_ip := nullif(btrim(coalesce(p_audit->>'ip_address', '')), '')::inet;
  exception when invalid_text_representation then
    v_ip := null;
  end;

  insert into public.audit_logs (
    user_id, user_email, operation_type, resource_type, resource_id, operation_status,
    ip_address, user_agent, additional_info
  ) values (
    p_user_id,
    nullif(p_audit->>'user_email', ''),
    'update',
    'cashup_session',
    p_session_id::text,
    'success',
    v_ip,
    nullif(p_audit->>'user_agent', ''),
    coalesce(case when jsonb_typeof(p_audit->'additional_info') = 'object' then p_audit->'additional_info' end, '{}'::jsonb)
      || jsonb_build_object(
        'action', 'take_over_from_till',
        'reason', v_reason,
        'previous_status', v_session.status,
        'was_voided', v_session.voided_at is not null,
        'till_reference', v_session.till_reference
      )
  );

  return p_session_id;
end;
$$;

revoke all on function public.till_cashup_take_over(uuid, uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.till_cashup_take_over(uuid, uuid, text, text, jsonb) to service_role;
comment on function public.till_cashup_take_over(uuid, uuid, text, text, jsonb) is
  'A manager takes a till-sent cash-up day over by hand (A16): the till''s figures kept in till_snapshot, the day a manual draft, the audit row written in the same transaction. Service role only.';

-- The hand save of a day taken over (LA18). Refusals are raised as TILL_CASHUP_SAVE:<reason>:
-- not_taken_over, float_choice_required, count_below_float. Site and date come from the row.
create or replace function public.till_cashup_save_taken_over(
  p_session_id uuid,
  p_status text,
  p_notes text,
  p_payment_breakdowns jsonb,
  p_cash_counts jsonb,
  p_sales_breakdowns jsonb,
  p_user_id uuid,
  p_count_includes_float boolean
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session public.cashup_sessions%rowtype;
  v_drawer numeric(12, 2);
  v_float numeric(12, 2);
  v_cash numeric(12, 2);
  v_payments jsonb;
  v_id uuid;
  v_updated integer;
begin
  select * into v_session
    from public.cashup_sessions
   where id = p_session_id
     for update;

  if not found then
    raise exception 'Session not found';
  end if;
  if v_session.till_taken_over_at is null then
    raise exception 'TILL_CASHUP_SAVE:not_taken_over';
  end if;
  if p_count_includes_float is null then
    raise exception 'TILL_CASHUP_SAVE:float_choice_required';
  end if;
  if jsonb_typeof(coalesce(p_payment_breakdowns, '[]'::jsonb)) <> 'array'
    or jsonb_typeof(coalesce(p_cash_counts, '[]'::jsonb)) <> 'array' then
    raise exception 'Cash-up child payloads must be arrays';
  end if;

  -- The denominations upsert_cashup_session_atomic keeps (a quantity above nought), summed.
  select coalesce(sum((item->>'total_amount')::numeric), 0)::numeric(12, 2)
    into v_drawer
    from jsonb_array_elements(coalesce(p_cash_counts, '[]'::jsonb)) as item
   where coalesce((item->>'quantity')::integer, 0) > 0;

  v_float := case when p_count_includes_float then coalesce(v_session.till_float_amount, 0) else 0 end;
  if v_drawer < v_float then
    raise exception 'TILL_CASHUP_SAVE:count_below_float';
  end if;
  v_cash := (v_drawer - v_float)::numeric(12, 2);

  -- The CASH row's counted figure is replaced by the one worked out here; every other row as sent.
  select coalesce(jsonb_agg(
           case when item->>'payment_type_code' = 'CASH'
                then jsonb_set(item, '{counted_amount}', to_jsonb(v_cash))
                else item end), '[]'::jsonb)
    into v_payments
    from jsonb_array_elements(coalesce(p_payment_breakdowns, '[]'::jsonb)) as item;
  if not exists (select 1 from jsonb_array_elements(v_payments) as item where item->>'payment_type_code' = 'CASH') then
    v_payments := v_payments || jsonb_build_array(jsonb_build_object(
      'payment_type_code', 'CASH', 'payment_type_label', 'Cash', 'expected_amount', 0, 'counted_amount', v_cash));
  end if;

  v_id := public.upsert_cashup_session_atomic(
    p_session_id, v_session.site_id, v_session.session_date, p_status, p_notes,
    v_payments, p_cash_counts, p_sales_breakdowns, p_user_id
  );

  -- The float choice is a till column: the 20261207100600 trigger lets it change only while this
  -- marker names the row. Set for this one update, cleared straight after.
  perform set_config('app.till_cashup_write', v_id::text, true);

  update public.cashup_sessions
     set till_count_includes_float = p_count_includes_float
   where id = v_id;
  get diagnostics v_updated = row_count;

  perform set_config('app.till_cashup_write', '', true);

  if v_updated <> 1 then
    raise exception 'Could not record whether the count includes the float';
  end if;

  return v_id;
end;
$$;

revoke all on function public.till_cashup_save_taken_over(uuid, text, text, jsonb, jsonb, jsonb, uuid, boolean) from public, anon, authenticated;
grant execute on function public.till_cashup_save_taken_over(uuid, text, text, jsonb, jsonb, jsonb, uuid, boolean) to service_role;
comment on function public.till_cashup_save_taken_over(uuid, text, text, jsonb, jsonb, jsonb, uuid, boolean) is
  'The hand save of a cash-up day taken over from the till (LA18): the cash figure worked out from the count and the row''s float, and the float choice stored, in one transaction. Service role only.';
