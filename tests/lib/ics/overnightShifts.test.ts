import { describe, expect, it } from 'vitest'
import { buildVEvent, isOvernightShift, type PublishedShiftRow } from '@/lib/ics/utils'

function shift(overrides: Partial<PublishedShiftRow>): PublishedShiftRow {
  return {
    id: 'shift-1',
    shift_date: '2026-12-19',
    start_time: '18:00:00',
    end_time: '23:00:00',
    department: 'bar',
    status: 'scheduled',
    notes: null,
    is_overnight: false,
    is_open_shift: false,
    name: null,
    published_at: '2026-12-14T09:00:00Z',
    ...overrides,
  }
}

function dtEnd(row: PublishedShiftRow): string | undefined {
  return buildVEvent({ shift: row, uidPrefix: 'shift', summary: 'Test', descriptionParts: [] })
    .find(line => line.startsWith('DTEND'))
}

describe('overnight shifts in the calendar feed', () => {
  it('ends a same-day shift on the same day', () => {
    expect(dtEnd(shift({}))).toBe('DTEND;TZID=Europe/London:20261219T230000')
  })

  it('ends a shift that finishes at midnight on the next day even without the flag', () => {
    expect(dtEnd(shift({ end_time: '00:00:00' }))).toBe('DTEND;TZID=Europe/London:20261220T000000')
  })

  it('ends a shift that runs past midnight on the next day even without the flag', () => {
    expect(dtEnd(shift({ start_time: '20:00', end_time: '02:00' }))).toBe('DTEND;TZID=Europe/London:20261220T020000')
  })

  it('still honours the flag', () => {
    expect(dtEnd(shift({ is_overnight: true, start_time: '22:00', end_time: '06:00' }))).toBe('DTEND;TZID=Europe/London:20261220T060000')
  })

  it('rolls over the end of a month and a year', () => {
    expect(dtEnd(shift({ shift_date: '2026-12-31', end_time: '01:00' }))).toBe('DTEND;TZID=Europe/London:20270101T010000')
  })

  it('treats end at or before start as overnight, and end after start as not', () => {
    expect(isOvernightShift({ start_time: '18:00', end_time: '18:00' })).toBe(true)
    expect(isOvernightShift({ start_time: '18:00', end_time: '17:59' })).toBe(true)
    expect(isOvernightShift({ start_time: '09:00', end_time: '17:00' })).toBe(false)
    expect(isOvernightShift({ is_overnight: true, start_time: '09:00', end_time: '17:00' })).toBe(true)
  })
})
