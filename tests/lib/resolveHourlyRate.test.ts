// resolveHourlyRate: getHourlyRate's answer from rows the Pay tab has already read, so the rate
// is worked out without reading the pay settings and overrides a second time.
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

import { resolveHourlyRate } from '@/lib/rota/pay-calculator'

const AGE_BAND = { success: true as const, data: { rate: 12.21, source: 'age_band' as const } }
const OVERRIDES = [
  { hourly_rate: 13, effective_from: '2026-01-01' },
  { hourly_rate: '15.5', effective_from: '2027-03-01' },
  { hourly_rate: 14, effective_from: '2026-11-01' },
]

describe('resolveHourlyRate', () => {
  it('has no rate for a salaried employee', () => {
    expect(resolveHourlyRate({ payType: 'salaried', overrides: OVERRIDES, shiftDate: '2026-12-19', ageBand: AGE_BAND }))
      .toEqual({ success: true, data: null })
  })

  it('takes the latest override on or before the date, in any order', () => {
    expect(resolveHourlyRate({ payType: 'hourly', overrides: OVERRIDES, shiftDate: '2026-12-19', ageBand: AGE_BAND }))
      .toEqual({ success: true, data: { rate: 14, source: 'override' } })
    expect(resolveHourlyRate({ payType: null, overrides: OVERRIDES, shiftDate: '2027-03-01', ageBand: AGE_BAND }))
      .toEqual({ success: true, data: { rate: 15.5, source: 'override' } })
  })

  it('falls back to the age-band rate, and its error, only when no override applies', () => {
    expect(resolveHourlyRate({ payType: 'hourly', overrides: OVERRIDES, shiftDate: '2025-12-01', ageBand: AGE_BAND }))
      .toEqual(AGE_BAND)
    const failed = { success: false as const, error: 'The pay age bands could not be loaded.' }
    expect(resolveHourlyRate({ payType: 'hourly', overrides: [], shiftDate: '2026-12-19', ageBand: failed })).toEqual(failed)
    expect(resolveHourlyRate({ payType: 'hourly', overrides: OVERRIDES, shiftDate: '2026-12-19', ageBand: failed }).success).toBe(true)
  })
})
