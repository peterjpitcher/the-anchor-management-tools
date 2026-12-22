import { describe, expect, it } from 'vitest'

import { rotaBoundedPaidInterval } from '@/lib/rota/pay-math'

// Winter dates, so London time is UTC and the instants below read plainly.
const shift = {
  shift_date: '2026-12-09',
  start_time: '16:00',
  end_time: '22:00',
  unpaid_break_minutes: 0,
  is_overnight: false,
}

describe('rotaBoundedPaidInterval: pay sticks to rota times', () => {
  it('pays from the rota start when someone clocks in early', () => {
    const result = rotaBoundedPaidInterval('2026-12-09T15:40:00Z', '2026-12-09T22:00:00Z', shift, false)
    expect(result?.paidHours).toBe(6)
    expect(result?.paidStartAt.toISOString()).toBe('2026-12-09T16:00:00.000Z')
    expect(result?.trimmed).toBe(true)
  })

  it('pays to the rota end when someone clocks out late', () => {
    const result = rotaBoundedPaidInterval('2026-12-09T16:00:00Z', '2026-12-09T22:15:00Z', shift, false)
    expect(result?.paidHours).toBe(6)
    expect(result?.paidEndAt.toISOString()).toBe('2026-12-09T22:00:00.000Z')
  })

  it('pays only the time clocked in when someone is late or leaves early', () => {
    const result = rotaBoundedPaidInterval('2026-12-09T16:30:00Z', '2026-12-09T21:00:00Z', shift, false)
    expect(result?.paidHours).toBe(4.5)
    expect(result?.trimmed).toBe(false)
  })

  it('takes the unpaid break off when someone works the whole rota window', () => {
    const withBreak = { ...shift, unpaid_break_minutes: 30 }
    const result = rotaBoundedPaidInterval('2026-12-09T16:00:00Z', '2026-12-09T22:00:00Z', withBreak, false)
    expect(result?.paidHours).toBe(5.5)
    expect(result?.trimmed).toBe(true)
  })

  it('pays an overnight shift to its rota end on the next day', () => {
    const overnight = { ...shift, start_time: '20:00', end_time: '01:00', is_overnight: true }
    const result = rotaBoundedPaidInterval('2026-12-09T19:45:00Z', '2026-12-10T01:20:00Z', overnight, false)
    expect(result?.paidHours).toBe(5)
  })

  it('pays everything clocked when a manager has agreed the extra time', () => {
    const result = rotaBoundedPaidInterval('2026-12-09T15:40:00Z', '2026-12-09T22:15:00Z', shift, true)
    expect(result?.paidHours).toBe(6.58)
    expect(result?.trimmed).toBe(false)
  })

  it('pays everything clocked when there is no rota shift', () => {
    const result = rotaBoundedPaidInterval('2026-12-09T10:00:00Z', '2026-12-09T12:00:00Z', null, false)
    expect(result?.paidHours).toBe(2)
  })

  it('pays nothing for time entirely outside the rota', () => {
    const result = rotaBoundedPaidInterval('2026-12-09T10:00:00Z', '2026-12-09T12:00:00Z', shift, false)
    expect(result?.paidHours).toBe(0)
    expect(result?.trimmed).toBe(true)
  })

  it('returns null while the session is still open', () => {
    expect(rotaBoundedPaidInterval('2026-12-09T16:00:00Z', null, shift, false)).toBeNull()
  })
})
