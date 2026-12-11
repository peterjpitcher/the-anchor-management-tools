-- Drop the three retired booking backup tables.
--
-- They were kept for 30 days from 27 October 2026 as the rollback for release 28 of the customer
-- bookings review (migrations 20261027232433_drop_customer_booking_counters.sql and
-- 20261027232614_retire_old_booking_rows.sql). Peter approved dropping them on 29 October 2026.
-- retired_pending_bookings_20261027 holds customer phone numbers, which is the main reason to
-- remove it. Nothing in the app, the scripts or the database reads them (checked 11 December 2026).
-- After this, rollback of release 28 is no longer possible.
DROP TABLE IF EXISTS public.retired_pending_bookings_20261027;
DROP TABLE IF EXISTS public.retired_row_values_20261027;
DROP TABLE IF EXISTS public.retired_customer_booking_counters_20261027;
