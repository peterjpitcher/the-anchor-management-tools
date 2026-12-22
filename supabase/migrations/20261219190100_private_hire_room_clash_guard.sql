-- Private hire rooms: refuse a double booking in the database, not only in the app.
--
-- Bookings review, 19 December 2026: the room clash check runs in the app
-- (findBookingConflicts, then the write), so two saves that race can both pass the check and
-- both book the same room. This adds the same check at the write, serialised by an advisory
-- lock, so the second save fails instead.
--
-- The lock: one transaction-scoped advisory lock per London calendar date the hire's occupied
-- window touches (set-up day to clear-down), taken in date order so two saves can never wait on
-- each other. Not per room as well: a whole-venue space (blocks_all_spaces) clashes with every
-- room, so two saves for different rooms on the same night can still clash and must share a
-- lock. Two hires that clash always share at least one date, so they always share a lock.
-- Private hire saves are a handful a day, so a per-date lock costs nothing in practice.
--
-- When it runs:
--   * a room line (private_booking_items, item_type 'space') is added, or its room or booking
--     changes;
--   * a booking with rooms has its date, times, set-up or clear-down changed, its date stops
--     being "to be confirmed", or it is reinstated from cancelled or completed.
-- Deliberately NOT on a status, hold or deposit change otherwise (draft to confirmed, a paid
-- deposit, an expiring hold): those paths record money (the PayPal webhook and sweep) and must
-- never fail on a clash that already existed. The app checks those itself and leaves the booking
-- a draft (conflicts.ts).
--
-- The error is SQLSTATE 23P01 (exclusion_violation) with a message staff can read; the app passes
-- it through as it does its own clash message (mutations.ts, roomClashMessage).
--
-- Draft, NOT APPLIED. Apply through prod-migrate with Peter's approval. Validate first inside
-- BEGIN ... ROLLBACK: add a room to a hire on a night another live hire holds that room, and
-- expect 23P01; then add a different, non-whole-venue room and expect success.

CREATE OR REPLACE FUNCTION public.assert_private_hire_rooms_free(p_booking_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_booking record;
  v_win_start timestamptz;
  v_win_end timestamptz;
  v_day date;
  v_clash record;
BEGIN
  SELECT pb.id, pb.status, pb.event_date, pb.start_time, pb.end_time, pb.end_time_next_day,
         pb.setup_date, pb.setup_time, pb.cleardown_time, pb.deposit_paid_date, pb.hold_expiry,
         pb.date_tbd
    INTO v_booking
    FROM public.private_bookings pb
   WHERE pb.id = p_booking_id;

  IF NOT FOUND
     OR v_booking.event_date IS NULL
     OR COALESCE(v_booking.date_tbd, false)
     OR NOT public.private_booking_occupies_space(
          v_booking.status, v_booking.deposit_paid_date, v_booking.hold_expiry, v_booking.date_tbd) THEN
    RETURN;
  END IF;

  -- No room on the booking, nothing to hold.
  IF NOT EXISTS (
    SELECT 1 FROM public.private_booking_items i
     WHERE i.booking_id = p_booking_id AND i.item_type = 'space' AND i.space_id IS NOT NULL
  ) THEN
    RETURN;
  END IF;

  SELECT w.occupied_from, w.occupied_until
    INTO v_win_start, v_win_end
    FROM public.private_booking_occupied_window(
      v_booking.event_date, v_booking.start_time, v_booking.end_time, v_booking.end_time_next_day,
      v_booking.setup_date, v_booking.setup_time, v_booking.cleardown_time) w;

  IF v_win_start IS NULL OR v_win_end IS NULL THEN
    RETURN;
  END IF;

  -- One lock per London date the window touches, in date order (see the header).
  FOR v_day IN
    SELECT d::date
      FROM generate_series(
        (v_win_start AT TIME ZONE 'Europe/London')::date,
        (v_win_end AT TIME ZONE 'Europe/London')::date,
        interval '1 day') AS d
     ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('private_hire_rooms:' || v_day::text, 0));
  END LOOP;

  -- The same clash rule as get_private_booking_conflicts, against what is committed now that the
  -- lock is held (each statement here takes a fresh snapshot under READ COMMITTED).
  SELECT vs_other.name AS space_name, pb.customer_name, pb.status
    INTO v_clash
    FROM public.private_bookings pb
    CROSS JOIN LATERAL public.private_booking_occupied_window(
      pb.event_date, pb.start_time, pb.end_time, pb.end_time_next_day,
      pb.setup_date, pb.setup_time, pb.cleardown_time) w
    JOIN public.private_booking_items oi
      ON oi.booking_id = pb.id AND oi.item_type = 'space' AND oi.space_id IS NOT NULL
    JOIN public.venue_spaces vs_other ON vs_other.id = oi.space_id
    JOIN public.private_booking_items mi
      ON mi.booking_id = p_booking_id AND mi.item_type = 'space' AND mi.space_id IS NOT NULL
    JOIN public.venue_spaces vs_mine ON vs_mine.id = mi.space_id
   WHERE pb.id <> p_booking_id
     AND pb.event_date IS NOT NULL
     AND COALESCE(pb.date_tbd, false) = false
     AND public.private_booking_occupies_space(pb.status, pb.deposit_paid_date, pb.hold_expiry, pb.date_tbd)
     AND pb.event_date >= (v_win_start AT TIME ZONE 'Europe/London')::date - 2
     AND COALESCE(pb.setup_date, pb.event_date) <= (v_win_end AT TIME ZONE 'Europe/London')::date + 1
     AND w.occupied_from < v_win_end
     AND w.occupied_until > v_win_start
     AND (vs_other.blocks_all_spaces OR vs_mine.blocks_all_spaces OR oi.space_id = mi.space_id)
   LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Space conflict: % is held by % (%) at the same time, including time to set up and clear down. Refresh the booking and choose another room or time.',
      v_clash.space_name, COALESCE(NULLIF(btrim(v_clash.customer_name), ''), 'another booking'), v_clash.status
      USING ERRCODE = '23P01';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.assert_private_hire_rooms_free(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_private_hire_rooms_free(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.private_booking_items_room_clash_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
BEGIN
  IF NEW.item_type = 'space' AND NEW.space_id IS NOT NULL THEN
    IF TG_OP = 'INSERT'
       OR OLD.item_type IS DISTINCT FROM NEW.item_type
       OR OLD.space_id IS DISTINCT FROM NEW.space_id
       OR OLD.booking_id IS DISTINCT FROM NEW.booking_id THEN
      PERFORM public.assert_private_hire_rooms_free(NEW.booking_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.private_booking_items_room_clash_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS private_booking_items_room_clash_guard ON public.private_booking_items;
CREATE CONSTRAINT TRIGGER private_booking_items_room_clash_guard
  AFTER INSERT OR UPDATE OF item_type, space_id, booking_id ON public.private_booking_items
  NOT DEFERRABLE
  FOR EACH ROW
  EXECUTE FUNCTION public.private_booking_items_room_clash_guard();

CREATE OR REPLACE FUNCTION public.private_bookings_room_clash_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
BEGIN
  IF OLD.event_date IS DISTINCT FROM NEW.event_date
     OR OLD.start_time IS DISTINCT FROM NEW.start_time
     OR OLD.end_time IS DISTINCT FROM NEW.end_time
     OR OLD.end_time_next_day IS DISTINCT FROM NEW.end_time_next_day
     OR OLD.setup_date IS DISTINCT FROM NEW.setup_date
     OR OLD.setup_time IS DISTINCT FROM NEW.setup_time
     OR OLD.cleardown_time IS DISTINCT FROM NEW.cleardown_time
     OR (COALESCE(OLD.date_tbd, false) AND NOT COALESCE(NEW.date_tbd, false))
     OR (OLD.status IN ('cancelled', 'completed') AND NEW.status IN ('draft', 'confirmed')) THEN
    PERFORM public.assert_private_hire_rooms_free(NEW.id);
  END IF;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.private_bookings_room_clash_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS private_bookings_room_clash_guard ON public.private_bookings;
CREATE CONSTRAINT TRIGGER private_bookings_room_clash_guard
  AFTER UPDATE OF event_date, start_time, end_time, end_time_next_day, setup_date, setup_time,
    cleardown_time, date_tbd, status ON public.private_bookings
  NOT DEFERRABLE
  FOR EACH ROW
  EXECUTE FUNCTION public.private_bookings_room_clash_guard();
