-- The till's cash-up write (OJ-EPOS, spec part 2 section 15.6 and 15.8 item 5): the existing
-- upsert_cashup_session_atomic and the till marking, in ONE function call so both commit or neither
-- does. If the row were created first and marked in a second statement, a failure between the two
-- would leave a session that looks hand-entered, and every retry would be refused for ever.
--
-- Refusals are raised as TILL_CASHUP_NOT_WRITABLE:<reason>, checked in this order: voided,
-- manual_session, approved, locked. The route has already read the row; this re-checks it under the
-- row lock, so a manager approving the day between the route's read and the write is never overwritten.
--
-- SECURITY DEFINER with search_path = public (CREATE OR REPLACE clears search_path, so it is set
-- here, in the definition). EXECUTE is revoked from PUBLIC, anon and authenticated and granted to
-- service_role only. New function: nothing existing is replaced.

create or replace function public.till_upsert_cashup_session(
  p_existing_id uuid,
  p_site_id uuid,
  p_session_date date,
  p_status text,
  p_notes text,
  p_payment_breakdowns jsonb,
  p_cash_counts jsonb,
  p_sales_breakdowns jsonb,
  p_user_id uuid,
  p_till_reference text,
  p_till_close_no integer,
  p_till_closed_by_employee_id uuid,
  p_till_float_amount numeric,
  p_till_service_charge_amount numeric
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_source text;
  v_status text;
  v_voided_at timestamptz;
  v_updated integer;
begin
  if p_status is null or p_status not in ('draft', 'submitted') then
    raise exception 'TILL_CASHUP_BAD_STATUS';
  end if;

  if p_existing_id is not null then
    select source, status, voided_at
      into v_source, v_status, v_voided_at
      from public.cashup_sessions
     where id = p_existing_id
       for update;

    if not found then
      raise exception 'Session not found';
    end if;
    if v_voided_at is not null then
      raise exception 'TILL_CASHUP_NOT_WRITABLE:voided';
    end if;
    if v_source is distinct from 'oj_epos' then
      raise exception 'TILL_CASHUP_NOT_WRITABLE:manual_session';
    end if;
    if v_status = 'approved' then
      raise exception 'TILL_CASHUP_NOT_WRITABLE:approved';
    end if;
    if v_status = 'locked' then
      raise exception 'TILL_CASHUP_NOT_WRITABLE:locked';
    end if;
  end if;

  -- From 20261207100500 upsert_cashup_session_atomic refuses a till-sent row unless this marker
  -- names that row, and from 20261207100600 the table triggers refuse any change to a till-sent day's
  -- rows, and to source and the till columns of any day, unless it does. So only the till's own write
  -- can replace a till-sent day or mark a day as the till's. Transaction-local, set for this write
  -- (and, for a new day, from when it has an id) and cleared straight after.
  if p_existing_id is not null then
    perform set_config('app.till_cashup_write', p_existing_id::text, true);
  end if;

  v_id := public.upsert_cashup_session_atomic(
    p_existing_id, p_site_id, p_session_date, p_status, p_notes,
    p_payment_breakdowns, p_cash_counts, p_sales_breakdowns, p_user_id
  );

  perform set_config('app.till_cashup_write', v_id::text, true);

  update public.cashup_sessions
     set source = 'oj_epos',
         till_reference = p_till_reference,
         till_close_no = p_till_close_no,
         till_closed_by_employee_id = p_till_closed_by_employee_id,
         till_float_amount = p_till_float_amount,
         till_service_charge_amount = coalesce(p_till_service_charge_amount, 0)
   where id = v_id;
  get diagnostics v_updated = row_count;

  perform set_config('app.till_cashup_write', '', true);

  if v_updated <> 1 then
    raise exception 'Could not mark the cash-up as sent by the till';
  end if;

  return v_id;
end;
$$;

revoke all on function public.till_upsert_cashup_session(uuid, uuid, date, text, text, jsonb, jsonb, jsonb, uuid, text, integer, uuid, numeric, numeric) from public, anon, authenticated;
grant execute on function public.till_upsert_cashup_session(uuid, uuid, date, text, text, jsonb, jsonb, jsonb, uuid, text, integer, uuid, numeric, numeric) to service_role;
comment on function public.till_upsert_cashup_session(uuid, uuid, date, text, text, jsonb, jsonb, jsonb, uuid, text, integer, uuid, numeric, numeric) is
  'The till''s cash-up write (OJ-EPOS, spec part 2 section 15.6): upsert_cashup_session_atomic and the till marking, in one transaction. Service role only.';
