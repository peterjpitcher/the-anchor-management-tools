import { createHmac } from 'crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  generateCalendarToken,
  generateRotaFeedToken,
  verifyCalendarToken,
  verifyRotaFeedToken,
} from '@/lib/portal/calendar-token'

const SECRET = 'test-calendar-secret'
const EMPLOYEE = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'

/** The token as it was built before link versions existed. */
function legacy(subject: string): string {
  return createHmac('sha256', SECRET).update(subject).digest('hex').slice(0, 32)
}

describe('calendar link tokens', () => {
  const saved = { cal: process.env.CALENDAR_TOKEN_SECRET }

  beforeEach(() => {
    process.env.CALENDAR_TOKEN_SECRET = SECRET
  })

  afterEach(() => {
    if (saved.cal === undefined) delete process.env.CALENDAR_TOKEN_SECRET
    else process.env.CALENDAR_TOKEN_SECRET = saved.cal
  })

  it('version 0 (and the default) is exactly the original link, so existing links keep working', () => {
    expect(generateCalendarToken(EMPLOYEE)).toBe(legacy(EMPLOYEE))
    expect(generateCalendarToken(EMPLOYEE, 0)).toBe(legacy(EMPLOYEE))
    expect(generateCalendarToken(EMPLOYEE, null)).toBe(legacy(EMPLOYEE))
    expect(generateRotaFeedToken(USER)).toBe(legacy(`rota-feed:${USER}`))
    expect(verifyCalendarToken(EMPLOYEE, legacy(EMPLOYEE), 0)).toBe(true)
    expect(verifyRotaFeedToken(USER, legacy(`rota-feed:${USER}`), 0)).toBe(true)
  })

  it('a reset (new version) gives a new token and the old one stops verifying', () => {
    const original = generateCalendarToken(EMPLOYEE, 0)
    const reset = generateCalendarToken(EMPLOYEE, 1)

    expect(reset).not.toBe(original)
    expect(reset).toHaveLength(32)
    expect(verifyCalendarToken(EMPLOYEE, original, 1)).toBe(false)
    expect(verifyCalendarToken(EMPLOYEE, reset, 1)).toBe(true)
    expect(verifyCalendarToken(EMPLOYEE, generateCalendarToken(EMPLOYEE, 2), 1)).toBe(false)
  })

  it('a rota feed reset works the same way and never collides with a portal token', () => {
    const original = generateRotaFeedToken(USER, 0)
    const reset = generateRotaFeedToken(USER, 1)

    expect(verifyRotaFeedToken(USER, original, 1)).toBe(false)
    expect(verifyRotaFeedToken(USER, reset, 1)).toBe(true)
    expect(generateRotaFeedToken(USER, 1)).not.toBe(generateCalendarToken(USER, 1))
  })

  it('refuses a token of the wrong length or for another person', () => {
    expect(verifyCalendarToken(EMPLOYEE, 'short', 0)).toBe(false)
    expect(verifyCalendarToken(USER, generateCalendarToken(EMPLOYEE, 0), 0)).toBe(false)
  })
})
