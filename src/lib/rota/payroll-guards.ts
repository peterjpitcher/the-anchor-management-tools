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

/**
 * Why a month cannot be approved yet, or null when it can. Payroll goes to the accountant
 * only once every clock-in has been checked and closed, and every rota shift that passed
 * with no clock-in has been dealt with: given times, deleted, or explained in a note.
 * Without this, unchecked times were paid as clocked and a missed clock-in paid £0.
 */
export function payrollApprovalBlockers(rows: PayrollRow[]): string | null {
  const describe = (row: PayrollRow) => `${row.employeeName} on ${row.date}`
  const has = (row: PayrollRow, flag: string) => parsePayrollFlags(row.flags).includes(flag)

  const open = rows.filter(row => has(row, PAYROLL_OPEN_FLAG))
  const unchecked = rows.filter(row => has(row, PAYROLL_NOT_CHECKED_FLAG) && !has(row, PAYROLL_OPEN_FLAG))
  const noClockIn = rows.filter(row => has(row, PAYROLL_NO_CLOCK_IN_FLAG) && !row.note?.trim())

  const parts: string[] = []
  const list = (items: PayrollRow[]) =>
    items.slice(0, 5).map(describe).join(', ') + (items.length > 5 ? ` and ${items.length - 5} more` : '')
  if (open.length > 0) parts.push(`${open.length} still clocked in (${list(open)}): add a clock-out`)
  if (unchecked.length > 0) parts.push(`${unchecked.length} clock-in${unchecked.length === 1 ? '' : 's'} not checked (${list(unchecked)}): check the times and save them`)
  if (noClockIn.length > 0) parts.push(`${noClockIn.length} rota shift${noClockIn.length === 1 ? '' : 's'} with no clock-in (${list(noClockIn)}): add the times, delete the row, or add a note saying why`)

  return parts.length > 0 ? `Payroll can't be approved yet. ${parts.join('. ')}.` : null
}
