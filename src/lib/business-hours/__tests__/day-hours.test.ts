// combineDayHours: the kitchen's serving windows for a date, as the till reads them.
// Made-up times. Every case also pins the existing fields so one more field moves none of them.

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/business-hours/effective', () => ({
  getBusinessHoursForDates: vi.fn(async () => new Map()),
}))

import { combineDayHours, loadDayHours, toClockText } from '../day-hours'

const sitting = (starts_at: string, ends_at: string) => ({
  name: 'Service',
  starts_at,
  ends_at,
  capacity: 20,
  booking_type: 'food',
})

function row(overrides: Record<string, unknown> = {}) {
  return {
    opens: '12:00',
    closes: '23:00',
    kitchen_opens: '12:00',
    kitchen_closes: '21:00',
    is_closed: false,
    is_kitchen_closed: false,
    schedule_config: null,
    ...overrides,
  } as Parameters<typeof combineDayHours>[1]
}

describe('toClockText', () => {
  it.each([
    ['12:00', '12:00'],
    ['12:00:00', '12:00'],
    ['9:30', '09:30'],
    ['09:05:59', '09:05'],
  ])('turns %s into %s', (input, expected) => {
    expect(toClockText(input)).toBe(expected)
  })

  it.each([[''], ['noon'], ['25:00'], ['12:75']])('gives null for %j', (input) => {
    expect(toClockText(input)).toBeNull()
  })
})

describe('combineDayHours kitchen windows', () => {
  it('serves the whole kitchen span when the day lists no sittings', () => {
    const day = combineDayHours('2027-03-06', row(), null)
    expect(day.kitchenWindows).toEqual([{ opens: '12:00', closes: '21:00' }])
    expect(day).toMatchObject({ known: true, opens: '12:00', closes: '23:00', closed: false, kitchenClosed: false })
  })

  it('sends two windows for a split day, in time order', () => {
    const day = combineDayHours('2027-03-06', row({ schedule_config: [sitting('17:00', '21:00'), sitting('12:00', '15:00')] }), null)
    expect(day.kitchenWindows).toEqual([
      { opens: '12:00', closes: '15:00' },
      { opens: '17:00', closes: '21:00' },
    ])
    expect(day).toMatchObject({ opens: '12:00', closes: '23:00', closed: false, kitchenClosed: false })
  })

  it('gives two-digit HH:MM whatever the storage format', () => {
    const day = combineDayHours('2027-03-06', row({ kitchen_opens: '12:00:00', kitchen_closes: '21:00:00' }), null)
    expect(day.kitchenWindows).toEqual([{ opens: '12:00', closes: '21:00' }])

    const early = combineDayHours('2027-03-06', row({ kitchen_opens: '9:30', kitchen_closes: '15:00:00' }), null)
    expect(early.kitchenWindows).toEqual([{ opens: '09:30', closes: '15:00' }])
    expect(early).toMatchObject({ opens: '12:00', closes: '23:00', closed: false })
  })

  it('uses a special row\'s own sittings, not the weekly ones', () => {
    const weekly = row({ schedule_config: [sitting('12:00', '15:00'), sitting('17:00', '21:00')] })
    const special = row({ kitchen_opens: '12:00', kitchen_closes: '21:00', schedule_config: [sitting('13:00', '14:00')] })
    const day = combineDayHours('2027-03-06', weekly, special)
    expect(day.kitchenWindows).toEqual([{ opens: '13:00', closes: '14:00' }])
    expect(day).toMatchObject({ special: true, opens: '12:00', closes: '23:00', closed: false, kitchenClosed: false })
  })

  it('opens a special day with no sittings of its own for its whole kitchen span, never narrowed by the weekday', () => {
    const weekly = row({ kitchen_opens: '12:00', kitchen_closes: '21:00', schedule_config: [sitting('17:00', '21:00')] })
    const special = row({ kitchen_opens: '12:00', kitchen_closes: '20:00', schedule_config: [] })
    const day = combineDayHours('2027-03-06', weekly, special)
    expect(day.kitchenWindows).toEqual([{ opens: '12:00', closes: '20:00' }])
    expect(day).toMatchObject({ special: true, opens: '12:00', closes: '23:00', closed: false, kitchenClosed: false })

    const nullConfig = combineDayHours('2027-03-06', weekly, { ...special, schedule_config: null } as typeof special)
    expect(nullConfig.kitchenWindows).toEqual([{ opens: '12:00', closes: '20:00' }])
  })

  it('drops a window stored as 00:00 to 00:00', () => {
    const day = combineDayHours('2027-03-06', row({ kitchen_opens: '00:00', kitchen_closes: '00:00' }), null)
    expect(day.kitchenWindows).toEqual([])
    expect(day).toMatchObject({ known: true, opens: '12:00', closes: '23:00', closed: false })
  })

  it('sends the first 8 of 9 sittings', () => {
    const sittings = Array.from({ length: 9 }, (_, index) => {
      const hour = 9 + index
      return sitting(`${String(hour).padStart(2, '0')}:00`, `${String(hour).padStart(2, '0')}:30`)
    })
    const day = combineDayHours('2027-03-06', row({ kitchen_opens: '09:00', kitchen_closes: '18:30', schedule_config: sittings }), null)
    expect(day.kitchenWindows).toHaveLength(8)
    expect(day.kitchenWindows[0]).toEqual({ opens: '09:00', closes: '09:30' })
    expect(day.kitchenWindows[7]).toEqual({ opens: '16:00', closes: '16:30' })
  })

  it('sends none when the special row closes the kitchen', () => {
    const day = combineDayHours('2027-03-06', row(), row({ is_kitchen_closed: true }))
    expect(day.kitchenWindows).toEqual([])
    expect(day).toMatchObject({ known: true, closed: false, kitchenClosed: true, opens: '12:00', closes: '23:00' })
  })

  it('sends none when the pub is closed', () => {
    const day = combineDayHours('2027-03-06', row(), row({ is_closed: true }))
    expect(day.kitchenWindows).toEqual([])
    expect(day).toMatchObject({ known: true, closed: true, kitchenClosed: true })
  })

  it('sends none when the kitchen has no times', () => {
    const day = combineDayHours('2027-03-06', row({ kitchen_opens: null, kitchen_closes: null }), null)
    expect(day.kitchenWindows).toEqual([])
    expect(day).toMatchObject({ known: true, closed: false, kitchenClosed: true, kitchenOpens: null, kitchenCloses: null })
  })

  it('keeps a kitchen running past midnight as one window', () => {
    const day = combineDayHours('2027-03-06', row({ closes: '01:00', kitchen_opens: '18:00', kitchen_closes: '00:30' }), null)
    expect(day.kitchenWindows).toEqual([{ opens: '18:00', closes: '00:30' }])
    expect(day).toMatchObject({ opens: '12:00', closes: '01:00', closed: false, kitchenClosed: false })
  })

  it('says hours are unknown with no windows when no row applies', () => {
    const day = combineDayHours('2027-03-06', null, null)
    expect(day.known).toBe(false)
    expect(day.kitchenWindows).toEqual([])
    expect(day).toMatchObject({ opens: null, closes: null, closed: false, kitchenClosed: false })
  })
})

describe('loadDayHours', () => {
  it('reads the special row\'s sittings, so a special day can narrow or widen the kitchen', async () => {
    const selects: string[] = []
    const db = {
      from: (table: string) => ({
        select: (columns: string) => {
          if (table === 'special_hours') selects.push(columns)
          return {
            gte: () => ({
              lte: () =>
                Promise.resolve({
                  data: [{ ...row({ schedule_config: [sitting('13:00', '14:00')] }), date: '2027-03-06' }],
                  error: null,
                }),
            }),
          }
        },
      }),
    }
    const hours = await loadDayHours('2027-03-06', '2027-03-06', db)

    expect(selects[0]).toContain('schedule_config')
    expect(hours.get('2027-03-06')?.kitchenWindows).toEqual([{ opens: '13:00', closes: '14:00' }])
  })

  it('throws when the special hours read fails', async () => {
    const db = {
      from: () => ({
        select: () => ({ gte: () => ({ lte: () => Promise.resolve({ data: null, error: { message: 'timeout' } }) }) }),
      }),
    }
    await expect(loadDayHours('2027-03-06', '2027-03-06', db)).rejects.toThrow('Could not read special hours')
  })
})
