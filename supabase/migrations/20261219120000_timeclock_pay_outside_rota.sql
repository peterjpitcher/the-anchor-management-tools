-- Pay sticks to rota times (owner decision, 19 December 2026).
--
-- Payroll now pays a worked session only inside its rota shift's times, capped at the
-- rota's paid hours, so an early clock-in, a late clock-out or an unpaid break taken
-- without clocking out is not paid. A manager who agrees the extra time ticks
-- "Pay time outside rota hours" on the payroll screen, which sets this flag, and the
-- session is then paid as clocked.
--
-- Additive, with a default, so existing rows read false and nothing else changes.

ALTER TABLE public.timeclock_sessions
  ADD COLUMN IF NOT EXISTS pay_outside_rota boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.timeclock_sessions.pay_outside_rota IS
  'A manager agreed to pay clocked time outside the rota shift (early start, late finish, break). False: pay is held to the rota times.';
