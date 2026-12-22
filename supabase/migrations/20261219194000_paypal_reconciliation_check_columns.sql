-- Bookings review, 19 December 2026: the PayPal deposit sweeps re-checked the same orders forever.
--
--   table_bookings.paypal_deposit_checked_at        when a sweep last asked PayPal about the stored
--                                                   deposit order. The table deposit sweep visits
--                                                   oldest first and stamps each visit, so stuck rows
--                                                   cannot starve new ones.
--   table_bookings.paypal_deposit_order_closed_at   set when PayPal says the stored order can never
--                                                   be paid (unknown to PayPal, or VOIDED). The sweep
--                                                   stops asking about it. The order id itself is
--                                                   kept: it is the only trail to the order.
--   private_bookings.paypal_reconciliation_last_checked_at
--                                                   the same visit stamp for the private hire sweep,
--                                                   which took twenty rows in no order.
--
-- All nullable with no default, so no existing row is rewritten and every booking reads "never
-- checked", which puts them first in the next run. They inherit the tables' existing grants, as
-- every other column does; only the service role reads and writes them. No view selects them.
--
-- The deposit sweep selects these columns, so this must be applied before the code that reads them
-- is deployed.
--
-- Rollback:
--   DROP INDEX IF EXISTS public.table_bookings_paypal_deposit_check_idx;
--   ALTER TABLE public.table_bookings DROP COLUMN IF EXISTS paypal_deposit_checked_at,
--     DROP COLUMN IF EXISTS paypal_deposit_order_closed_at;
--   ALTER TABLE public.private_bookings DROP COLUMN IF EXISTS paypal_reconciliation_last_checked_at;

ALTER TABLE public.table_bookings
  ADD COLUMN IF NOT EXISTS paypal_deposit_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS paypal_deposit_order_closed_at timestamptz;

COMMENT ON COLUMN public.table_bookings.paypal_deposit_checked_at IS
  'When the PayPal deposit sweep last asked PayPal about paypal_deposit_order_id. Oldest first.';
COMMENT ON COLUMN public.table_bookings.paypal_deposit_order_closed_at IS
  'Set when PayPal says the stored deposit order can never be paid (not found or VOIDED); the sweep then skips it.';

ALTER TABLE public.private_bookings
  ADD COLUMN IF NOT EXISTS paypal_reconciliation_last_checked_at timestamptz;

COMMENT ON COLUMN public.private_bookings.paypal_reconciliation_last_checked_at IS
  'When the private hire PayPal deposit sweep last visited this booking. Oldest first.';

-- The deposit sweep's candidates: an order, no capture, not known closed.
CREATE INDEX IF NOT EXISTS table_bookings_paypal_deposit_check_idx
  ON public.table_bookings (paypal_deposit_checked_at NULLS FIRST)
  WHERE paypal_deposit_order_id IS NOT NULL
    AND paypal_deposit_capture_id IS NULL
    AND paypal_deposit_order_closed_at IS NULL;
