import { getTodayIsoDate, shiftIsoDate } from '@/lib/dateUtils'
import { shiftStartInstant } from '@/lib/rota/acceptance-cutoff'
import {
  addPayrollMonths,
  getDefaultPayrollPeriodDates,
  getPayrollMonthForIsoDate,
  type PayrollMonth,
} from '@/lib/rota/payroll-periods'

/**
 * Read-only data helpers for My Shifts. Everything here runs with the service-role client the
 * page passes in, always filtered to the signed-in worker's own id (or to published open shifts),
 * which the page resolves from the session and never from the URL. Nothing here writes: a member
 * of staff browsing pay periods must never create payroll period rows.
 */

/** Only the `from` method is used, so the fake database in tests stands in for the real client. */
type Reader = { from: (table: string) => any }

export type PortalPeriod = {
  year: number
  month: number
  period_start: string
  period_end: string
}

/** How far either side of the current pay period a member of staff can browse. */
export const PORTAL_PERIOD_RANGE_MONTHS = 12

/** The Upcoming list: today and the next 28 days, whatever the pay period. */
export const UPCOMING_DAYS = 28

/** The published-shift columns My Shifts shows and works pay from. */
export const PORTAL_SHIFT_COLUMNS = [
  'id',
  'week_id',
  'employee_id',
  'shift_date',
  'start_time',
  'end_time',
  'unpaid_break_minutes',
  'department',
  'status',
  'notes',
  'is_overnight',
  'is_open_shift',
  'name',
  'acceptance_status',
  'acceptance_decided_at',
  'auto_accept_reason',
  'first_published_at',
  'rate_multiplier',
  'rate_override',
  'premium_reason',
  'premium_start_time',
  'premium_end_time',
].join(', ')

const PERIOD_COLUMNS = 'year, month, period_start, period_end'

function defaultPeriod(month: PayrollMonth): PortalPeriod {
  return { year: month.year, month: month.month, ...getDefaultPayrollPeriodDates(month.year, month.month) }
}

function monthIndex(month: PayrollMonth): number {
  return month.year * 12 + (month.month - 1)
}

/**
 * The stored pay period for a payroll month, or the default dates when no row exists yet.
 * Never inserts.
 */
export async function readPayrollPeriod(client: Reader, month: PayrollMonth): Promise<PortalPeriod> {
  const { data, error } = await client
    .from('payroll_periods')
    .select(PERIOD_COLUMNS)
    .eq('year', month.year)
    .eq('month', month.month)
    .maybeSingle()
  if (error) throw new Error(`Could not read the pay period: ${error.message}`)
  return (data as PortalPeriod | null) ?? defaultPeriod(month)
}

/**
 * The stored pay period containing a date, or the default period for it when no row covers it.
 * Never inserts.
 */
export async function readPayrollPeriodForDate(client: Reader, isoDate: string): Promise<PortalPeriod> {
  const { data, error } = await client
    .from('payroll_periods')
    .select(PERIOD_COLUMNS)
    .lte('period_start', isoDate)
    .gte('period_end', isoDate)
    .order('period_start', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`Could not read the pay period: ${error.message}`)
  return (data as PortalPeriod | null) ?? defaultPeriod(getPayrollMonthForIsoDate(isoDate))
}

/** True when a payroll month is within the browsable range around the current one. */
export function isWithinPortalRange(month: PayrollMonth, current: PayrollMonth): boolean {
  return Math.abs(monthIndex(month) - monthIndex(current)) <= PORTAL_PERIOD_RANGE_MONTHS
}

/** The first and last dates a member of staff can browse to, as default period dates. */
export function portalDateWindow(current: PayrollMonth): { from: string; to: string } {
  const first = defaultPeriod(addPayrollMonths(current, -PORTAL_PERIOD_RANGE_MONTHS))
  const last = defaultPeriod(addPayrollMonths(current, PORTAL_PERIOD_RANGE_MONTHS))
  return { from: first.period_start, to: last.period_end }
}

export interface AdjacentPeriodsInput {
  employeeId: string
  /** A portal shift manager browses everyone's shifts, so any published shift counts. */
  canViewAllShifts: boolean
  period: PortalPeriod
  current: PayrollMonth
  today?: string
}

async function firstShiftDate(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<string | null> {
  const { data, error } = await query
  if (error) return null
  const rows = (data ?? []) as Array<{ shift_date: string }>
  return rows[0]?.shift_date ?? null
}

/**
 * The nearest pay periods before and after `period` that have something to show: one query per
 * side for the nearest shift, then the period that shift falls in. Earlier periods count the
 * worker's own shifts; later ones also count open shifts they could still ask for. Both stay
 * inside the browsable range.
 */
export async function findAdjacentPeriods(
  client: Reader,
  input: AdjacentPeriodsInput,
): Promise<{ previous: PortalPeriod | null; next: PortalPeriod | null }> {
  const today = input.today ?? getTodayIsoDate()
  const window = portalDateWindow(input.current)

  const base = () =>
    client
      .from('rota_published_shifts')
      .select('shift_date')
      .eq('status', 'scheduled')

  const own = <Q extends { eq: (column: string, value: unknown) => Q }>(query: Q): Q =>
    input.canViewAllShifts
      ? query.eq('is_open_shift', false)
      : query.eq('employee_id', input.employeeId).eq('is_open_shift', false)

  const previousQuery = own(base().lt('shift_date', input.period.period_start).gte('shift_date', window.from))
    .order('shift_date', { ascending: false })
    .limit(1)
  const nextOwnQuery = own(base().gt('shift_date', input.period.period_end).lte('shift_date', window.to))
    .order('shift_date', { ascending: true })
    .limit(1)
  // An open shift only counts while it can still be asked for.
  const openFrom = input.period.period_end >= today ? input.period.period_end : today
  const nextOpenQuery = base()
    .eq('is_open_shift', true)
    .gt('shift_date', openFrom)
    .lte('shift_date', window.to)
    .order('shift_date', { ascending: true })
    .limit(1)

  const [previousDate, nextOwnDate, nextOpenDate] = await Promise.all([
    firstShiftDate(previousQuery),
    firstShiftDate(nextOwnQuery),
    input.canViewAllShifts ? Promise.resolve(null) : firstShiftDate(nextOpenQuery),
  ])
  const nextDate = [nextOwnDate, nextOpenDate]
    .filter((date): date is string => Boolean(date))
    .sort()[0] ?? null

  const [previous, next] = await Promise.all([
    previousDate ? readPayrollPeriodForDate(client, previousDate) : Promise.resolve(null),
    nextDate ? readPayrollPeriodForDate(client, nextDate) : Promise.resolve(null),
  ])
  return { previous, next }
}

/** The last day of the Upcoming list: 28 days ahead, or the end of the current pay period if later. */
export function upcomingWindowEnd(today: string, currentPeriodEnd: string): string {
  const end = shiftIsoDate(today, UPCOMING_DAYS) ?? today
  return currentPeriodEnd > end ? currentPeriodEnd : end
}

type DatedShift = { shift_date: string; start_time: string }

/**
 * Split shifts into those still to come (today onwards) and those on earlier days, each in date
 * and start order. Upcoming open shifts that have already started are dropped: nobody can ask
 * for them any more.
 */
export function splitUpcoming<T extends DatedShift & { is_open_shift?: boolean }>(
  shifts: T[],
  today: string,
  now: Date = new Date(),
): { upcoming: T[]; earlier: T[] } {
  const ordered = [...shifts].sort((a, b) =>
    a.shift_date === b.shift_date ? a.start_time.localeCompare(b.start_time) : a.shift_date.localeCompare(b.shift_date),
  )
  const upcoming: T[] = []
  const earlier: T[] = []
  for (const shift of ordered) {
    if (shift.shift_date < today) {
      earlier.push(shift)
    } else if (shift.is_open_shift && shiftStartInstant(shift.shift_date, shift.start_time).getTime() <= now.getTime()) {
      continue
    } else {
      upcoming.push(shift)
    }
  }
  return { upcoming, earlier }
}

/** Group shifts by date, keeping the order they came in. */
export function groupByDate<T extends { shift_date: string }>(shifts: T[]): Array<{ date: string; shifts: T[] }> {
  const groups: Array<{ date: string; shifts: T[] }> = []
  for (const shift of shifts) {
    const last = groups[groups.length - 1]
    if (last && last.date === shift.shift_date) last.shifts.push(shift)
    else groups.push({ date: shift.shift_date, shifts: [shift] })
  }
  return groups
}
