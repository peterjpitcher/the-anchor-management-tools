-- Table booking engine guards (bookings review of 19 December 2026, P1 items 4 and 9).
--
-- 1. create_table_booking_core_v06: a same-customer duplicate guard for ONLINE bookings.
--    v05 refused a guest who already held a live booking in the same window (customer_conflict,
--    20260420000020). v06 dropped the check, so a website retry with a fresh idempotency key made a
--    second booking, a second deposit hold and a second set of texts. Inside the table_alloc lock (so
--    two parallel retries cannot both pass), a booking on the online channel is refused with
--    state 'blocked', reason 'customer_conflict' and NO booking id when the customer already holds a
--    live table booking whose guest window overlaps the new one. No id goes back on purpose: wrappers
--    that null-checked an id on a refusal have written to a live booking before
--    (.claude/rules/deposits-and-bookings.md). Christmas online bookings come through
--    create_table_booking_public_v06 with channel 'online', so they are covered by the same check.
--    Staff and walk-in channels are NOT guarded: a walk-in can share a made-up customer, and staff may
--    genuinely book one guest twice (the FOH route keeps its own 60 second double-tap check).
--
-- 2. check_table_availability_v06: a cap on repack planner calls. With table_repack_enabled on, every
--    15 minute slot with no free table asked plan_table_repack, which may spend up to 2 passes x 10
--    table sets x 60 allocator calls each. A busy night is ~40 slots, so one availability request could
--    reach tens of thousands of allocator calls. The planner is now asked for at most
--    table_repack_availability_max_plans slots per request (default 4, read from system_settings so it
--    can be tuned without a migration; 0 turns the planner off for availability only). A slot past the
--    cap with no free table answers no_table, the safe direction: the guest is never offered a time
--    that cannot be booked. create_table_booking_core_v06 still asks the planner once for the
--    requested slot, bounded by the planner's own constants (c_max_targets, c_search_budget).
--    Benchmark before switching table_repack_enabled on: scripts/testing/table-repack-backtest.py.
--
-- Both functions are patched in place, as 20261210200405_table_repack_booking_paths did: the live
-- definition is read with pg_get_functiondef, each old passage must appear exactly once, it is
-- replaced, and the result is executed, so SECURITY DEFINER and search_path come from production. A
-- second run is a no-op. Harness: scripts/testing/table-booking-engine-guards-postgres.py.
--
-- Rollback: re-run this file with old and new passages swapped (each step is reversible because each
-- new passage contains its old passage unchanged, or is a pure insertion).

BEGIN;

DO $patch$
DECLARE
  v_target record;
  v_def text;
  v_oid oid;
  v_count integer;
  v_old_hits integer;
  v_new_hits integer;
  v_old_in_new integer;
  v_new_in_old integer;
BEGIN
  FOR v_target IN
    SELECT * FROM (VALUES
      (1, 'create_table_booking_core_v06',
$old$  PERFORM pg_advisory_xact_lock(hashtext('table_alloc'));
$old$,
$new$  PERFORM pg_advisory_xact_lock(hashtext('table_alloc'));

  -- The same guest already holds a live booking in this window (online only; review of 19 December
  -- 2026). Checked under the lock so two parallel retries cannot both pass. No booking id goes back.
  IF COALESCE(p_channel, 'online') = 'online' AND EXISTS (
       SELECT 1
         FROM public.table_bookings tb
        WHERE tb.customer_id = p_customer_id
          AND public.is_booking_live(tb.status, tb.left_at, tb.hold_expires_at, tb.payment_status, v_now)
          AND tb.start_datetime IS NOT NULL
          AND tb.start_datetime < v_booking_end
          AND COALESCE(tb.end_datetime, tb.start_datetime + make_interval(mins => GREATEST(30, COALESCE(tb.duration_minutes, 90))))
              > v_booking_start) THEN
    RETURN jsonb_build_object('state', 'blocked', 'reason', 'customer_conflict');
  END IF;
$new$),
      (2, 'check_table_availability_v06',
$old$  v_overrides public.table_allocation_overrides;
BEGIN
$old$,
$new$  v_overrides public.table_allocation_overrides;
  -- Repack planner calls spent by this request, and the most it may spend (review of 19 December 2026).
  v_planner_calls integer := 0;
  v_planner_budget integer := GREATEST(0, public.get_setting_int('table_repack_availability_max_plans', 4));
BEGIN
$new$),
      (3, 'check_table_availability_v06',
$old$        IF public.plan_table_repack(
             v_start, v_end, p_party_size, p_purpose,
             COALESCE(p_high_chair_count, 0), COALESCE(p_requires_accessible_table, false),
             COALESCE(p_channel, 'online'), v_overrides, v_now) IS NULL THEN
          v_reason := 'no_table';
        END IF;
$old$,
$new$        -- At most v_planner_budget planner calls per request; past that the slot is no_table, so a busy
        -- night cannot turn one availability request into thousands of allocator calls.
        IF v_planner_calls >= v_planner_budget THEN
          v_reason := 'no_table';
        ELSE
          v_planner_calls := v_planner_calls + 1;
          IF public.plan_table_repack(
               v_start, v_end, p_party_size, p_purpose,
               COALESCE(p_high_chair_count, 0), COALESCE(p_requires_accessible_table, false),
               COALESCE(p_channel, 'online'), v_overrides, v_now) IS NULL THEN
            v_reason := 'no_table';
          END IF;
        END IF;
$new$)
    ) AS t(step, proname, old_text, new_text)
    ORDER BY step
  LOOP
    SELECT count(*), min(p.oid) INTO v_count, v_oid
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = v_target.proname;

    IF v_count <> 1 THEN
      RAISE EXCEPTION 'engine_guards: expected one %, found %', v_target.proname, v_count;
    END IF;

    v_def := pg_get_functiondef(v_oid);
    v_old_hits := (length(v_def) - length(replace(v_def, v_target.old_text, ''))) / length(v_target.old_text);
    v_new_hits := (length(v_def) - length(replace(v_def, v_target.new_text, ''))) / length(v_target.new_text);
    v_old_in_new := (length(v_target.new_text) - length(replace(v_target.new_text, v_target.old_text, '')))
      / length(v_target.old_text);
    v_new_in_old := (length(v_target.old_text) - length(replace(v_target.old_text, v_target.new_text, '')))
      / length(v_target.new_text);

    IF v_new_hits = 1 AND v_old_hits = v_old_in_new THEN
      RAISE NOTICE 'engine_guards: % step % already applied, skipped', v_target.proname, v_target.step;
      CONTINUE;
    END IF;

    IF v_old_hits <> 1 OR v_new_hits <> v_new_in_old THEN
      RAISE EXCEPTION 'engine_guards: % step % found % old and % new passages, expected 1 and %',
        v_target.proname, v_target.step, v_old_hits, v_new_hits, v_new_in_old;
    END IF;

    EXECUTE replace(v_def, v_target.old_text, v_target.new_text);
    RAISE NOTICE 'engine_guards: % step % patched', v_target.proname, v_target.step;
  END LOOP;
END
$patch$;

REVOKE ALL ON FUNCTION public.create_table_booking_core_v06(
  uuid, date, time without time zone, integer, text, text, boolean, text, boolean, boolean,
  boolean, integer, boolean, boolean, text, boolean, integer,
  public.table_allocation_overrides, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_table_booking_core_v06(
  uuid, date, time without time zone, integer, text, text, boolean, text, boolean, boolean,
  boolean, integer, boolean, boolean, text, boolean, integer,
  public.table_allocation_overrides, uuid, uuid, boolean) TO service_role;

REVOKE ALL ON FUNCTION public.check_table_availability_v06(
  date, integer, text, boolean, boolean, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_table_availability_v06(
  date, integer, text, boolean, boolean, integer, text) TO service_role;

DO $check$
DECLARE
  v_row record;
BEGIN
  FOR v_row IN
    SELECT p.proname, p.prosecdef, p.proconfig, p.oid
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
     WHERE p.proname IN ('create_table_booking_core_v06', 'check_table_availability_v06')
  LOOP
    IF NOT v_row.prosecdef OR v_row.proconfig IS DISTINCT FROM ARRAY['search_path=public'] THEN
      RAISE EXCEPTION 'engine_guards: % lost its security settings (definer %, config %)', v_row.proname, v_row.prosecdef, v_row.proconfig;
    END IF;
    IF has_function_privilege('anon', v_row.oid, 'EXECUTE') OR has_function_privilege('authenticated', v_row.oid, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_row.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'engine_guards: % is not service_role only', v_row.proname;
    END IF;
  END LOOP;
END;
$check$;

COMMIT;
