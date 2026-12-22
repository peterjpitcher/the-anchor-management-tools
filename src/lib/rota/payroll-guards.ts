import type { PayrollRow } from './excel-export'
import {
  PAYROLL_NO_CLOCK_IN_FLAG,
  PAYROLL_NOT_CHECKED_FLAG,
  PAYROLL_OPEN_FLAG,
  parsePayrollFlags,
} from './payroll-flags'

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function validatePayrollPeriodRange(periodStart: string, periodEnd: string): string | null {
  if (!ISO_DATE_RE.test(periodStart) || !ISO_DATE_RE.test(periodEnd)) {
    return 'Payroll period dates must be valid YYYY-MM-DD dates'
  }

  if (periodEnd < periodStart) {
    return 'Payroll period end date must be on or after the start date'
  }

  return null
}

/** A payroll month from a URL or a client call: whole numbers, month 1 to 12, a sane year. */
export function isValidPayrollMonth(year: unknown, month: unknown): year is number {
  return (
    typeof year === 'number' && Number.isInteger(year) && year >= 2000 && year <= 2100 &&
    typeof month === 'number' && Number.isInteger(month) && month >= 1 && month <= 12
  );
}

/**
 * The payroll month named by the page's ?year=&month= query, or null when it is missing or not
 * a real month (month=13 used to reach the database and crash the page).
 */
export function parsePayrollMonthParams(params: { year?: string; month?: string }): { year: number; month: number } | null {
  if (!params.year || !params.month) return null;
  if (!/^\d{4}$/.test(params.year) || !/^\d{1,2}$/.test(params.month)) return null;
  const year = Number(params.year);
  const month = Number(params.month);
  return isValidPayrollMonth(year, month) ? { year, month } : null;
}

export function hasPayrollVariance(
  plannedHours: number | null,
  actualHours: number | null,
  shiftDate: string,
  todayIso: string,
): boolean {
  if (plannedHours === null) return false

  if (actualHours === null) {
    return shiftDate < todayIso
  }

  return Math.abs(plannedHours - actualHours) > 0.5
}

export type PayrollIssueKind =
  | 'still_clocked_in'
  | 'not_checked'
  | 'auto_closed'
  | 'no_clock_in'
  | 'no_rate'
  | 'unscheduled';

export type PayrollIssue = {
  kind: PayrollIssueKind;
  /** True when payroll can't be approved until it is dealt with. */
  blocking: boolean;
  employeeId: string;
  employeeName: string;
  date: string;
  shiftId: string | null;
  sessionId: string | null;
};

/** What each kind of issue needs, in the words shown on the payroll screen and in the refusal. */
export const PAYROLL_ISSUE_TEXT: Record<PayrollIssueKind, { title: string; action: string }> = {
  still_clocked_in: { title: 'Still clocked in', action: 'add a clock-out' },
  not_checked: { title: 'Clock-in not checked', action: 'check the times and save them' },
  auto_closed: { title: 'Clocked out automatically', action: 'check the real finish time and save it' },
  no_clock_in: { title: 'Rota shift with no clock-in', action: 'add the times, delete the row, or add a note saying why' },
  no_rate: { title: 'No pay rate', action: 'set a pay rate on their employee record' },
  unscheduled: { title: 'Worked with no rota shift', action: 'check this time was agreed' },
};

/**
 * Everything on a month's rows that a manager should look at, most urgent first. The blocking
 * ones are why payroll can't be approved: an open clock-in, unchecked or automatically closed
 * times, a missed rota shift with no note, or worked time with no pay rate (paid £0 otherwise).
 * Unrostered time is listed for a look but never blocks.
 */
export function payrollIssues(rows: PayrollRow[]): PayrollIssue[] {
  const issues: PayrollIssue[] = [];
  for (const row of rows) {
    const flags = parsePayrollFlags(row.flags);
    const has = (flag: string) => flags.includes(flag);
    const base = {
      employeeId: row.employeeId,
      employeeName: row.employeeName,
      date: row.date,
      shiftId: row.shiftId,
      sessionId: row.sessionId,
    };
    const open = has(PAYROLL_OPEN_FLAG);
    if (open) issues.push({ ...base, kind: 'still_clocked_in', blocking: true });
    // An automatic clock-out is a guess at the finish time, so it is listed on its own until a
    // manager has checked it (saving the times on the payroll screen marks it checked).
    if (!open && has('auto_close') && row.sessionReviewed !== true) {
      issues.push({ ...base, kind: 'auto_closed', blocking: true });
    } else if (!open && has(PAYROLL_NOT_CHECKED_FLAG)) {
      issues.push({ ...base, kind: 'not_checked', blocking: true });
    }
    if (has(PAYROLL_NO_CLOCK_IN_FLAG) && !row.note?.trim()) {
      issues.push({ ...base, kind: 'no_clock_in', blocking: true });
    }
    if (row.hourlyRate == null && (row.actualHours ?? 0) > 0) {
      issues.push({ ...base, kind: 'no_rate', blocking: true });
    }
    if (has('unscheduled')) issues.push({ ...base, kind: 'unscheduled', blocking: false });
  }

  const order: PayrollIssueKind[] = ['still_clocked_in', 'auto_closed', 'not_checked', 'no_clock_in', 'no_rate', 'unscheduled'];
  return issues.sort((a, b) =>
    order.indexOf(a.kind) - order.indexOf(b.kind) || a.date.localeCompare(b.date) || a.employeeName.localeCompare(b.employeeName));
}

/**
 * Why a month cannot be approved yet, or null when it can. Payroll goes to the accountant
 * only once every clock-in has been checked and closed, every rota shift that passed with no
 * clock-in has been dealt with (given times, deleted, or explained in a note), and everyone
 * who worked has a pay rate. Without this, unchecked times were paid as clocked, a missed
 * clock-in paid £0, and so did worked time with no rate.
 */
export function payrollApprovalBlockers(rows: PayrollRow[]): string | null {
  const blocking = payrollIssues(rows).filter(issue => issue.blocking);
  if (blocking.length === 0) return null;

  const describe = (issue: PayrollIssue) => `${issue.employeeName} on ${issue.date}`;
  const list = (items: PayrollIssue[]) =>
    items.slice(0, 5).map(describe).join(', ') + (items.length > 5 ? ` and ${items.length - 5} more` : '');

  const parts: string[] = [];
  const kinds: PayrollIssueKind[] = ['still_clocked_in', 'auto_closed', 'not_checked', 'no_clock_in', 'no_rate'];
  for (const kind of kinds) {
    const items = blocking.filter(issue => issue.kind === kind);
    if (items.length === 0) continue;
    const text = PAYROLL_ISSUE_TEXT[kind];
    parts.push(`${items.length} × ${text.title.toLowerCase()} (${list(items)}): ${text.action}`);
  }
  return `Payroll can't be approved yet. ${parts.join('. ')}.`;
}

type PayrollPeriodEdges = {
  year: number
  month: number
  period_start: string
  period_end: string
}

export type AdjacentPayrollPeriodPlan =
  | {
      ok: true
      /** The previous month's new end date, when it has to move. */
      previousEnd: string | null
      /** The next month's new start date, when it has to move. */
      nextStart: string | null
    }
  | { ok: false; error: string }

function shiftIsoDay(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function monthLabel(year: number, month: number): string {
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

/**
 * Pay periods must join up with no gap and no overlap. The staff portal and payroll both
 * look a date up by the period that contains it, so a day that falls between two periods
 * vanishes from My Shifts and from both months' pay. That happened on 15 December 2026,
 * when December's end moved to 17 December and January still started on 25 December.
 *
 * Given the new dates for one month, this says where its neighbours' touching edges must
 * move so the periods still join. It refuses only when a neighbour would be left too short
 * for the table's rule that a period ends after it starts.
 */
export function planAdjacentPayrollPeriodEdges(
  periodStart: string,
  periodEnd: string,
  previous: PayrollPeriodEdges | null,
  next: PayrollPeriodEdges | null,
): AdjacentPayrollPeriodPlan {
  const wantedPreviousEnd = shiftIsoDay(periodStart, -1)
  const wantedNextStart = shiftIsoDay(periodEnd, 1)

  const previousEnd = previous && previous.period_end !== wantedPreviousEnd ? wantedPreviousEnd : null
  const nextStart = next && next.period_start !== wantedNextStart ? wantedNextStart : null

  // payroll_periods requires period_end > period_start, so a neighbour needs at least two days.
  if (previous && previousEnd && previousEnd <= previous.period_start) {
    return {
      ok: false,
      error: `That start date would leave ${monthLabel(previous.year, previous.month)} with no days. Pick a start date after ${previous.period_start}.`,
    }
  }

  if (next && nextStart && nextStart >= next.period_end) {
    return {
      ok: false,
      error: `That end date would leave ${monthLabel(next.year, next.month)} with no days. Pick an end date before ${next.period_end}.`,
    }
  }

  return { ok: true, previousEnd, nextStart }
}
