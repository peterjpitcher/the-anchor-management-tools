import { countAllowanceDays, getHolidayYear } from './working-days';
import { consumesAllowance } from './leave-types';

/** A leave_days row with its request's status and type, as the usage reads select it. */
export type UsageDayRow = {
  employee_id: string;
  leave_date: string;
  request_id: string;
  status: string;
  leave_type: string | null;
};

export type HolidayUsageSummary = {
  /** Approved days charged to the allowance. */
  count: number;
  /** Pending days that would be charged if approved. */
  pendingCount: number;
};

/**
 * Approved and pending allowance days for one employee inside one holiday year's bounds. The
 * same counting as getHolidayUsage: dated rows, so a request across a year boundary is charged
 * to the year each day falls in, and only leave types that consume allowance count.
 */
export function summariseHolidayUsage(
  rows: readonly UsageDayRow[],
  employeeId: string,
  bounds: { startDate: string; endDate: string },
  allowanceConsuming: ReadonlySet<string>,
): HolidayUsageSummary {
  const inYear = rows.filter(row =>
    row.employee_id === employeeId && row.leave_date >= bounds.startDate && row.leave_date <= bounds.endDate);
  const countFor = (status: string) =>
    countAllowanceDays(
      inYear
        .filter(row => row.status === status)
        .map(row => ({ leave_date: row.leave_date, consumes_allowance: consumesAllowance(row.leave_type, allowanceConsuming) })),
    );
  return { count: countFor('approved'), pendingCount: countFor('pending') };
}

/**
 * Allowance days each request costs in each holiday year it touches, keyed
 * `${requestId}:${holidayYear}`. The leave screen uses it to say "this takes it to Z".
 */
export function allowanceDaysByRequestYear(
  rows: readonly UsageDayRow[],
  allowanceConsuming: ReadonlySet<string>,
  holidayYearStart: { month: number; day: number },
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const row of rows) {
    if (!consumesAllowance(row.leave_type, allowanceConsuming)) continue;
    const year = getHolidayYear(row.leave_date, holidayYearStart.month, holidayYearStart.day);
    const key = `${row.request_id}:${year}`;
    result[key] = (result[key] ?? 0) + 1;
  }
  return result;
}

/** The over-allowance warning after an approval, or null when still within it. */
export function overAllowanceWarning(name: string, used: number, allowance: number): string | null {
  if (!(allowance > 0) || used <= allowance) return null;
  const over = used - allowance;
  return `${name} has now used ${used} of ${allowance} holiday days this year, ${over} day${over === 1 ? '' : 's'} over their allowance.`;
}
