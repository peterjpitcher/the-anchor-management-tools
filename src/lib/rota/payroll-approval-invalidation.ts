import type { createAdminClient } from '@/lib/supabase/admin';
import { formatDateInLondon } from '@/lib/dateUtils';
import { reportWriteError, settleWrite } from '@/lib/supabase/settle-write';

type AdminClient = ReturnType<typeof createAdminClient>;

/** Said wherever a manager tries to change pay for a month whose payroll has been emailed. */
export const PAYROLL_SENT_LOCK_MESSAGE = 'This month was sent to the accountant. Reopen it first.';

/**
 * Clears (or, once emailed, marks stale) one month's payroll approval after a pay-affecting
 * change.
 *
 * - Not yet emailed: the approval is deleted, so the next payroll read recomputes from the
 *   changed figures instead of showing a stale snapshot.
 * - Already emailed: the approval is KEPT, because it is the record of what the accountant was
 *   sent, and stale_since is set (once) so the payroll screen shows "Changed since sent: reopen
 *   and resend". Only changes that cannot be refused reach this branch: a kiosk clock event,
 *   the overnight auto-close, or an edit from another screen. Manager edits on the payroll
 *   screen are refused first with PAYROLL_SENT_LOCK_MESSAGE.
 *
 * The delete carries its own condition on email_sent_at, so an email being sent at the same
 * moment cannot lose its approval.
 */
export async function clearOrMarkStalePayrollApproval(
  client: AdminClient,
  year: number,
  month: number,
  ids?: Record<string, string | number | boolean | null | undefined>,
): Promise<boolean> {
  const where = { year, month, ...ids };
  const deleted = await settleWrite(
    client
      .from('payroll_month_approvals')
      .delete()
      .eq('year', year)
      .eq('month', month)
      .is('email_sent_at', null),
    { table: 'payroll_month_approvals', what: 'Clearing the payroll approval', ids: where },
  );
  if (!deleted) return false;

  // Anything left is a sent approval (or none at all).
  const { data: sent, error: sentError } = await client
    .from('payroll_month_approvals')
    .select('id, email_sent_at, stale_since')
    .eq('year', year)
    .eq('month', month)
    .maybeSingle();
  if (sentError) {
    reportWriteError(sentError, {
      table: 'payroll_month_approvals',
      what: 'Checking for a sent payroll approval',
      ids: where,
      note: 'a sent month may not be marked as changed',
    });
    return false;
  }
  if (!sent?.email_sent_at || sent.stale_since) return true;

  return settleWrite(
    client
      .from('payroll_month_approvals')
      .update({ stale_since: new Date().toISOString() })
      .eq('id', sent.id)
      .is('stale_since', null),
    { table: 'payroll_month_approvals', what: 'Marking the sent payroll as changed', ids: where },
  );
}

/**
 * Clears, or marks stale once emailed, every payroll month-approval whose pay period covers
 * `workDate` (see clearOrMarkStalePayrollApproval).
 *
 * Shared by the paths that change pay from outside the payroll screen: a shift edit (rota.ts),
 * a clock event or manager session edit (timeclock.ts, clock-core.ts) and the overnight
 * auto-close (api/cron/rota-auto-close).
 *
 * Returns true when every covering approval was handled, or none existed. Returns false when
 * the pay period lookup failed (nobody knows which approvals cover the date, so none were
 * touched) or any write was refused. Both are already logged at error level; the caller decides
 * how the person or the owner hears about it.
 */
export async function clearPayrollApprovalsForDate(
  client: AdminClient,
  workDate: string,
  ids?: Record<string, string | number | boolean | null | undefined>,
): Promise<boolean> {
  const { data: periods, error } = await client
    .from('payroll_periods')
    .select('year, month')
    .lte('period_start', workDate)
    .gte('period_end', workDate);

  if (error) {
    reportWriteError(error, {
      table: 'payroll_periods',
      what: 'Finding the pay periods whose approval must be cleared',
      ids: { workDate, ...ids },
      note: 'no payroll approval was cleared',
    });
    return false;
  }

  if (!periods?.length) return true;

  const results = await Promise.all(
    periods.map(period => clearOrMarkStalePayrollApproval(client, period.year, period.month, { workDate, ...ids })),
  );

  return results.every(Boolean);
}

/**
 * PAYROLL_SENT_LOCK_MESSAGE when the payroll covering `workDate` has been emailed to the
 * accountant, otherwise null. A manager edit that changes pay for that date (from the
 * timeclock or rota screens) should call this first and refuse with the message, rather than
 * leave the sent month marked as changed. A failed lookup returns null: the edit then goes
 * ahead and clearPayrollApprovalsForDate still marks a sent month stale.
 */
export async function sentPayrollLockForDate(client: AdminClient, workDate: string): Promise<string | null> {
  const { data: periods, error } = await client
    .from('payroll_periods')
    .select('year, month')
    .lte('period_start', workDate)
    .gte('period_end', workDate);
  if (error || !periods?.length) return null;

  for (const period of periods) {
    const { data, error: approvalError } = await client
      .from('payroll_month_approvals')
      .select('email_sent_at')
      .eq('year', period.year)
      .eq('month', period.month)
      .maybeSingle();
    if (!approvalError && data?.email_sent_at) return PAYROLL_SENT_LOCK_MESSAGE;
  }
  return null;
}

type ShiftPayFields = {
  shift_date?: unknown;
  start_time?: unknown;
  end_time?: unknown;
  unpaid_break_minutes?: unknown;
  is_overnight?: unknown;
  status?: unknown;
  employee_id?: unknown;
};

/**
 * True when a rota shift edit changes what payroll pays: its times, break, overnight flag,
 * date, employee, or status (cancelled or couldn't work). Payroll holds pay to the rota times,
 * so each of these moves the month's figures and the approval must be cleared.
 */
export function shiftEditAffectsPay(before: ShiftPayFields, after: ShiftPayFields): boolean {
  const hhmm = (value: unknown) => (value == null ? null : String(value).slice(0, 5));
  return (
    hhmm(before.start_time) !== hhmm(after.start_time) ||
    hhmm(before.end_time) !== hhmm(after.end_time) ||
    Number(before.unpaid_break_minutes ?? 0) !== Number(after.unpaid_break_minutes ?? 0) ||
    Boolean(before.is_overnight) !== Boolean(after.is_overnight) ||
    (before.shift_date ?? null) !== (after.shift_date ?? null) ||
    (before.employee_id ?? null) !== (after.employee_id ?? null) ||
    (before.status ?? null) !== (after.status ?? null)
  );
}

/**
 * The warning for a manager change that saved while the payroll approval covering its date could
 * not be cleared. It says the change stands, so nobody repeats it believing it was lost.
 */
export function payrollApprovalNotClearedWarning(saved: string, workDate: string): string {
  const dateLabel = formatDateInLondon(`${workDate}T12:00:00Z`, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  return `${saved}, but the payroll approval covering ${dateLabel} could not be cleared, so the approved payroll figures are now out of date. Please re-approve payroll for that month, or tell the developer if this keeps happening.`;
}
