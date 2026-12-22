// The right to work expiry flag the employee page and the roster show. The business rule is that
// an approaching expiry is flagged prominently; before this it showed only on the Right to Work tab.
import { describe, expect, it } from 'vitest'
import {
  RIGHT_TO_WORK_EXPIRING_SOON_DAYS,
  rightToWorkExpiryAlert,
  rightToWorkExpiryFlag,
} from '@/lib/employees/right-to-work-expiry'

const TODAY = '2026-12-19'

describe('rightToWorkExpiryFlag', () => {
  it('flags nothing with no record or no end date', () => {
    expect(rightToWorkExpiryFlag(null, TODAY)).toBeNull()
    expect(rightToWorkExpiryFlag({ follow_up_date: null }, TODAY)).toBeNull()
    expect(rightToWorkExpiryFlag({ follow_up_date: 'not a date' }, TODAY)).toBeNull()
  })

  it('is still valid on the end date and expired from the day after', () => {
    expect(rightToWorkExpiryFlag({ follow_up_date: TODAY }, TODAY)).toEqual({ state: 'expiring', date: TODAY, daysLeft: 0 })
    expect(rightToWorkExpiryFlag({ follow_up_date: '2026-12-18' }, TODAY)).toEqual({ state: 'expired', date: '2026-12-18' })
  })

  it('opens the expiring window at the first warning email, 60 days out', () => {
    expect(RIGHT_TO_WORK_EXPIRING_SOON_DAYS).toBe(60)
    expect(rightToWorkExpiryFlag({ follow_up_date: '2027-02-17' }, TODAY)).toEqual({ state: 'expiring', date: '2027-02-17', daysLeft: 60 })
    expect(rightToWorkExpiryFlag({ follow_up_date: '2027-02-18' }, TODAY)).toBeNull()
  })

  it('reads a timestamp as its date', () => {
    expect(rightToWorkExpiryFlag({ follow_up_date: '2026-12-01T00:00:00+00:00' }, TODAY)).toEqual({ state: 'expired', date: '2026-12-01' })
  })
})

describe('rightToWorkExpiryAlert', () => {
  it('is a danger alert with the British date once expired', () => {
    expect(rightToWorkExpiryAlert({ state: 'expired', date: '2026-12-01' })).toEqual({
      tone: 'danger',
      title: 'Right to work expired',
      message: 'Their permission to work ended on 1 December 2026. Record a new right to work check before they work again.',
    })
  })

  it('is a warning that says how long is left', () => {
    expect(rightToWorkExpiryAlert({ state: 'expiring', date: '2027-01-08', daysLeft: 20 }).message)
      .toBe('Their permission to work ends on 8 January 2027 (in 20 days). Carry out a follow-up check before then.')
    expect(rightToWorkExpiryAlert({ state: 'expiring', date: '2026-12-20', daysLeft: 1 }).message).toContain('(tomorrow)')
    expect(rightToWorkExpiryAlert({ state: 'expiring', date: TODAY, daysLeft: 0 }).message).toContain('(today)')
    expect(rightToWorkExpiryAlert({ state: 'expiring', date: TODAY, daysLeft: 0 }).tone).toBe('warning')
  })
})
