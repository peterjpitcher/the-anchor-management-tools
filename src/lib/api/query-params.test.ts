import { describe, expect, it } from 'vitest'
import { isDateFilterValue, isIsoDate, isUuid } from './query-params'

describe('query param checks', () => {
  it('isUuid takes the 8-4-4-4-12 form in any case and nothing else', () => {
    expect(isUuid('1c7d2e9f-2e3b-4d4c-8f5a-6b7c8d9e0f12')).toBe(true)
    expect(isUuid('1C7D2E9F-2E3B-4D4C-8F5A-6B7C8D9E0F12')).toBe(true)
    expect(isUuid('booking-1')).toBe(false)
    expect(isUuid('1c7d2e9f2e3b4d4c8f5a6b7c8d9e0f12')).toBe(false)
    expect(isUuid('')).toBe(false)
    expect(isUuid(null)).toBe(false)
  })

  it('isIsoDate takes only real calendar dates', () => {
    expect(isIsoDate('2026-12-19')).toBe(true)
    expect(isIsoDate('2028-02-29')).toBe(true)
    expect(isIsoDate('2026-02-29')).toBe(false)
    expect(isIsoDate('2026-13-01')).toBe(false)
    expect(isIsoDate('19/12/2026')).toBe(false)
    expect(isIsoDate('2026-12-19T10:00:00Z')).toBe(false)
  })

  it('isDateFilterValue also allows a time after the date', () => {
    expect(isDateFilterValue('2026-12-19')).toBe(true)
    expect(isDateFilterValue('2026-12-19T00:00:00Z')).toBe(true)
    expect(isDateFilterValue('2026-12-19T00:00:00.000+00:00')).toBe(true)
    expect(isDateFilterValue('2026-12-19 10:00')).toBe(true)
    expect(isDateFilterValue('2026-12-19garbage')).toBe(false)
    expect(isDateFilterValue('2026-12-19Tnope')).toBe(false)
    expect(isDateFilterValue('tomorrow')).toBe(false)
    expect(isDateFilterValue('2026-02-30')).toBe(false)
  })
})
