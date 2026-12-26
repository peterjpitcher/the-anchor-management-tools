-- Confirm a PayPal deposit that arrived after its table booking's hold ran out, only if the booking's
-- tables are still free, in one transaction (bookings review follow-up, Peter 26 December 2026).
--
-- A lapsed, unpaid hold stops holding its tables (public.is_booking_live), so another booking can take
-- them while the guest is still in PayPal. The app checked the tables and then wrote the confirmation as
-- two steps, so a booking written in between could leave both confirmed on the same table.
--
-- This function locks the booking row, then the booking's tables in the same way the assignment trigger
-- does (enforce_booking_table_assignment_integrity_v05 takes FOR UPDATE on public.tables for the table it
-- writes). Any other transaction writing an assignment on one of those tables holds that lock until it
-- commits, so the check below sees every committed assignment and nothing can slip in before this commits.
-- After it commits the booking is live again, so a later assignment on those tables is refused by the
-- trigger as an overlap.
--
-- Answers:
--   confirmed         the booking is now confirmed and paid (same fields as buildPayPalDepositCompletedUpdate)
--   tables_taken      another live booking, a private hire or communal event seats now hold one of its tables
--   tables_unknown    an outside booking: its places are counted in outside_reservations, not tied to a
--                     table, so this cannot tell; never confirmed here
--   already_recorded  a capture is already on the booking
--   order_mismatch    the booking no longer holds this PayPal order (staff recorded cash or waived the
--                     deposit meanwhile, which clears it); never confirmed over that settlement
--   closed            cancelled, no-show or completed
--   not_found         no such booking
-- Nothing is written unless the answer is confirmed. The caller records the money for a person to review.

BEGIN;

CREATE OR REPLACE FUNCTION public.confirm_paid_lapsed_table_hold_v01(
  p_booking_id  uuid,
  p_order_id    text,
  p_capture_id  text,
  p_amount      numeric,
  p_captured_at timestamptz DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_booking  record;
  v_at       timestamptz := COALESCE(p_captured_at, now());
BEGIN
  IF p_booking_id IS NULL OR p_order_id IS NULL OR btrim(p_order_id) = '' OR p_capture_id IS NULL
     OR btrim(p_capture_id) = '' OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'confirm_paid_lapsed_table_hold_invalid_arguments' USING ERRCODE = '22023';
  END IF;

  SELECT tb.id, tb.status, tb.paypal_deposit_order_id, tb.paypal_deposit_capture_id, tb.is_outside_seating
    INTO v_booking
    FROM public.table_bookings tb
   WHERE tb.id = p_booking_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF v_booking.paypal_deposit_capture_id IS NOT NULL THEN
    RETURN 'already_recorded';
  END IF;
  IF v_booking.status::text IN ('cancelled', 'no_show', 'completed') THEN
    RETURN 'closed';
  END IF;
  IF v_booking.paypal_deposit_order_id IS DISTINCT FROM p_order_id THEN
    RETURN 'order_mismatch';
  END IF;
  IF COALESCE(v_booking.is_outside_seating, false) THEN
    RETURN 'tables_unknown';
  END IF;

  -- The same lock the assignment trigger takes, in a fixed order so two of these cannot deadlock.
  PERFORM 1
    FROM public.tables t
   WHERE t.id IN (SELECT bta.table_id FROM public.booking_table_assignments bta WHERE bta.table_booking_id = p_booking_id)
   ORDER BY t.id
     FOR UPDATE OF t;

  IF EXISTS (
    SELECT 1
      FROM public.booking_table_assignments mine
      JOIN public.booking_table_assignments other
        ON other.table_id = mine.table_id
       AND other.table_booking_id <> mine.table_booking_id
       AND other.start_datetime < mine.end_datetime
       AND other.end_datetime > mine.start_datetime
      JOIN public.table_bookings tb ON tb.id = other.table_booking_id
     WHERE mine.table_booking_id = p_booking_id
       AND public.is_booking_live(tb.status, tb.left_at, tb.hold_expires_at, tb.payment_status)
  ) OR EXISTS (
    SELECT 1
      FROM public.booking_table_assignments mine
     WHERE mine.table_booking_id = p_booking_id
       AND public.is_table_blocked_by_private_booking_v05(mine.table_id, mine.start_datetime, mine.end_datetime, NULL)
  ) OR EXISTS (
    SELECT 1
      FROM public.booking_table_assignments mine
      JOIN public.event_communal_seat_allocations ecsa
        ON ecsa.table_id = mine.table_id
       AND ecsa.start_datetime < mine.end_datetime
       AND ecsa.end_datetime > mine.start_datetime
      JOIN public.bookings b ON b.id = ecsa.event_booking_id
     WHERE mine.table_booking_id = p_booking_id
       AND public.is_active_event_booking_for_capacity_v01(b.status, b.hold_expires_at)
  ) THEN
    RETURN 'tables_taken';
  END IF;

  UPDATE public.table_bookings
     SET payment_status = 'completed',
         status = 'confirmed',
         payment_method = 'paypal',
         paypal_deposit_capture_id = p_capture_id,
         deposit_amount_locked = p_amount,
         card_capture_completed_at = v_at,
         confirmed_at = v_at,
         hold_expires_at = NULL
   WHERE id = p_booking_id;

  RETURN 'confirmed';
END;
$function$;

COMMENT ON FUNCTION public.confirm_paid_lapsed_table_hold_v01(uuid, text, text, numeric, timestamptz) IS
  'Confirms a PayPal deposit paid after its hold lapsed only while its tables are still free, under the same table row locks as the assignment trigger. Writes nothing unless it answers confirmed.';

REVOKE ALL ON FUNCTION public.confirm_paid_lapsed_table_hold_v01(uuid, text, text, numeric, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_paid_lapsed_table_hold_v01(uuid, text, text, numeric, timestamptz) TO service_role;

COMMIT;
