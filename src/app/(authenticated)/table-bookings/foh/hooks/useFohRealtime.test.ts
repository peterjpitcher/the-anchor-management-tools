import { describe, expect, it } from 'vitest'
import { assignmentChangeTouchesDate } from './useFohRealtime'

// booking_table_assignments has no date column, so every table move on every day reaches the
// screen; only the ones that can touch the day shown refetch it (review 19 December 2026).
describe('assignmentChangeTouchesDate', () => {
  const date = '2026-12-19'
  const none = new Set<string>()

  it('refetches for a booking already on screen, whatever its times say', () => {
    expect(assignmentChangeTouchesDate(
      { new: { table_booking_id: 'b1', start_datetime: '2027-01-05T19:00:00Z', end_datetime: '2027-01-05T21:00:00Z' }, old: {} },
      date,
      new Set(['b1'])
    )).toBe(true)
  })

  it('refetches for an assignment on the day shown', () => {
    expect(assignmentChangeTouchesDate(
      { new: { table_booking_id: 'b2', start_datetime: '2026-12-19T19:00:00Z', end_datetime: '2026-12-19T21:00:00Z' } },
      date,
      none
    )).toBe(true)
  })

  it('refetches for one running past midnight into an after-midnight close', () => {
    expect(assignmentChangeTouchesDate(
      { new: { table_booking_id: 'b3', start_datetime: '2026-12-20T00:15:00Z', end_datetime: '2026-12-20T01:00:00Z' } },
      date,
      none
    )).toBe(true)
  })

  it('ignores a move on another day', () => {
    expect(assignmentChangeTouchesDate(
      {
        new: { table_booking_id: 'b4', start_datetime: '2026-12-27T19:00:00Z', end_datetime: '2026-12-27T21:00:00Z' },
        old: { table_booking_id: 'b4', start_datetime: '2026-12-27T18:00:00Z', end_datetime: '2026-12-27T20:00:00Z' },
      },
      date,
      none
    )).toBe(false)
    expect(assignmentChangeTouchesDate(
      { new: { table_booking_id: 'b5', start_datetime: '2026-12-20T13:00:00Z', end_datetime: '2026-12-20T15:00:00Z' } },
      date,
      none
    )).toBe(false)
  })

  it('refetches when the change says nothing it can be judged by (a delete with only its id)', () => {
    expect(assignmentChangeTouchesDate({ new: {}, old: { } }, date, none)).toBe(true)
    expect(assignmentChangeTouchesDate({ new: {}, old: { id: 'a1' } as never }, date, none)).toBe(true)
  })
})
