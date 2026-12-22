-- Cashing up review (C1, C3, C9): permission checks in the database, not only in the app.
--
-- 1. upsert_cashup_session_atomic (SECURITY DEFINER, granted to authenticated) never checked a
--    permission, trusted p_user_id and accepted p_status 'approved' or 'locked' from anyone who
--    could call it. Now, for a signed-in caller (auth.uid() not null):
--      * cashing_up create (new day) or edit (existing day) is required;
--      * p_user_id is replaced by auth.uid();
--      * saving as approved needs approve, as locked needs lock;
--      * changing a day that is already approved needs approve.
--    The service role (auth.uid() null) is unchanged: till_upsert_cashup_session,
--    till_cashup_save_taken_over and scripts, whose callers check permissions first.
--    C9: approved_by_user_id is cleared when the status drops below approved, and set to the
--    caller when a day is created as approved (the history import, for an approver).
--    Everything else is the definition from 20261207100500 (the latest migration that defines it):
--    arguments, the till-sent refusal, totals, child rows, SECURITY DEFINER, search_path = public
--    and the grants. Compare with pg_get_functiondef on production before applying.
--
-- 2. cashup_sessions_workflow_guard (BEFORE INSERT OR UPDATE OR DELETE on cashup_sessions). The
--    UPDATE policy lets any one of edit, submit, approve, lock, unlock or manage change any column,
--    so an editor could approve a day with a direct update. (Its missing WITH CHECK is not itself a
--    hole: Postgres applies the USING expression to the new row.) For a signed-in caller:
--      * insert: approved needs approve, locked needs lock, an approver or a void set needs
--        approve or manage;
--      * a status move needs the permission for that move: to locked lock; from locked unlock;
--        to approved approve; from approved (back to submitted or draft) approve; draft to
--        submitted submit; submitted to draft edit or submit;
--      * setting approved_by_user_id needs approve;
--      * changing the figures, notes, date or site of an approved day needs approve; of a locked
--        day is refused;
--      * voiding needs manage, plus approve for an approved day and unlock for a locked one
--        (as voidCashupSession checks); un-voiding needs manage;
--      * delete: only a draft (C8; everything else is voided).
--    For every caller, service role included: approved_by_user_id is cleared whenever the status
--    is below approved (C9). The service role and other callers without auth.uid() skip the
--    permission checks: the app and the till routes check first.
--
-- 3. cashup_child_workflow_guard (BEFORE INSERT OR UPDATE OR DELETE on cashup_payment_breakdowns,
--    cashup_cash_counts and cashup_sales_breakdowns). Their policies let edit write rows whatever
--    the day's status. For a signed-in caller: no row of a locked or voided day is added, changed
--    or removed, and a row of an approved day needs approve. A row whose day no longer exists (the
--    cascade when a draft is deleted) passes. The service role is not checked.
--
-- Trigger functions are SECURITY DEFINER with search_path = public so row level security never
-- hides the day they read; EXECUTE is revoked from PUBLIC, anon and authenticated (a trigger does
-- not need it). Refusals start CASHUP_PERMISSION or CASHUP_WORKFLOW.
--
-- No data change. Needs 20261207100500 and 20261207100600. Validate inside BEGIN ... ROLLBACK and
-- smoke-test with a real select after applying.

CREATE OR REPLACE FUNCTION public.upsert_cashup_session_atomic(
  p_existing_id uuid,
  p_site_id uuid,
  p_session_date date,
  p_status text,
  p_notes text,
  p_payment_breakdowns jsonb,
  p_cash_counts jsonb,
  p_sales_breakdowns jsonb,
  p_user_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session_id uuid;
  v_existing_status text;
  v_existing_voided_at timestamptz;
  v_existing_source text;
  v_existing_taken_over_at timestamptz;
  v_total_expected numeric(12, 2) := 0;
  v_total_counted numeric(12, 2) := 0;
  v_total_variance numeric(12, 2) := 0;
  v_uid uuid := auth.uid();
BEGIN
  IF p_status NOT IN ('draft', 'submitted', 'approved', 'locked') THEN
    RAISE EXCEPTION 'Invalid cash-up status';
  END IF;

  -- C1: a signed-in caller is checked here, whatever the app did. The service role (auth.uid()
  -- null: the till's write, the take-over save, scripts) is unchanged; its callers check first.
  IF v_uid IS NOT NULL THEN
    IF NOT public.user_has_permission(v_uid, 'cashing_up', CASE WHEN p_existing_id IS NULL THEN 'create' ELSE 'edit' END) THEN
      RAISE EXCEPTION 'CASHUP_PERMISSION: you do not have permission to % cash-ups.',
        CASE WHEN p_existing_id IS NULL THEN 'create' ELSE 'edit' END;
    END IF;
    -- Recorded as the caller, never as whoever the request names.
    p_user_id := v_uid;
    IF p_status = 'approved' AND NOT public.user_has_permission(v_uid, 'cashing_up', 'approve') THEN
      RAISE EXCEPTION 'CASHUP_PERMISSION: only someone who can approve cash-ups can save one as approved.';
    END IF;
    IF p_status = 'locked' AND NOT public.user_has_permission(v_uid, 'cashing_up', 'lock') THEN
      RAISE EXCEPTION 'CASHUP_PERMISSION: only someone who can lock cash-ups can save one as locked.';
    END IF;
  END IF;

  IF jsonb_typeof(COALESCE(p_payment_breakdowns, '[]'::jsonb)) <> 'array'
    OR jsonb_typeof(COALESCE(p_cash_counts, '[]'::jsonb)) <> 'array'
    OR jsonb_typeof(COALESCE(p_sales_breakdowns, '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'Cash-up child payloads must be arrays';
  END IF;

  SELECT
    COALESCE(sum((item->>'expected_amount')::numeric), 0)::numeric(12, 2),
    COALESCE(sum((item->>'counted_amount')::numeric), 0)::numeric(12, 2)
  INTO v_total_expected, v_total_counted
  FROM jsonb_array_elements(COALESCE(p_payment_breakdowns, '[]'::jsonb)) AS item;

  v_total_variance := (v_total_counted - v_total_expected)::numeric(12, 2);

  IF p_existing_id IS NULL THEN
    SELECT id
    INTO v_session_id
    FROM public.cashup_sessions
    WHERE site_id = p_site_id
      AND session_date = p_session_date
    FOR UPDATE;

    IF FOUND THEN
      RAISE EXCEPTION 'A session for this site and date already exists.';
    END IF;

    INSERT INTO public.cashup_sessions (
      site_id,
      session_date,
      status,
      notes,
      total_expected_amount,
      total_counted_amount,
      total_variance_amount,
      prepared_by_user_id,
      approved_by_user_id,
      created_by_user_id,
      updated_by_user_id
    )
    VALUES (
      p_site_id,
      p_session_date,
      p_status,
      p_notes,
      v_total_expected,
      v_total_counted,
      v_total_variance,
      p_user_id,
      CASE WHEN p_status IN ('approved', 'locked') THEN p_user_id END,
      p_user_id,
      p_user_id
    )
    RETURNING id INTO v_session_id;
  ELSE
    SELECT status, voided_at, source, till_taken_over_at
    INTO v_existing_status, v_existing_voided_at, v_existing_source, v_existing_taken_over_at
    FROM public.cashup_sessions
    WHERE id = p_existing_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Session not found';
    END IF;

    IF v_existing_status = 'locked' THEN
      RAISE EXCEPTION 'Cannot modify a locked session';
    END IF;

    IF v_uid IS NOT NULL AND v_existing_status = 'approved'
       AND NOT public.user_has_permission(v_uid, 'cashing_up', 'approve') THEN
      RAISE EXCEPTION 'CASHUP_PERMISSION: this day is approved. Only someone who can approve cash-ups can change it.';
    END IF;

    IF v_existing_voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot modify a voided session';
    END IF;

    -- A day the till sent is changed only by the till's own write (till_upsert_cashup_session sets
    -- the marker to this row's id for its one call) or after a manager has taken it over by hand.
    IF v_existing_source = 'oj_epos'
       AND v_existing_taken_over_at IS NULL
       AND COALESCE(current_setting('app.till_cashup_write', true), '') IS DISTINCT FROM p_existing_id::text THEN
      RAISE EXCEPTION 'CASHUP_TILL_SENT: this cash-up was sent by the till. Take it over by hand before changing it.';
    END IF;

    UPDATE public.cashup_sessions
    SET site_id = p_site_id,
        session_date = p_session_date,
        status = p_status,
        -- C9: the approver goes when the day drops below approved.
        approved_by_user_id = CASE WHEN p_status IN ('approved', 'locked') THEN approved_by_user_id END,
        notes = p_notes,
        total_expected_amount = v_total_expected,
        total_counted_amount = v_total_counted,
        total_variance_amount = v_total_variance,
        updated_by_user_id = p_user_id,
        updated_at = now()
    WHERE id = p_existing_id
    RETURNING id INTO v_session_id;
  END IF;

  DELETE FROM public.cashup_payment_breakdowns WHERE cashup_session_id = v_session_id;
  DELETE FROM public.cashup_cash_counts WHERE cashup_session_id = v_session_id;
  DELETE FROM public.cashup_sales_breakdowns WHERE cashup_session_id = v_session_id;

  INSERT INTO public.cashup_payment_breakdowns (
    cashup_session_id,
    payment_type_code,
    payment_type_label,
    expected_amount,
    counted_amount,
    variance_amount
  )
  SELECT
    v_session_id,
    item->>'payment_type_code',
    item->>'payment_type_label',
    (item->>'expected_amount')::numeric,
    (item->>'counted_amount')::numeric,
    ((item->>'counted_amount')::numeric - (item->>'expected_amount')::numeric)::numeric(12, 2)
  FROM jsonb_array_elements(COALESCE(p_payment_breakdowns, '[]'::jsonb)) AS item
  WHERE NULLIF(item->>'payment_type_code', '') IS NOT NULL;

  INSERT INTO public.cashup_cash_counts (
    cashup_session_id,
    denomination,
    quantity,
    total_amount
  )
  SELECT
    v_session_id,
    (item->>'denomination')::numeric,
    (item->>'quantity')::integer,
    (item->>'total_amount')::numeric
  FROM jsonb_array_elements(COALESCE(p_cash_counts, '[]'::jsonb)) AS item
  WHERE COALESCE((item->>'quantity')::integer, 0) > 0;

  INSERT INTO public.cashup_sales_breakdowns (
    cashup_session_id,
    sales_category,
    amount
  )
  SELECT
    v_session_id,
    item->>'sales_category',
    (item->>'amount')::numeric
  FROM jsonb_array_elements(COALESCE(p_sales_breakdowns, '[]'::jsonb)) AS item
  WHERE NULLIF(item->>'sales_category', '') IS NOT NULL;

  RETURN v_session_id;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_cashup_session_atomic(uuid, uuid, date, text, text, jsonb, jsonb, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_cashup_session_atomic(uuid, uuid, date, text, text, jsonb, jsonb, jsonb, uuid) TO authenticated, service_role;


create or replace function public.cashup_sessions_workflow_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_needed text;
begin
  -- C9, for every caller: a day below approved has no approver.
  if tg_op <> 'DELETE' and new.status not in ('approved', 'locked') then
    new.approved_by_user_id := null;
  end if;

  if v_uid is null then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;

  if tg_op = 'DELETE' then
    if old.status is distinct from 'draft' then
      raise exception 'CASHUP_WORKFLOW: only a draft cash-up can be deleted. Void it instead.';
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' then
    if new.status = 'approved' and not public.user_has_permission(v_uid, 'cashing_up', 'approve') then
      raise exception 'CASHUP_PERMISSION: only someone who can approve cash-ups can create an approved day.';
    end if;
    if new.status = 'locked' and not public.user_has_permission(v_uid, 'cashing_up', 'lock') then
      raise exception 'CASHUP_PERMISSION: only someone who can lock cash-ups can create a locked day.';
    end if;
    if new.approved_by_user_id is not null and not public.user_has_permission(v_uid, 'cashing_up', 'approve') then
      raise exception 'CASHUP_PERMISSION: only someone who can approve cash-ups can set the approver.';
    end if;
    if new.voided_at is not null and not public.user_has_permission(v_uid, 'cashing_up', 'manage') then
      raise exception 'CASHUP_PERMISSION: only someone who can manage cash-ups can void one.';
    end if;
    return new;
  end if;

  -- UPDATE
  if new.status is distinct from old.status then
    v_needed := case
      when new.status = 'locked' then 'lock'
      when old.status = 'locked' then 'unlock'
      when new.status = 'approved' then 'approve'
      when old.status = 'approved' then 'approve'
      when new.status = 'submitted' then 'submit'
      else null
    end;
    if v_needed is not null then
      if not public.user_has_permission(v_uid, 'cashing_up', v_needed) then
        raise exception 'CASHUP_PERMISSION: moving a cash-up from % to % needs % permission.', old.status, new.status, v_needed;
      end if;
    elsif not (public.user_has_permission(v_uid, 'cashing_up', 'edit')
               or public.user_has_permission(v_uid, 'cashing_up', 'submit')) then
      raise exception 'CASHUP_PERMISSION: moving a cash-up back to draft needs edit permission.';
    end if;
  end if;

  if new.approved_by_user_id is distinct from old.approved_by_user_id
     and new.approved_by_user_id is not null
     and not public.user_has_permission(v_uid, 'cashing_up', 'approve') then
    raise exception 'CASHUP_PERMISSION: only someone who can approve cash-ups can set the approver.';
  end if;

  if (new.site_id, new.session_date, new.notes, new.total_expected_amount,
      new.total_counted_amount, new.total_variance_amount)
     is distinct from
     (old.site_id, old.session_date, old.notes, old.total_expected_amount,
      old.total_counted_amount, old.total_variance_amount) then
    if old.status = 'locked' then
      raise exception 'CASHUP_WORKFLOW: a locked cash-up cannot be changed. Unlock it first.';
    end if;
    if old.status = 'approved' and not public.user_has_permission(v_uid, 'cashing_up', 'approve') then
      raise exception 'CASHUP_PERMISSION: this day is approved. Only someone who can approve cash-ups can change it.';
    end if;
  end if;

  if new.voided_at is distinct from old.voided_at then
    if not public.user_has_permission(v_uid, 'cashing_up', 'manage') then
      raise exception 'CASHUP_PERMISSION: only someone who can manage cash-ups can void one.';
    end if;
    if old.status = 'approved' and not public.user_has_permission(v_uid, 'cashing_up', 'approve') then
      raise exception 'CASHUP_PERMISSION: an approved day can only be voided by someone who can approve cash-ups.';
    end if;
    if old.status = 'locked' and not public.user_has_permission(v_uid, 'cashing_up', 'unlock') then
      raise exception 'CASHUP_PERMISSION: a locked day can only be voided by someone who can unlock cash-ups.';
    end if;
  end if;

  return new;
end;
$$;

create or replace function public.cashup_child_workflow_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_sessions uuid[];
  v_session uuid;
  v_status text;
  v_voided_at timestamptz;
begin
  if v_uid is not null then
    if tg_op = 'INSERT' then
      v_sessions := array[new.cashup_session_id];
    elsif tg_op = 'DELETE' then
      v_sessions := array[old.cashup_session_id];
    else
      v_sessions := array[old.cashup_session_id, new.cashup_session_id];
    end if;

    foreach v_session in array v_sessions loop
      select s.status, s.voided_at into v_status, v_voided_at
        from public.cashup_sessions s
       where s.id = v_session;
      if not found then
        continue; -- the day is gone: the cascade of a deleted draft
      end if;
      if v_status = 'locked' or v_voided_at is not null then
        raise exception 'CASHUP_WORKFLOW: this cash-up is locked or voided, so its figures cannot change.';
      end if;
      if v_status = 'approved' and not public.user_has_permission(v_uid, 'cashing_up', 'approve') then
        raise exception 'CASHUP_PERMISSION: this day is approved. Only someone who can approve cash-ups can change it.';
      end if;
    end loop;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.cashup_sessions_workflow_guard() from public, anon, authenticated;
revoke all on function public.cashup_child_workflow_guard() from public, anon, authenticated;

drop trigger if exists cashup_sessions_workflow_guard on public.cashup_sessions;
create trigger cashup_sessions_workflow_guard
  before insert or update or delete on public.cashup_sessions
  for each row execute function public.cashup_sessions_workflow_guard();

drop trigger if exists cashup_payment_breakdowns_workflow_guard on public.cashup_payment_breakdowns;
create trigger cashup_payment_breakdowns_workflow_guard
  before insert or update or delete on public.cashup_payment_breakdowns
  for each row execute function public.cashup_child_workflow_guard();

drop trigger if exists cashup_cash_counts_workflow_guard on public.cashup_cash_counts;
create trigger cashup_cash_counts_workflow_guard
  before insert or update or delete on public.cashup_cash_counts
  for each row execute function public.cashup_child_workflow_guard();

drop trigger if exists cashup_sales_breakdowns_workflow_guard on public.cashup_sales_breakdowns;
create trigger cashup_sales_breakdowns_workflow_guard
  before insert or update or delete on public.cashup_sales_breakdowns
  for each row execute function public.cashup_child_workflow_guard();

comment on function public.cashup_sessions_workflow_guard() is
  'Cashing up review C3/C8/C9: status moves, approver, approved figures, voids and deletes need the matching cashing_up permission for a signed-in caller; approved_by_user_id is cleared below approved for every caller.';
comment on function public.cashup_child_workflow_guard() is
  'Cashing up review C3: a signed-in caller cannot change the payment, cash count or sales rows of a locked or voided day, nor of an approved day without approve.';
