-- Staff booking paths that held no lock, or two requests where one was needed (bookings review of
-- 19 December 2026). Three new functions, all service-role only. Nothing existing is changed.
--
-- 1. reschedule_table_booking_v07: one atomic date/time/duration change for a table booking.
--    The BOH edit route moved booking_table_assignments by hand, then updated the booking, then put
--    the assignments back if the booking update failed. A new date never met kitchen pacing, the
--    last-orders cut-off or the seasonal deposit rule. This function does it in one transaction under
--    the same venue lock the booking function takes (table_alloc):
--      * refuses a start already passed (in_past) when the arrival moves; a change of length alone
--        (start unchanged) may be made to a booking already under way, and skips the last-orders and
--        pacing checks too, which are about the arrival;
--      * refuses a move onto a DATE covered by a different seasonal period than the one the booking
--        was taken under (seasonal_period_change). Re-pricing a seasonal deposit on a move is not done:
--        a manager cancels and rebooks instead. A change of time on the same date is never refused for
--        this;
--      * the kitchen last-orders cut-off (30 minutes before the kitchen closes, as the booking function)
--        unless p_bypass_cutoff, as staff creation already bypasses it;
--      * kitchen pacing (food), counted exactly as create_table_booking_core_v06 counts it but leaving
--        this booking out, unless p_bypass_pacing;
--      * keeps the booking's tables when each is free at the new time (checked table by table against
--        the allocator's reasons, as the allocator lists no joined set when a single table would do),
--        otherwise picks the best valid tables with the allocator, the staff channel and this booking
--        excluded. A pinned booking keeps its tables or is refused (table_unavailable). A staff
--        Christmas party above the online Christmas ceiling keeps the allow_unjoined allowance
--        create_table_booking_staff_v06 seated it with (tables_unjoined in the answer);
--      * an outside booking is checked against the outside table cap instead (outside_full);
--      * the guest window goes to the booking, the guest window plus the turnaround gap the booking
--        already carried goes to the table hold, and high chairs are re-granted over the guest window.
--    The kitchen-hours trigger on table_bookings still refuses a time the kitchen is not serving.
--
-- 2. create_table_booking_staff_v07: create_table_booking_staff_v06 plus p_preferred_table_ids. A
--    walk-in started from a lane on the FOH screen was a create and then a separate move-table call,
--    so when the second failed the guest was on another table. When the preferred set is a valid,
--    free allocation for the new booking (asked of the allocator with the new booking excluded), the
--    booking is put on it in the same transaction and pinned, as a staff move pins. Otherwise the
--    booking stays where the allocator put it and preferred_tables_applied is false, so the screen can
--    still ask for the staff move it asked for before.
--
-- 3. assign_walk_in_tables_v01: the walk-in and management override path writes its booking row
--    directly (it bypasses hours and pacing on purpose), then tried table sets one at a time with no
--    lock, so two staff on two iPads could deadlock on joined tables in reverse order (a plain 500).
--    This picks and inserts the assignments under the table_alloc lock, preferring the caller's set.
--
-- Harness: scripts/testing/table-booking-engine-guards-postgres.py.
-- Rollback: DROP FUNCTION for each of the three (nothing else depends on them).

BEGIN;

CREATE OR REPLACE FUNCTION public.reschedule_table_booking_v07(
  p_table_booking_id uuid,
  p_booking_date date,
  p_booking_time time without time zone,
  p_duration_minutes integer,
  p_start_datetime timestamptz,
  p_bypass_cutoff boolean DEFAULT false,
  p_bypass_pacing boolean DEFAULT false,
  p_actor_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_now timestamptz := now();
  v_tb public.table_bookings;
  v_booking_end timestamptz;
  v_occupancy_end timestamptz;
  v_old_assign_end timestamptz;
  v_turnaround interval := interval '0';
  v_purpose text;
  v_period_id uuid;
  v_current uuid[];
  v_new_ids uuid[];
  v_new_names text[];
  v_hours record;
  v_kitchen_open integer;
  v_kitchen_close integer;
  v_minutes integer;
  v_pace integer;
  v_reserve integer;
  v_window integer;
  v_is_sunday boolean;
  v_covers integer;
  v_outside_count integer;
  v_outside_capacity integer;
  v_outside_needed integer;
  v_outside_used integer;
  v_high_chairs integer;
  v_date_changed boolean;
  v_start_moved boolean;
  v_overrides public.table_allocation_overrides;
  v_period_kind text;
  v_keep boolean;
  v_best_ids uuid[];
  v_best_names text[];
BEGIN
  IF p_table_booking_id IS NULL OR p_booking_date IS NULL OR p_booking_time IS NULL OR p_start_datetime IS NULL
     OR p_duration_minutes IS NULL OR p_duration_minutes < 30 THEN
    RETURN jsonb_build_object('state', 'blocked', 'reason', 'invalid_window');
  END IF;

  -- The same venue lock every booking path takes before it picks tables.
  PERFORM pg_advisory_xact_lock(hashtext('table_alloc'));

  SELECT * INTO v_tb FROM public.table_bookings WHERE id = p_table_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('state', 'blocked', 'reason', 'booking_not_found');
  END IF;
  IF v_tb.status::text IN ('cancelled', 'completed', 'no_show') THEN
    RETURN jsonb_build_object('state', 'blocked', 'reason', 'not_editable');
  END IF;
  -- The table half of an event booking keeps the event's date and time (BK-074).
  IF v_tb.event_booking_id IS NOT NULL THEN
    RETURN jsonb_build_object('state', 'blocked', 'reason', 'event_linked');
  END IF;

  v_date_changed := v_tb.booking_date IS DISTINCT FROM p_booking_date;
  -- A change of length alone (the BOH editor sends the booking's own start with it) is not a move of
  -- the guest's arrival: a booking already under way may still be lengthened or shortened. The
  -- in-past, last-orders and pacing checks are about the arrival, so they apply only when it moves;
  -- the tables are always checked for the new window.
  v_start_moved := v_date_changed
    OR v_tb.booking_time IS DISTINCT FROM p_booking_time
    OR v_tb.start_datetime IS DISTINCT FROM p_start_datetime;

  IF v_start_moved AND p_start_datetime <= v_now THEN
    RETURN jsonb_build_object('state', 'blocked', 'reason', 'in_past');
  END IF;

  v_purpose := COALESCE(v_tb.booking_purpose, 'food');

  -- A seasonal deposit is priced for the period the booking was taken under. A move onto a date under
  -- a different period (or onto or off a period) would need re-pricing, which this does not do.
  IF v_date_changed THEN
    SELECT p.id INTO v_period_id FROM public.get_booking_period_for_date(p_booking_date) p;
    IF v_period_id IS DISTINCT FROM v_tb.booking_period_id THEN
      RETURN jsonb_build_object('state', 'blocked', 'reason', 'seasonal_period_change');
    END IF;
  END IF;

  -- Last orders: food may not start in the kitchen's final 30 minutes, as create_table_booking_core_v06.
  IF v_start_moved AND v_purpose = 'food' AND NOT COALESCE(p_bypass_cutoff, false) THEN
    SELECT COALESCE(sh.kitchen_opens, bh.kitchen_opens) AS kitchen_opens,
           COALESCE(sh.kitchen_closes, bh.kitchen_closes) AS kitchen_closes
      INTO v_hours
      FROM public.business_hours_for_date(p_booking_date) bh
      LEFT JOIN public.special_hours sh ON sh.date = p_booking_date
     LIMIT 1;
    IF FOUND AND v_hours.kitchen_opens IS NOT NULL AND v_hours.kitchen_closes IS NOT NULL THEN
      v_kitchen_open := EXTRACT(HOUR FROM v_hours.kitchen_opens)::int * 60 + EXTRACT(MINUTE FROM v_hours.kitchen_opens)::int;
      v_kitchen_close := EXTRACT(HOUR FROM v_hours.kitchen_closes)::int * 60 + EXTRACT(MINUTE FROM v_hours.kitchen_closes)::int;
      v_minutes := EXTRACT(HOUR FROM p_booking_time)::int * 60 + EXTRACT(MINUTE FROM p_booking_time)::int;
      IF v_kitchen_close <= v_kitchen_open THEN
        v_kitchen_close := v_kitchen_close + 1440;
        IF v_minutes < v_kitchen_open THEN
          v_minutes := v_minutes + 1440;
        END IF;
      END IF;
      IF v_minutes > v_kitchen_close - 30 THEN
        RETURN jsonb_build_object('state', 'blocked', 'reason', 'cut_off');
      END IF;
    END IF;
  END IF;

  -- Kitchen pacing on arrivals, as create_table_booking_core_v06 counts it, without this booking.
  IF v_start_moved AND v_purpose = 'food' AND NOT COALESCE(p_bypass_pacing, false)
     AND public.get_setting_bool('kitchen_pacing_enabled', false) THEN
    v_is_sunday := EXTRACT(DOW FROM p_booking_date)::integer = 0;
    v_window := public.get_setting_int('kitchen_pacing_window_minutes', 30);
    v_pace := public.get_setting_int(
      CASE WHEN v_is_sunday THEN 'kitchen_pace_covers_sunday' ELSE 'kitchen_pace_covers_regular' END,
      CASE WHEN v_is_sunday THEN 20 ELSE 25 END);
    v_reserve := public.get_setting_int(
      CASE WHEN v_is_sunday THEN 'kitchen_walk_in_reserve_sunday' ELSE 'kitchen_walk_in_reserve_regular' END, 6);
    v_pace := COALESCE((SELECT sh.kitchen_pace_covers FROM public.special_hours sh WHERE sh.date = p_booking_date), v_pace);
    v_reserve := COALESCE((SELECT sh.kitchen_walk_in_reserve FROM public.special_hours sh WHERE sh.date = p_booking_date), v_reserve);
    v_minutes := EXTRACT(HOUR FROM p_booking_time)::int * 60 + EXTRACT(MINUTE FROM p_booking_time)::int;

    SELECT COALESCE(SUM(COALESCE(tb.committed_party_size, tb.party_size)), 0)
      INTO v_covers
      FROM public.table_bookings tb
     WHERE tb.booking_date = p_booking_date
       AND tb.id <> p_table_booking_id
       AND COALESCE(tb.booking_purpose, 'food') = 'food'
       AND public.is_booking_live(tb.status, tb.left_at, tb.hold_expires_at, tb.payment_status, v_now)
       AND (EXTRACT(HOUR FROM tb.booking_time)::int * 60 + EXTRACT(MINUTE FROM tb.booking_time)::int) >= v_minutes - (v_window / 2.0)
       AND (EXTRACT(HOUR FROM tb.booking_time)::int * 60 + EXTRACT(MINUTE FROM tb.booking_time)::int) <  v_minutes + (v_window / 2.0);
    v_covers := v_covers + public.kitchen_food_load_covers(p_booking_date, v_minutes - (v_window / 2.0), v_minutes + (v_window / 2.0));

    IF v_covers > 0 AND v_covers + COALESCE(v_tb.committed_party_size, v_tb.party_size) > GREATEST(0, v_pace - v_reserve) THEN
      RETURN jsonb_build_object('state', 'blocked', 'reason', 'slot_full');
    END IF;
  END IF;

  v_booking_end := p_start_datetime + make_interval(mins => p_duration_minutes);

  -- The turnaround gap the table hold already carried beyond the guest's end goes with it.
  SELECT max(a.end_datetime), array_agg(a.table_id ORDER BY a.table_id)
    INTO v_old_assign_end, v_current
    FROM public.booking_table_assignments a
   WHERE a.table_booking_id = p_table_booking_id;
  IF v_old_assign_end IS NOT NULL AND v_tb.end_datetime IS NOT NULL AND v_old_assign_end > v_tb.end_datetime THEN
    v_turnaround := v_old_assign_end - v_tb.end_datetime;
  END IF;
  v_occupancy_end := v_booking_end + v_turnaround;

  IF COALESCE(v_tb.is_outside_seating, false) THEN
    v_outside_count    := public.get_setting_int('outside_table_count', 5);
    v_outside_capacity := GREATEST(1, public.get_setting_int('outside_table_capacity', 8));
    v_outside_needed   := GREATEST(1, CEIL(v_tb.party_size::numeric / v_outside_capacity)::integer);
    SELECT COALESCE(SUM(r.tables_reserved), 0)
      INTO v_outside_used
      FROM public.outside_reservations r
      JOIN public.table_bookings tb ON tb.id = r.table_booking_id
     WHERE tb.id <> p_table_booking_id
       AND public.is_booking_live(tb.status, tb.left_at, tb.hold_expires_at, tb.payment_status, v_now)
       AND public.windows_overlap(r.starts_at, r.ends_at, p_start_datetime, v_occupancy_end);
    IF v_outside_used + v_outside_needed > v_outside_count THEN
      RETURN jsonb_build_object('state', 'blocked', 'reason', 'outside_full');
    END IF;
  ELSE
    -- A staff Christmas party above the online Christmas ceiling was seated by
    -- create_table_booking_staff_v06 across tables that are not joined (allow_unjoined, owner decision
    -- of 10 November 2026): no joined set holds it. The same allowance carries to a move, derived the
    -- same way: an accepted booking under a Christmas period (the seasonal check above keeps a move
    -- inside the booking's own period) for more than table_booking_max_party_christmas_online.
    IF v_tb.booking_period_id IS NOT NULL
       AND (v_tb.booking_period_answer IS TRUE OR v_tb.booking_type::text = 'christmas')
       AND v_tb.party_size > public.get_setting_int('table_booking_max_party_christmas_online', 26) THEN
      SELECT p.period_kind INTO v_period_kind FROM public.booking_periods p WHERE p.id = v_tb.booking_period_id;
      IF v_period_kind = 'christmas' THEN
        v_overrides := ROW(false, false, true, false)::public.table_allocation_overrides;
      END IF;
    END IF;

    -- One allocator call answers both questions. The booking's own tables are kept when none of
    -- them is unusable for the new window (this booking left out) and they still seat the party. This
    -- is checked table by table, not by looking for the set among the ranked candidates: the
    -- allocator lists no joined set at all when any single table would do, so a booking on joined
    -- tables would otherwise never find its own set. A walk-in hold bites only on a lone table, as in
    -- the allocator (held tables may be joined). Otherwise the best valid tables.
    WITH c AS (
      SELECT * FROM public.find_table_allocation_candidates(
             p_start_datetime, v_occupancy_end, v_tb.party_size, v_purpose,
             COALESCE(v_tb.high_chair_count, 0), COALESCE(v_tb.requires_accessible_table, false),
             v_current, 'staff', p_table_booking_id, v_overrides, v_now)
    )
    SELECT v_current IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM c
                WHERE c.rank IS NULL
                  AND c.table_ids[1] = ANY (v_current)
                  AND (c.reason_code IN ('table_not_bookable', 'not_accessible', 'no_high_chair_here', 'table_occupied',
                                         'table_communal', 'table_private_block', 'table_blocked')
                       OR (c.reason_code = 'table_held' AND cardinality(v_current) = 1)))
             AND (SELECT COALESCE(sum(t.capacity), 0) FROM public.tables t WHERE t.id = ANY (v_current)) >= v_tb.party_size,
           (SELECT c.table_ids FROM c WHERE c.rank IS NOT NULL AND c.reason_code IS NULL ORDER BY c.rank LIMIT 1),
           (SELECT c.table_names FROM c WHERE c.rank IS NOT NULL AND c.reason_code IS NULL ORDER BY c.rank LIMIT 1)
      INTO v_keep, v_best_ids, v_best_names;

    IF v_keep THEN
      v_new_ids := v_current;
      v_new_names := public.table_names_in_order(v_current);
    ELSIF NOT COALESCE(v_tb.table_pinned, false) OR v_current IS NULL THEN
      v_new_ids := v_best_ids;
      v_new_names := v_best_names;
    END IF;

    IF v_new_ids IS NULL OR cardinality(v_new_ids) = 0 THEN
      RETURN jsonb_build_object('state', 'blocked',
        'reason', CASE WHEN COALESCE(v_tb.table_pinned, false) THEN 'table_unavailable' ELSE 'no_table' END);
    END IF;

    DELETE FROM public.booking_table_assignments
     WHERE table_booking_id = p_table_booking_id
       AND NOT (table_id = ANY (v_new_ids));
    UPDATE public.booking_table_assignments
       SET start_datetime = p_start_datetime, end_datetime = v_occupancy_end
     WHERE table_booking_id = p_table_booking_id;
    INSERT INTO public.booking_table_assignments (table_booking_id, table_id, start_datetime, end_datetime, created_at)
    SELECT p_table_booking_id, t, p_start_datetime, v_occupancy_end, v_now
      FROM unnest(v_new_ids) AS t
     WHERE NOT EXISTS (SELECT 1 FROM public.booking_table_assignments a
                        WHERE a.table_booking_id = p_table_booking_id AND a.table_id = t);
  END IF;

  UPDATE public.table_bookings
     SET booking_date = p_booking_date,
         booking_time = p_booking_time,
         duration_minutes = p_duration_minutes,
         start_datetime = p_start_datetime,
         end_datetime = v_booking_end,
         updated_at = v_now
   WHERE id = p_table_booking_id;

  v_high_chairs := COALESCE(v_tb.high_chair_count, 0);
  IF v_high_chairs > 0 THEN
    v_high_chairs := public.reserve_high_chairs(p_table_booking_id, v_high_chairs, p_start_datetime, v_booking_end);
  END IF;

  RETURN jsonb_build_object(
    'state', 'updated',
    'table_ids', to_jsonb(v_new_ids),
    'table_names', to_jsonb(v_new_names),
    'tables_unjoined', COALESCE((v_overrides).allow_unjoined, false) AND v_new_ids IS NOT NULL
      AND cardinality(v_new_ids) > 1 AND NOT public.tables_are_connected(v_new_ids),
    'tables_changed', v_new_ids IS NOT NULL
      AND (SELECT array_agg(x ORDER BY x) FROM unnest(v_new_ids) x) IS DISTINCT FROM v_current,
    'old_booking_date', v_tb.booking_date,
    'old_booking_time', v_tb.booking_time,
    'old_start_datetime', v_tb.start_datetime,
    'old_end_datetime', v_tb.end_datetime,
    'start_datetime', p_start_datetime,
    'end_datetime', v_booking_end,
    'table_end_datetime', v_occupancy_end,
    'high_chairs_requested', COALESCE(v_tb.high_chair_count, 0),
    'high_chairs_granted', v_high_chairs
  );
END;
$function$;

COMMENT ON FUNCTION public.reschedule_table_booking_v07(uuid, date, time without time zone, integer, timestamptz, boolean, boolean, uuid) IS
  'Moves a table booking to a new date, time or length in one transaction under the table_alloc lock: in-past, last-orders cut-off and kitchen pacing checks when the arrival moves, seasonal period check on a new date, tables kept when each is free or re-picked by the allocator (allow_unjoined for a staff Christmas party above the online ceiling), turnaround gap carried, high chairs re-granted.';

CREATE OR REPLACE FUNCTION public.create_table_booking_staff_v07(
  p_customer_id uuid, p_booking_date date, p_booking_time time without time zone, p_party_size integer,
  p_booking_purpose text DEFAULT 'food'::text, p_notes text DEFAULT NULL::text, p_sunday_lunch boolean DEFAULT false,
  p_source text DEFAULT 'admin'::text, p_bypass_cutoff boolean DEFAULT false, p_deposit_waived boolean DEFAULT false,
  p_bypass_pacing boolean DEFAULT false, p_high_chair_count integer DEFAULT 0, p_outside_seating boolean DEFAULT false,
  p_requires_accessible_table boolean DEFAULT false, p_channel text DEFAULT 'staff'::text, p_pin boolean DEFAULT false,
  p_overrides table_allocation_overrides DEFAULT NULL::table_allocation_overrides, p_actor_id uuid DEFAULT NULL::uuid,
  p_booking_period_id uuid DEFAULT NULL::uuid, p_booking_period_answer boolean DEFAULT NULL::boolean,
  p_preferred_table_ids uuid[] DEFAULT NULL::uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_result jsonb;
  v_id uuid;
  v_preferred uuid[];
  v_current uuid[];
  v_start timestamptz;
  v_end timestamptz;
  v_ids uuid[];
  v_names text[];
BEGIN
  v_result := public.create_table_booking_staff_v06(
    p_customer_id, p_booking_date, p_booking_time, p_party_size, p_booking_purpose, p_notes, p_sunday_lunch,
    p_source, p_bypass_cutoff, p_deposit_waived, p_bypass_pacing, p_high_chair_count, p_outside_seating,
    p_requires_accessible_table, p_channel, p_pin, p_overrides, p_actor_id, p_booking_period_id,
    p_booking_period_answer);

  IF p_preferred_table_ids IS NULL OR cardinality(p_preferred_table_ids) = 0 THEN
    RETURN v_result;
  END IF;
  -- A refusal, or an outside booking (it holds no indoor table): nothing to put on the lane.
  IF COALESCE(v_result ->> 'state', '') NOT IN ('confirmed', 'pending_payment')
     OR COALESCE((v_result ->> 'is_outside_seating')::boolean, false) THEN
    RETURN v_result || jsonb_build_object('preferred_tables_applied', false);
  END IF;

  v_id := (v_result ->> 'table_booking_id')::uuid;
  v_preferred := ARRAY(SELECT DISTINCT x FROM unnest(p_preferred_table_ids) x ORDER BY x);

  -- Still inside the table_alloc lock core took: it is held to the end of this transaction.
  SELECT array_agg(a.table_id ORDER BY a.table_id), min(a.start_datetime), max(a.end_datetime)
    INTO v_current, v_start, v_end
    FROM public.booking_table_assignments a
   WHERE a.table_booking_id = v_id;

  IF v_current = v_preferred THEN
    UPDATE public.table_bookings SET table_pinned = true WHERE id = v_id;
    RETURN v_result || jsonb_build_object('preferred_tables_applied', true);
  END IF;

  SELECT c.table_ids, c.table_names
    INTO v_ids, v_names
    FROM public.find_table_allocation_candidates(
           v_start, v_end, p_party_size,
           CASE WHEN lower(trim(coalesce(p_booking_purpose, 'food'))) = 'drinks' THEN 'drinks' ELSE 'food' END,
           COALESCE((v_result ->> 'high_chairs_granted')::integer, 0), COALESCE(p_requires_accessible_table, false),
           v_preferred, COALESCE(NULLIF(p_channel, 'online'), 'staff'), v_id, p_overrides, now()) c
   WHERE c.rank IS NOT NULL AND c.reason_code IS NULL
     AND (SELECT array_agg(x ORDER BY x) FROM unnest(c.table_ids) x) = v_preferred
   LIMIT 1;

  IF v_ids IS NULL THEN
    RETURN v_result || jsonb_build_object('preferred_tables_applied', false);
  END IF;

  DELETE FROM public.booking_table_assignments WHERE table_booking_id = v_id AND NOT (table_id = ANY (v_ids));
  INSERT INTO public.booking_table_assignments (table_booking_id, table_id, start_datetime, end_datetime, created_at)
  SELECT v_id, t, v_start, v_end, now()
    FROM unnest(v_ids) AS t
   WHERE NOT EXISTS (SELECT 1 FROM public.booking_table_assignments a WHERE a.table_booking_id = v_id AND a.table_id = t);
  -- A staff choice of table pins the booking, as a staff move does (pinAfterStaffMove).
  UPDATE public.table_bookings SET table_pinned = true WHERE id = v_id;

  RETURN v_result || jsonb_build_object(
    'preferred_tables_applied', true,
    'table_id', v_ids[1],
    'table_ids', to_jsonb(v_ids),
    'table_name', array_to_string(v_names, ' + '),
    'table_names', to_jsonb(v_names),
    'tables_joined', cardinality(v_ids) > 1);
END;
$function$;

COMMENT ON FUNCTION public.create_table_booking_staff_v07 IS
  'create_table_booking_staff_v06 plus p_preferred_table_ids: puts the new booking on the staff-chosen tables in the same transaction when they are a valid free allocation, and pins it. preferred_tables_applied says whether it did.';

CREATE OR REPLACE FUNCTION public.assign_walk_in_tables_v01(
  p_table_booking_id uuid,
  p_start_datetime timestamptz,
  p_end_datetime timestamptz,
  p_party_size integer,
  p_purpose text DEFAULT 'food'::text,
  p_high_chair_count integer DEFAULT 0,
  p_requires_accessible_table boolean DEFAULT false,
  p_preferred_table_ids uuid[] DEFAULT NULL::uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_preferred uuid[];
  v_ids uuid[];
  v_names text[];
BEGIN
  IF p_table_booking_id IS NULL OR p_start_datetime IS NULL OR p_end_datetime IS NULL OR p_end_datetime <= p_start_datetime THEN
    RETURN jsonb_build_object('state', 'blocked', 'reason', 'invalid_window');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('table_alloc'));

  IF EXISTS (SELECT 1 FROM public.booking_table_assignments WHERE table_booking_id = p_table_booking_id) THEN
    RETURN jsonb_build_object('state', 'blocked', 'reason', 'already_assigned');
  END IF;

  IF p_preferred_table_ids IS NOT NULL AND cardinality(p_preferred_table_ids) > 0 THEN
    v_preferred := ARRAY(SELECT DISTINCT x FROM unnest(p_preferred_table_ids) x ORDER BY x);
  END IF;

  -- Channel 'walkin': online holds and minimum party sizes do not apply to a guest at the bar, but live
  -- bookings, private hires, communal event seats, maintenance and accessibility do.
  SELECT c.table_ids, c.table_names
    INTO v_ids, v_names
    FROM public.find_table_allocation_candidates(
           p_start_datetime, p_end_datetime, GREATEST(1, COALESCE(p_party_size, 1)),
           CASE WHEN p_purpose = 'drinks' THEN 'drinks' ELSE 'food' END,
           COALESCE(p_high_chair_count, 0), COALESCE(p_requires_accessible_table, false),
           v_preferred, 'walkin', p_table_booking_id, NULL, now()) c
   WHERE c.rank IS NOT NULL AND c.reason_code IS NULL
   ORDER BY CASE WHEN v_preferred IS NOT NULL
                  AND (SELECT array_agg(x ORDER BY x) FROM unnest(c.table_ids) x) = v_preferred THEN 0 ELSE 1 END,
            c.rank
   LIMIT 1;

  IF v_ids IS NULL OR cardinality(v_ids) = 0 THEN
    RETURN jsonb_build_object('state', 'blocked', 'reason', 'no_table');
  END IF;

  INSERT INTO public.booking_table_assignments (table_booking_id, table_id, start_datetime, end_datetime, created_at)
  SELECT p_table_booking_id, t, p_start_datetime, p_end_datetime, now() FROM unnest(v_ids) AS t;

  RETURN jsonb_build_object(
    'state', 'assigned',
    'table_ids', to_jsonb(v_ids),
    'table_names', to_jsonb(v_names),
    'preferred_tables_applied', v_preferred IS NOT NULL
      AND (SELECT array_agg(x ORDER BY x) FROM unnest(v_ids) x) = v_preferred);
END;
$function$;

COMMENT ON FUNCTION public.assign_walk_in_tables_v01 IS
  'Picks and writes the table assignments for a walk-in or management override booking under the table_alloc lock, preferring the caller''s tables.';

REVOKE ALL ON FUNCTION public.reschedule_table_booking_v07(uuid, date, time without time zone, integer, timestamptz, boolean, boolean, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reschedule_table_booking_v07(uuid, date, time without time zone, integer, timestamptz, boolean, boolean, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.create_table_booking_staff_v07(uuid, date, time without time zone, integer, text, text, boolean, text, boolean, boolean, boolean, integer, boolean, boolean, text, boolean, table_allocation_overrides, uuid, uuid, boolean, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_table_booking_staff_v07(uuid, date, time without time zone, integer, text, text, boolean, text, boolean, boolean, boolean, integer, boolean, boolean, text, boolean, table_allocation_overrides, uuid, uuid, boolean, uuid[]) TO service_role;
REVOKE ALL ON FUNCTION public.assign_walk_in_tables_v01(uuid, timestamptz, timestamptz, integer, text, integer, boolean, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assign_walk_in_tables_v01(uuid, timestamptz, timestamptz, integer, text, integer, boolean, uuid[]) TO service_role;

COMMIT;
