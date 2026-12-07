-- The group deposit on table bookings now starts at 7 guests. It was 15.
--
-- WHY (owner decision, 6 December 2026): larger groups were booking and not turning up. With 49
-- seats, a table of 8 that does not come is a sixth of the room. The rate is unchanged at GBP 10 a
-- head, taken by PayPal and deducted from the bill. This reverses the 9 August 2026 move from 10
-- to 15 (20260809100000_group_deposit_threshold_15.sql).
--
-- WHAT CHANGES
--   1. resolve_table_booking_deposit_v02, the ONE function that decides money: c_group_threshold
--      moves from 15 to 7 and one comment follows it. Nothing else in the body changes. It is
--      written out in full so this file stays the readable source of truth:
--      src/lib/table-bookings/create-path-deposit.test.ts parses it and asserts the number matches
--      LARGE_GROUP_DEPOSIT_THRESHOLD in TypeScript. The old entry point
--      resolve_table_booking_deposit(integer, date, uuid, boolean, boolean) is a wrapper that
--      calls this one, so every caller (create_table_booking_core_v06, the website quote, the
--      staff party-size transition, convert_table_booking_to_christmas_v01) follows it and none
--      is touched.
--   2. One sentence in the description of a past event (Mother's Day Lunch, 15 March 2026), whose
--      page is still live and states the group deposit as "15 or more".
--
-- WHAT DELIBERATELY DOES NOT CHANGE
--   * create_event_table_reservation_v05 keeps its "p_party_size < 15" guard. That guard CLEARS
--     deposit state from the table half of an event booking; it does not charge anybody. Event
--     tables pay for tickets, not a table deposit, so tables of 7 to 14 on an event must go on
--     being cleared exactly as they are today. Lowering the guard would stop that.
--   * Existing bookings. The function is only asked when a booking is made or a party changes
--     size, so nothing taken before this migration is re-priced (owner decision: leave them alone).
--   * Christmas: its own rule, period and refund promise are untouched. One effect to know: a
--     Christmas table with more seats than Christmas dinners already paid the larger of the two
--     rules, and with the group rule at 7 a table of 12 seats and 9 dinners now owes GBP 120
--     (the group rule on the seats) where it owed GBP 90. Only the staff conversion route can
--     make such a booking.
--   * Private hire: its deposit lives in the private_bookings tables and reads nothing here.
--
-- SAFETY
--   * The body is replaced only if production holds exactly the body 20261126120000 wrote
--     (md5 of prosrc 0283d5a2a432e967fe09ba0287481551), or already holds this one
--     (a16ea916204132ac10689a79ff1b6ce3), which makes a re-run a no-op. Anything else raises and
--     nothing changes.
--   * SECURITY DEFINER, STABLE and the search_path pin are restated, and the grants re-issued
--     (service_role only), then all of them are asserted, with four real calls to the function.
--   * Rollback: re-apply the definition in 20261126120000_christmas_diner_count.sql (section 2).
--     No data is deleted or reshaped by this migration.
--   * Tested by scripts/testing/table-booking-deposit-postgres.py and
--     src/lib/table-bookings/deposit-parity.test.ts against
--     scripts/testing/fixtures/table-booking-deposit-cases.json.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- 0. Refuse to replace a body this migration was not written against. ---------------------------
DO $guard$
DECLARE
  v_md5 text;
BEGIN
  SELECT md5(p.prosrc) INTO v_md5
  FROM pg_proc p
  WHERE p.oid = to_regprocedure('public.resolve_table_booking_deposit_v02(integer, date, uuid, boolean, boolean, integer)');

  IF v_md5 IS NULL THEN
    RAISE EXCEPTION 'resolve_table_booking_deposit_v02 not found: refusing to guess';
  END IF;
  IF v_md5 NOT IN ('0283d5a2a432e967fe09ba0287481551', 'a16ea916204132ac10689a79ff1b6ce3') THEN
    RAISE EXCEPTION 'resolve_table_booking_deposit_v02 has changed since 20261126120000 (md5 %): rewrite this migration from pg_get_functiondef', v_md5;
  END IF;
END;
$guard$;

-- 1. THE FUNCTION THAT DECIDES MONEY ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_table_booking_deposit_v02(
  p_party_size integer,
  p_booking_date date,
  p_period_id uuid DEFAULT NULL::uuid,
  p_period_answer boolean DEFAULT NULL::boolean,
  p_deposit_waived boolean DEFAULT false,
  p_seasonal_diners integer DEFAULT NULL::integer
)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c_group_threshold  constant integer := 7;
  c_group_per_head   constant numeric := 10.0;

  v_period           public.booking_periods;
  v_group_amount     numeric(10,2) := 0;
  v_period_amount    numeric(10,2) := 0;
  v_accepted         boolean := COALESCE(p_period_answer, false);
  v_collect          boolean;
  v_refund_policy    text;
  -- The guests the seasonal per-head deposit is for. NULL diners means every seat.
  v_diners           integer;
BEGIN
  -- THE KILL SWITCH, read here rather than passed in. Read inside the one function that decides
  -- money and no caller can forget it. It suppresses the SEASONAL rule only. A party of seven or
  -- more still pays the group deposit.
  v_collect := public.get_setting_bool('booking_period_deposits_enabled', true);
  IF p_party_size IS NULL OR p_party_size < 1 THEN
    RETURN jsonb_build_object('ok', false, 'error_code', 'invalid_party_size');
  END IF;
  -- More diners than seats, or none at all, is a broken request, never a smaller deposit.
  IF p_seasonal_diners IS NOT NULL AND (p_seasonal_diners < 1 OR p_seasonal_diners > p_party_size) THEN
    RETURN jsonb_build_object('ok', false, 'error_code', 'invalid_diner_count');
  END IF;
  v_diners := COALESCE(p_seasonal_diners, p_party_size);

  -- 1. Waiver wins outright.
  IF COALESCE(p_deposit_waived, false) THEN
    RETURN jsonb_build_object(
      'ok', true, 'required', false, 'amount', 0, 'rule', 'waived',
      'basis', NULL, 'rate', NULL,
      'reason', 'A manager waived the deposit for this booking.',
      'period_id', NULL, 'period_code', NULL, 'period_name', NULL,
      'refund_cutoff_days', NULL, 'refund_policy', NULL
    );
  END IF;

  -- 2. Re-read the period server side. The client's copy is never used for money.
  IF p_period_id IS NOT NULL THEN
    SELECT * INTO v_period FROM public.booking_periods WHERE id = p_period_id;

    IF v_period.id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error_code', 'period_not_found');
    END IF;
    IF v_period.archived_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error_code', 'period_archived');
    END IF;
    IF NOT v_period.is_active THEN
      RETURN jsonb_build_object('ok', false, 'error_code', 'period_inactive');
    END IF;
    IF p_booking_date IS NULL OR p_booking_date NOT BETWEEN v_period.starts_on AND v_period.ends_on THEN
      RETURN jsonb_build_object('ok', false, 'error_code', 'period_date_mismatch');
    END IF;

    IF v_accepted THEN
      -- The minimum is for the seasonal offer, so it counts the guests having it (Christmas dinner
      -- needs 4 people having it). The maximum is about the tables, so it counts seats.
      IF v_period.min_party_size IS NOT NULL AND v_diners < v_period.min_party_size THEN
        RETURN jsonb_build_object('ok', false, 'error_code', 'period_party_too_small');
      END IF;
      IF v_period.max_party_size IS NOT NULL AND p_party_size > v_period.max_party_size THEN
        RETURN jsonb_build_object('ok', false, 'error_code', 'period_party_too_large');
      END IF;
      IF NOT public.booking_period_menu_ready(v_period.id) THEN
        RETURN jsonb_build_object('ok', false, 'error_code', 'period_menu_not_ready');
      END IF;

      -- The guest's answer is still recorded when collection is off. Only the money stops.
      IF v_collect THEN
        v_period_amount := ROUND(
          CASE v_period.deposit_basis
            WHEN 'per_head'    THEN v_diners::numeric * v_period.deposit_amount
            WHEN 'per_booking' THEN v_period.deposit_amount
            ELSE 0
          END, 2);
      END IF;
    END IF;

    -- WORD FOR WORD what describeRefundPolicy() produces in
    -- src/lib/table-bookings/period-deposit.ts, last sentence included. A test compares the two.
    IF v_accepted THEN
      v_refund_policy := CASE
        WHEN v_period.refund_cutoff_days <= 0
          THEN 'The deposit is not refundable once the booking is made, though a manager may waive that.'
        ELSE format(
          'Full refund up to %s days before the booking date. Inside %s days the deposit is not refunded, though a manager may waive that. The deposit comes off the bill on the day.',
          v_period.refund_cutoff_days, v_period.refund_cutoff_days)
      END;
    END IF;
  END IF;

  -- 3. The party-size rule, always evaluated, on seats.
  IF p_party_size >= c_group_threshold THEN
    v_group_amount := ROUND(p_party_size::numeric * c_group_per_head, 2);
  END IF;

  -- 4. Larger wins, never stacks. A tie goes to the period so the guest-facing wording names the
  --    season rather than "large group".
  IF v_period_amount > 0 AND v_period_amount >= v_group_amount THEN
    RETURN jsonb_build_object(
      'ok', true, 'required', true, 'amount', v_period_amount, 'rule', 'period',
      'basis', v_period.deposit_basis, 'rate', v_period.deposit_amount,
      'reason', format('%s deposit, %s.', v_period.name,
        CASE
          WHEN v_period.deposit_basis = 'per_head' AND v_diners < p_party_size
            THEN format('GBP %s per guest on the seasonal menu (%s of %s guests)',
                        trim(to_char(v_period.deposit_amount, 'FM999990.00')), v_diners, p_party_size)
          WHEN v_period.deposit_basis = 'per_head'
            THEN format('GBP %s per guest', trim(to_char(v_period.deposit_amount, 'FM999990.00')))
          ELSE format('GBP %s for the booking', trim(to_char(v_period.deposit_amount, 'FM999990.00')))
        END),
      'period_id', v_period.id, 'period_code', v_period.code, 'period_name', v_period.name,
      'refund_cutoff_days', v_period.refund_cutoff_days,
      'refund_policy', v_refund_policy
    );
  END IF;

  IF v_group_amount > 0 THEN
    RETURN jsonb_build_object(
      'ok', true, 'required', true, 'amount', v_group_amount, 'rule', 'group',
      'basis', 'per_head', 'rate', c_group_per_head,
      'reason', format('Parties of %s or more pay GBP %s per guest.', c_group_threshold,
                       trim(to_char(c_group_per_head, 'FM999990.00'))),
      'period_id', CASE WHEN v_accepted THEN v_period.id ELSE NULL END,
      'period_code', CASE WHEN v_accepted THEN v_period.code ELSE NULL END,
      'period_name', CASE WHEN v_accepted THEN v_period.name ELSE NULL END,
      -- A deposit taken on a booking where the guest accepted the seasonal offer is governed by
      -- that period's refund promise, even though the party-size rule produced the larger number.
      'refund_cutoff_days', CASE WHEN v_accepted THEN v_period.refund_cutoff_days ELSE NULL END,
      'refund_policy', v_refund_policy
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'required', false, 'amount', 0, 'rule', 'none',
    'basis', NULL, 'rate', NULL,
    'reason', CASE
      WHEN v_accepted AND NOT v_collect
        THEN 'No deposit is being taken: seasonal deposit collection is switched off in Settings.'
      ELSE 'No deposit is due for this booking.'
    END,
    'period_id', CASE WHEN v_accepted THEN v_period.id ELSE NULL END,
    'period_code', CASE WHEN v_accepted THEN v_period.code ELSE NULL END,
    'period_name', CASE WHEN v_accepted THEN v_period.name ELSE NULL END,
    -- No deposit means no refund promise to carry.
    'refund_cutoff_days', NULL, 'refund_policy', NULL
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_table_booking_deposit_v02(integer, date, uuid, boolean, boolean, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_table_booking_deposit_v02(integer, date, uuid, boolean, boolean, integer) TO service_role;

-- 2. THE ONE STORED SENTENCE THAT NAMES THE OLD NUMBER ------------------------------------------
-- A substring replace on one named row. It matches one row or, on a re-run, none.
DO $copy$
DECLARE
  c_old CONSTANT text := 'For parties of 15 or more we take a ' || chr(163) || '10 per person deposit, and it comes off your bill on the day.';
  c_new CONSTANT text := 'For parties of 7 or more we take a ' || chr(163) || '10 per person deposit, and it comes off your bill on the day.';
  v_rows integer;
BEGIN
  IF to_regclass('public.events') IS NULL THEN
    RAISE NOTICE 'group_deposit_threshold_7: no events table, so not the production dataset; no copy changed';
    RETURN;
  END IF;

  UPDATE public.events
     SET long_description = replace(long_description, c_old, c_new)
   WHERE id = 'a2be85db-6047-4a69-a065-30913d8df596'
     AND position(c_old IN long_description) > 0;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows > 1 THEN
    RAISE EXCEPTION 'expected at most one event row, matched %', v_rows;
  END IF;
  RAISE NOTICE 'group_deposit_threshold_7: event copy rows changed: %', v_rows;
END;
$copy$;

-- 3. PROVE IT ----------------------------------------------------------------------------------
DO $verify$
DECLARE
  v_proc pg_proc;
  v_six jsonb;
  v_seven jsonb;
  v_fourteen jsonb;
  v_waived jsonb;
BEGIN
  SELECT p.* INTO v_proc FROM pg_proc p WHERE p.oid = to_regprocedure('public.resolve_table_booking_deposit_v02(integer, date, uuid, boolean, boolean, integer)');

  IF md5(v_proc.prosrc) <> 'a16ea916204132ac10689a79ff1b6ce3' THEN
    RAISE EXCEPTION 'the new body is not the one this migration wrote';
  END IF;
  IF NOT v_proc.prosecdef OR v_proc.provolatile <> 's' THEN
    RAISE EXCEPTION 'resolve_table_booking_deposit_v02 lost SECURITY DEFINER or STABLE';
  END IF;
  IF v_proc.proconfig IS NULL OR NOT ('search_path=public' = ANY (v_proc.proconfig)) THEN
    RAISE EXCEPTION 'resolve_table_booking_deposit_v02 lost its search_path pin';
  END IF;
  IF has_function_privilege('anon', v_proc.oid, 'EXECUTE')
     OR has_function_privilege('authenticated', v_proc.oid, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_proc.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'resolve_table_booking_deposit_v02 grants are wrong: service_role only';
  END IF;

  -- Through the old entry point, which is what the booking functions call.
  v_six      := public.resolve_table_booking_deposit(6,  current_date + 30, NULL, NULL, false);
  v_seven    := public.resolve_table_booking_deposit(7,  current_date + 30, NULL, NULL, false);
  v_fourteen := public.resolve_table_booking_deposit(14, current_date + 30, NULL, NULL, false);
  v_waived   := public.resolve_table_booking_deposit(20, current_date + 30, NULL, NULL, true);

  IF (v_six->>'required')::boolean OR (v_six->>'amount')::numeric <> 0 OR v_six->>'rule' <> 'none' THEN
    RAISE EXCEPTION '6 guests must owe nothing, got %', v_six;
  END IF;
  IF NOT (v_seven->>'required')::boolean OR (v_seven->>'amount')::numeric <> 70 OR v_seven->>'rule' <> 'group' THEN
    RAISE EXCEPTION '7 guests must owe the GBP 70 group deposit, got %', v_seven;
  END IF;
  IF (v_fourteen->>'amount')::numeric <> 140 OR v_fourteen->>'rule' <> 'group' THEN
    RAISE EXCEPTION '14 guests must owe the GBP 140 group deposit, got %', v_fourteen;
  END IF;
  IF (v_waived->>'required')::boolean OR v_waived->>'rule' <> 'waived' THEN
    RAISE EXCEPTION 'a manager waiver must still win, got %', v_waived;
  END IF;
END;
$verify$;

COMMIT;
