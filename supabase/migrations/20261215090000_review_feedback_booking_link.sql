-- Ties private feedback to the booking whose review request prompted it, so the owner knows which
-- visit (and so which shift) a comment is about. Additive: existing rows keep NULLs.
--
-- booking_match says how sure the link is:
--   'link'   the guest came from that booking's own review link
--   'likely' matched afterwards by timing, for feedback sent before this existed

ALTER TABLE public.review_feedback
  ADD COLUMN table_booking_id uuid REFERENCES public.table_bookings(id) ON DELETE SET NULL,
  ADD COLUMN event_booking_id uuid REFERENCES public.bookings(id) ON DELETE SET NULL,
  ADD COLUMN private_booking_id uuid REFERENCES public.private_bookings(id) ON DELETE SET NULL,
  ADD COLUMN booking_match text CHECK (booking_match IN ('link', 'likely'));

CREATE INDEX review_feedback_table_booking_id_idx ON public.review_feedback (table_booking_id);
CREATE INDEX review_feedback_event_booking_id_idx ON public.review_feedback (event_booking_id);
CREATE INDEX review_feedback_private_booking_id_idx ON public.review_feedback (private_booking_id);
