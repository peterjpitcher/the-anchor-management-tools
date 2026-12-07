-- LA18 (A3): upsert_cashup_session_atomic refuses to overwrite a cash-up the till (OJ-EPOS) sent.
--
-- The function is granted to authenticated, so before this a staff session could overwrite a
-- till-sent row directly, past the app's own refusal (CashingUpService.upsertSession). It now raises
-- CASHUP_TILL_SENT on an existing row with source = 'oj_epos' unless either
--   * the row has been taken over by hand (till_taken_over_at set; the take-over also makes it
--     source = 'manual', so this is belt and braces), or
--   * the call comes from till_upsert_cashup_session, which sets the transaction-local marker
--     app.till_cashup_write to the row's id for its one call and clears it after (20261207100200).
-- A new row (p_existing_id null) is never till-sent, so creating is unchanged.
--
-- Everything else is the definition from 20260725030000_cashup_session_void.sql (the latest migration
-- that defines it) unchanged: arguments, checks, totals, child rows, SECURITY DEFINER,
-- search_path = public and the grants (EXECUTE revoked from public and anon by
-- 20260827115216, granted to authenticated and service_role). The body was taken from the file, not
-- from pg_get_functiondef on production: compare the two before applying.
--
-- Needs 20261207100100 (source) and 20261207100300 (till_taken_over_at). Release order: 100000,
-- 100100, 100200, 100300, 100400, 100500, 100600. Tested by scripts/testing/till-upsert-cashup-session-postgres.py
-- and scripts/testing/till-cashup-takeover-postgres.py.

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
BEGIN
  IF p_status NOT IN ('draft', 'submitted', 'approved', 'locked') THEN
    RAISE EXCEPTION 'Invalid cash-up status';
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
