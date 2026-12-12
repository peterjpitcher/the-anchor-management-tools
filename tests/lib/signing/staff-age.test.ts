// @vitest-environment node
// 18th birthday dates on the London calendar. A 29 February birthday counts on 28 February in a
// year with no 29 February (owner rule, 12 December 2026). Run under both zones.
import { describe, expect, it } from 'vitest'
import { datesBackFrom, eighteenthBirthday, isEighteenOrOver, turnsEighteenOn } from '@/lib/signing/staff-age'

describe('eighteenthBirthday', () => {
  it('is the same day and month, eighteen years on', () => {
    expect(eighteenthBirthday('2008-12-13')).toBe('2026-12-13')
    expect(eighteenthBirthday('2000-01-01')).toBe('2018-01-01')
  })

  it('moves a 29 February birthday to 28 February when the year has no 29 February', () => {
    expect(eighteenthBirthday('2008-02-29')).toBe('2026-02-28') // 2026 is not a leap year
    expect(eighteenthBirthday('2012-02-29')).toBe('2030-02-28')
  })

  it('always lands on 28 February: eighteen years after a leap year is never a leap year', () => {
    expect(eighteenthBirthday('2004-02-29')).toBe('2022-02-28')
    expect(eighteenthBirthday('2000-02-29')).toBe('2018-02-28')
  })

  it('returns null for a missing or unreadable date of birth', () => {
    expect(eighteenthBirthday(null)).toBeNull()
    expect(eighteenthBirthday('')).toBeNull()
    expect(eighteenthBirthday('not a date')).toBeNull()
  })
})

describe('isEighteenOrOver and turnsEighteenOn', () => {
  it('is 18 from the day itself, not the day before', () => {
    expect(isEighteenOrOver('2008-12-13', '2026-12-12')).toBe(false)
    expect(isEighteenOrOver('2008-12-13', '2026-12-13')).toBe(true)
    expect(isEighteenOrOver('2008-12-13', '2026-12-14')).toBe(true)
  })

  it('treats a 29 February birthday as 18 on 28 February', () => {
    expect(isEighteenOrOver('2008-02-29', '2026-02-27')).toBe(false)
    expect(isEighteenOrOver('2008-02-29', '2026-02-28')).toBe(true)
  })

  it('is never 18 with no date of birth', () => {
    expect(isEighteenOrOver(null, '2026-12-13')).toBe(false)
  })

  it('turns 18 on exactly one date', () => {
    expect(turnsEighteenOn('2008-12-13', '2026-12-13')).toBe(true)
    expect(turnsEighteenOn('2008-12-13', '2026-12-14')).toBe(false)
    expect(turnsEighteenOn('2008-12-13', '2026-12-12')).toBe(false)
    expect(turnsEighteenOn('2008-02-29', '2026-02-28')).toBe(true)
    expect(turnsEighteenOn('2008-02-29', '2026-03-01')).toBe(false)
  })
})

describe('datesBackFrom', () => {
  it('is just today with no lookback', () => {
    expect(datesBackFrom('2026-12-13', 0)).toEqual(['2026-12-13'])
  })
  it('lists the earlier days oldest first, across a month end', () => {
    expect(datesBackFrom('2027-01-02', 3)).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'])
  })
})
