-- Payroll stays locked once it has gone to the accountant (December 2026).
--
-- A pay-affecting change after approval used to delete the month's approval, even when the
-- payroll had already been emailed, so the record of what the accountant was sent vanished
-- and nobody was told the figures had moved. Manager edits on the payroll screen are now
-- refused for a sent month until someone reopens it. A kiosk clock-in or clock-out, or the
-- overnight auto-close, cannot be refused (staff must be able to clock), so for those the
-- sent approval is kept and this column records when the figures first changed after the
-- send. The payroll screen then shows "Changed since sent: reopen and resend".
--
-- Additive and nullable: existing rows read NULL (not stale) and nothing else changes.
-- No new table, view or function, so the anon surface is unchanged.

ALTER TABLE public.payroll_month_approvals
  ADD COLUMN IF NOT EXISTS stale_since timestamptz;

COMMENT ON COLUMN public.payroll_month_approvals.stale_since IS
  'When pay for this month first changed after the payroll email was sent (kiosk clock event, auto-close, rota change). NULL: unchanged since sent. Cleared by reopening the month.';
