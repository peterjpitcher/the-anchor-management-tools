import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildExpiryWarningsEmail, buildMissingChecksEmail, formatRightToWorkDate } from '@/lib/employees/right-to-work-emails'

/**
 * Both right to work emails, rendered with fixture data. They must never carry `undefined`,
 * `NaN`, `Invalid Date` or `[object`, because those have reached real people before. Set
 * RTW_SAMPLE_DIR to write the samples to disk for a human to read.
 */

const APP_URL = 'https://management.orangejelly.co.uk'
const TODAY = '2026-12-14'
const BAD = /undefined|NaN|Invalid Date|\[object|null/

const missing = buildMissingChecksEmail({
  today: TODAY,
  appUrl: APP_URL,
  items: [
    { employeeId: '11111111-1111-4111-8111-111111111111', name: 'Zoe O\'Neil', reason: 'no_record', blocked: true },
    { employeeId: '22222222-2222-4222-8222-222222222222', name: 'Amy <b>Brown</b>', reason: 'no_method', blocked: false },
    { employeeId: '33333333-3333-4333-8333-333333333333', name: 'Carl Dunn', reason: 'expired', expiredOn: '2026-12-01', blocked: false },
  ],
})

const expiry = buildExpiryWarningsEmail({
  today: TODAY,
  appUrl: APP_URL,
  items: [
    { employeeId: '44444444-4444-4444-8444-444444444444', name: 'Bea Cole', expiresOn: '2027-02-12', daysLeft: 60, threshold: 60 },
    { employeeId: '55555555-5555-4555-8555-555555555555', name: 'Dan Ellis', expiresOn: '2026-12-14', daysLeft: 0, threshold: 0 },
    { employeeId: '66666666-6666-4666-8666-666666666666', name: 'Eve Fox', expiresOn: '2026-12-15', daysLeft: 1, threshold: 7 },
  ],
})

describe('right to work emails', () => {
  it('renders the daily list without placeholders', () => {
    for (const part of [missing.subject, missing.text, missing.html]) expect(part).not.toMatch(BAD)
    expect(missing.subject).toBe('Right to work: 3 members of staff have no valid check recorded')
    expect(missing.text).toContain('Amy <b>Brown</b>: a right to work record exists but no check method is recorded')
    expect(missing.text).toContain('Carl Dunn: right to work expired on Tuesday 1 December 2026')
    expect(missing.text).toContain('Zoe O\'Neil: no right to work check recorded (cannot be rostered or clock in)')
    expect(missing.text).toContain(`${APP_URL}/employees/11111111-1111-4111-8111-111111111111`)
  })

  it('escapes names in the HTML', () => {
    expect(missing.html).toContain('Amy &lt;b&gt;Brown&lt;/b&gt;')
    expect(missing.html).not.toContain('<b>Brown')
    expect(missing.html).toContain('Zoe O&#39;Neil')
  })

  it('says one person in the singular', () => {
    const one = buildMissingChecksEmail({ today: TODAY, appUrl: APP_URL, items: [{ employeeId: 'x', name: 'Sam Lee', reason: 'no_record', blocked: false }] })
    expect(one.subject).toBe('Right to work: 1 member of staff has no valid check recorded')
  })

  it('renders the expiry warnings without placeholders, soonest first', () => {
    for (const part of [expiry.subject, expiry.text, expiry.html]) expect(part).not.toMatch(BAD)
    expect(expiry.subject).toBe('Right to work: 3 permissions to work are about to run out')
    const order = ['Dan Ellis', 'Eve Fox', 'Bea Cole'].map((name) => expiry.text.indexOf(name))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(expiry.text).toContain('Dan Ellis: expires today (Monday 14 December 2026)')
    expect(expiry.text).toContain('Eve Fox: expires tomorrow (Tuesday 15 December 2026)')
    expect(expiry.text).toContain('Bea Cole: expires in 60 days (Friday 12 February 2027)')
  })

  it('names the person in a one-person expiry subject', () => {
    const one = buildExpiryWarningsEmail({ today: TODAY, appUrl: APP_URL, items: [{ employeeId: 'x', name: 'Sam Lee', expiresOn: '2027-01-13', daysLeft: 30, threshold: 30 }] })
    expect(one.subject).toBe("Right to work: Sam Lee's permission expires in 30 days")
  })

  it('formats dates on the London calendar', () => {
    expect(formatRightToWorkDate('2026-12-14')).toBe('Monday 14 December 2026')
    expect(formatRightToWorkDate('2026-07-01')).toBe('Wednesday 1 July 2026')
  })

  it('writes samples when asked', () => {
    const dir = process.env.RTW_SAMPLE_DIR
    if (!dir) return
    mkdirSync(dir, { recursive: true })
    for (const [name, email] of [['missing-checks', missing], ['expiry-warnings', expiry]] as const) {
      writeFileSync(path.join(dir, `${name}.txt`), `Subject: ${email.subject}\n\n${email.text}\n`)
      writeFileSync(path.join(dir, `${name}.html`), email.html)
    }
  })
})
