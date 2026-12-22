// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { getTodayIsoDate, shiftIsoDate } from '@/lib/dateUtils'
import {
  findAdjacentPeriods,
  groupByDate,
  isWithinPortalRange,
  readPayrollPeriod,
  readPayrollPeriodForDate,
  splitUpcoming,
  upcomingWindowEnd,
} from '@/lib/portal/shifts-data'
import { createFakeDb } from '../../helpers/fakeSupabaseDb'

const ME = 'emp-me'
const CURRENT = { year: 2026, month: 12 }
const DECEMBER = { year: 2026, month: 12, period_start: '2026-11-25', period_end: '2026-12-24' }

function shift(id: string, shiftDate: string, overrides: Record<string, unknown> = {}) {
  return { id, shift_date: shiftDate, start_time: '09:00', status: 'scheduled', employee_id: ME, is_open_shift: false, ...overrides }
}

function periods() {
  return [
    { id: 'p-sep', year: 2026, month: 9, period_start: '2026-08-25', period_end: '2026-09-24' },
    { id: 'p-oct', year: 2026, month: 10, period_start: '2026-09-25', period_end: '2026-10-24' },
    { id: 'p-nov', year: 2026, month: 11, period_start: '2026-10-25', period_end: '2026-11-24' },
    { id: 'p-dec', ...DECEMBER },
    { id: 'p-jan', year: 2027, month: 1, period_start: '2026-12-25', period_end: '2027-01-24' },
  ]
}

describe('pay period lookups on My Shifts', () => {
  it('reads a stored period and never creates one', async () => {
    const db = createFakeDb({ payroll_periods: periods() })
    expect(await readPayrollPeriod(db.client, { year: 2026, month: 10 })).toMatchObject({ period_start: '2026-09-25' })
    // No row for March 2027: the default dates come back and nothing is written.
    expect(await readPayrollPeriod(db.client, { year: 2027, month: 3 })).toEqual({
      year: 2027, month: 3, period_start: '2027-02-25', period_end: '2027-03-24',
    })
    expect(await readPayrollPeriodForDate(db.client, '2027-05-30')).toEqual({
      year: 2027, month: 6, period_start: '2027-05-25', period_end: '2027-06-24',
    })
    expect(db.writes).toHaveLength(0)
  })

  it('keeps browsing within a year either side of the current period', () => {
    expect(isWithinPortalRange({ year: 2025, month: 12 }, CURRENT)).toBe(true)
    expect(isWithinPortalRange({ year: 2027, month: 12 }, CURRENT)).toBe(true)
    expect(isWithinPortalRange({ year: 2025, month: 11 }, CURRENT)).toBe(false)
    expect(isWithinPortalRange({ year: 2028, month: 1 }, CURRENT)).toBe(false)
  })
})

describe('the Previous and Next pay period buttons', () => {
  it('jump straight to the nearest period with one of my shifts, skipping empty ones', async () => {
    const db = createFakeDb({
      payroll_periods: periods(),
      rota_published_shifts: [
        shift('mine-sep', '2026-09-10'),
        shift('theirs-nov', '2026-11-10', { employee_id: 'emp-other' }),
        shift('mine-jan', '2027-01-05'),
      ],
    })

    const result = await findAdjacentPeriods(db.client, {
      employeeId: ME, canViewAllShifts: false, period: DECEMBER, current: CURRENT, today: '2026-12-19',
    })

    expect(result.previous).toMatchObject({ year: 2026, month: 9 })
    expect(result.next).toMatchObject({ year: 2027, month: 1 })
  })

  it('count a later open shift I could still ask for, but not a past one', async () => {
    const db = createFakeDb({
      payroll_periods: periods(),
      rota_published_shifts: [
        shift('open-past', '2026-10-01', { employee_id: null, is_open_shift: true }),
        shift('open-next', '2027-01-10', { employee_id: null, is_open_shift: true }),
      ],
    })

    const result = await findAdjacentPeriods(db.client, {
      employeeId: ME, canViewAllShifts: false, period: DECEMBER, current: CURRENT, today: '2026-12-19',
    })

    expect(result.previous).toBeNull()
    expect(result.next).toMatchObject({ year: 2027, month: 1 })
  })

  it('are off when there is nothing either side within the range', async () => {
    const db = createFakeDb({
      payroll_periods: periods(),
      rota_published_shifts: [shift('ancient', '2024-01-01'), shift('cancelled', '2027-01-05', { status: 'cancelled' })],
    })

    const result = await findAdjacentPeriods(db.client, {
      employeeId: ME, canViewAllShifts: false, period: DECEMBER, current: CURRENT, today: '2026-12-19',
    })

    expect(result).toEqual({ previous: null, next: null })
  })
})

describe('the Upcoming list', () => {
  it('runs 28 days ahead, or to the end of the pay period if that is later', () => {
    expect(upcomingWindowEnd('2026-12-01', '2026-12-24')).toBe('2026-12-29')
    expect(upcomingWindowEnd('2026-11-25', '2026-12-24')).toBe('2026-12-24')
  })

  it('splits today onwards from earlier days, in order, and drops open shifts that have started', () => {
    const today = getTodayIsoDate()
    const yesterday = shiftIsoDate(today, -1) as string
    const tomorrow = shiftIsoDate(today, 1) as string
    const shifts = [
      { id: 'tomorrow-late', shift_date: tomorrow, start_time: '18:00' },
      { id: 'yesterday', shift_date: yesterday, start_time: '09:00' },
      { id: 'tomorrow-early', shift_date: tomorrow, start_time: '08:00' },
      { id: 'open-started', shift_date: today, start_time: '00:00', is_open_shift: true },
      { id: 'open-tomorrow', shift_date: tomorrow, start_time: '12:00', is_open_shift: true },
    ]

    const { upcoming, earlier } = splitUpcoming(shifts, today)

    expect(upcoming.map((row) => row.id)).toEqual(['tomorrow-early', 'open-tomorrow', 'tomorrow-late'])
    expect(earlier.map((row) => row.id)).toEqual(['yesterday'])
    expect(groupByDate(upcoming)).toEqual([{ date: tomorrow, shifts: upcoming }])
  })
})
