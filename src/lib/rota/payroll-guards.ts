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
