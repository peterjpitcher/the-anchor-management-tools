import { describe, expect, it } from 'vitest'
import {
  RIGHT_TO_WORK_GATE_START_DATE,
  dueWarningDay,
  daysUntilExpiry,
  evaluateRightToWork,
  hasValidRightToWork,
  isGatedNewStarter,
  isRightToWorkBlocked,
  rightToWorkPublishRefusalMessage,
  rightToWorkRefusalMessage,
} from '@/lib/employees/right-to-work'

/**
 * The right to work rule (owner decision, 12 December 2026). Run under London and UTC: the gate
 * start is judged on the London calendar date of a timestamp, so 23:30 UTC the evening before in
 * British Summer Time would move it. (December has no BST, but the helper must not depend on it.)
 */

const TODAY = '2026-12-14'
const valid = { check_method: 'manual', verification_date: '2026-11-01', follow_up_date: null }

describe('evaluateRightToWork', () => {
  it('is valid with a method, a date and no expiry', () => {
    expect(evaluateRightToWork(valid, TODAY)).toEqual({ state: 'valid', expiresOn: null })
  })

  it('is missing without a row', () => {
    expect(evaluateRightToWork(null, TODAY)).toEqual({ state: 'missing' })
    expect(evaluateRightToWork(undefined, TODAY)).toEqual({ state: 'missing' })
  })

  it('does not count a row with no check method or an unknown one', () => {
    expect(evaluateRightToWork({ ...valid, check_method: null }, TODAY)).toEqual({ state: 'no_method' })
    expect(evaluateRightToWork({ ...valid, check_method: '' }, TODAY)).toEqual({ state: 'no_method' })
    expect(evaluateRightToWork({ ...valid, check_method: 'guess' }, TODAY)).toEqual({ state: 'no_method' })
  })

  it('does not count a row with no check date', () => {
    expect(evaluateRightToWork({ ...valid, verification_date: null }, TODAY)).toEqual({ state: 'no_method' })
  })

  it('accepts every real method', () => {
    for (const check_method of ['manual', 'online', 'digital']) {
      expect(hasValidRightToWork({ ...valid, check_method }, TODAY)).toBe(true)
    }
  })

  it('is still valid on the expiry date and expired from the day after', () => {
    expect(evaluateRightToWork({ ...valid, follow_up_date: TODAY }, TODAY)).toEqual({ state: 'valid', expiresOn: TODAY })
    expect(evaluateRightToWork({ ...valid, follow_up_date: '2026-12-13' }, TODAY)).toEqual({ state: 'expired', expiredOn: '2026-12-13' })
  })

  it('ignores the passport expiry: an expired British passport is still a valid check', () => {
    const expiredPassport = { ...valid, document_expiry_date: '2024-01-01' }
    expect(evaluateRightToWork(expiredPassport, TODAY)).toEqual({ state: 'valid', expiresOn: null })
  })

  it('reads an expiry timestamp as its date', () => {
    expect(evaluateRightToWork({ ...valid, follow_up_date: '2026-12-13T00:00:00+00:00' }, TODAY).state).toBe('expired')
  })
})

describe('isGatedNewStarter', () => {
  it('gates someone who finished onboarding on or after the start date', () => {
    expect(isGatedNewStarter({ onboarding_completed_at: '2026-12-13T09:00:00Z' })).toBe(true)
    expect(isGatedNewStarter({ onboarding_completed_at: '2026-12-20T09:00:00Z' })).toBe(true)
  })

  it('does not gate someone who finished before it', () => {
    expect(isGatedNewStarter({ onboarding_completed_at: '2026-12-12T23:59:00Z' })).toBe(false)
    expect(isGatedNewStarter({ onboarding_completed_at: '2026-03-01T09:00:00Z' })).toBe(false)
  })

  it('falls back to the created date when onboarding has no completion stamp', () => {
    expect(isGatedNewStarter({ onboarding_completed_at: null, created_at: '2026-12-15T10:00:00Z' })).toBe(true)
    expect(isGatedNewStarter({ onboarding_completed_at: null, created_at: '2025-01-01T10:00:00Z' })).toBe(false)
  })

  it('does not gate someone with no dates at all, or a bad one', () => {
    expect(isGatedNewStarter({})).toBe(false)
    expect(isGatedNewStarter({ onboarding_completed_at: 'not a date' })).toBe(false)
  })

  it('judges the London date, whatever the host zone', () => {
    expect(RIGHT_TO_WORK_GATE_START_DATE).toBe('2026-12-13')
    // 00:30 on the 13th in London in December is 00:30 UTC: the same day in both zones.
    expect(isGatedNewStarter({ onboarding_completed_at: '2026-12-13T00:30:00Z' })).toBe(true)
    expect(isGatedNewStarter({ onboarding_completed_at: '2026-12-12T23:30:00Z' })).toBe(false)
  })
})

describe('isRightToWorkBlocked', () => {
  const newStarter = { onboarding_completed_at: '2026-12-14T09:00:00Z' }
  const existing = { onboarding_completed_at: '2026-06-01T09:00:00Z' }

  it('never blocks someone with a valid check', () => {
    expect(isRightToWorkBlocked({ ...newStarter, record: valid }, { today: TODAY, enforceForEveryone: true })).toBe(false)
  })

  it('blocks a new starter with no check', () => {
    expect(isRightToWorkBlocked({ ...newStarter, record: null }, { today: TODAY, enforceForEveryone: false })).toBe(true)
  })

  it('blocks a new starter whose only record has no method, or has expired', () => {
    expect(isRightToWorkBlocked({ ...newStarter, record: { ...valid, check_method: null } }, { today: TODAY, enforceForEveryone: false })).toBe(true)
    expect(isRightToWorkBlocked({ ...newStarter, record: { ...valid, follow_up_date: '2026-12-01' } }, { today: TODAY, enforceForEveryone: false })).toBe(true)
  })

  it('does not block existing staff with no check while the switch is off', () => {
    expect(isRightToWorkBlocked({ ...existing, record: null }, { today: TODAY, enforceForEveryone: false })).toBe(false)
    expect(isRightToWorkBlocked({ ...existing, record: { ...valid, follow_up_date: '2026-12-01' } }, { today: TODAY, enforceForEveryone: false })).toBe(false)
  })

  it('blocks existing staff with no valid check once the switch is on', () => {
    expect(isRightToWorkBlocked({ ...existing, record: null }, { today: TODAY, enforceForEveryone: true })).toBe(true)
  })

  it('does not block existing staff with a valid check even with the switch on', () => {
    expect(isRightToWorkBlocked({ ...existing, record: valid }, { today: TODAY, enforceForEveryone: true })).toBe(false)
  })
})

describe('warning thresholds', () => {
  const today = '2026-12-14'
  const expiryIn = (days: number): string => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

  it('counts whole days', () => {
    expect(daysUntilExpiry('2026-12-14', today)).toBe(0)
    expect(daysUntilExpiry('2027-02-12', today)).toBe(60)
    expect(daysUntilExpiry('2026-12-13', today)).toBe(-1)
  })

  it('warns at exactly 60, 30, 7 and 0 days', () => {
    expect(dueWarningDay(expiryIn(60), today)).toBe(60)
    expect(dueWarningDay(expiryIn(30), today)).toBe(30)
    expect(dueWarningDay(expiryIn(7), today)).toBe(7)
    expect(dueWarningDay(expiryIn(0), today)).toBe(0)
  })

  it('does not warn before 60 days', () => {
    expect(dueWarningDay(expiryIn(61), today)).toBeNull()
    expect(dueWarningDay(expiryIn(400), today)).toBeNull()
  })

  it('sends the smallest threshold reached, so a missed day is caught up', () => {
    expect(dueWarningDay(expiryIn(59), today)).toBe(60)
    expect(dueWarningDay(expiryIn(45), today)).toBe(60)
    expect(dueWarningDay(expiryIn(29), today)).toBe(30)
    expect(dueWarningDay(expiryIn(6), today)).toBe(7)
    expect(dueWarningDay(expiryIn(1), today)).toBe(7)
  })

  it('leaves a lapsed document to the daily list, not a warning', () => {
    expect(dueWarningDay(expiryIn(-1), today)).toBeNull()
  })
})

describe('refusal wording', () => {
  it('uses the words the owner asked for', () => {
    expect(rightToWorkRefusalMessage('Sam')).toBe('No right to work check recorded for Sam. Record it on their employee page first.')
  })

  it('names everyone in one refusal, in order', () => {
    expect(rightToWorkPublishRefusalMessage(['Zed', 'Amy'])).toBe('No right to work check recorded for Amy, Zed. Record it on their employee pages first.')
    expect(rightToWorkPublishRefusalMessage(['Amy'])).toBe(rightToWorkRefusalMessage('Amy'))
  })
})
