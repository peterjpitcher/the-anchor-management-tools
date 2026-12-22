import { describe, it, expect } from 'vitest'

import {
  DATED_CHECKS,
  TEXTED_CHECKS,
  TILL_ALERT_CHECKS,
  TILL_ALERT_SCOPE,
  TILL_ALERT_STATES,
  buildTillAlertText,
  tillAlertSlot,
  tillAlertSubjectTag,
} from './till-alert'

// Letters, digits, spaces and the punctuation the wording uses: all in the GSM-7 basic set.
const PLAIN_GSM7 = /^[A-Za-z0-9 .,:'()-]+$/

const combinations = TILL_ALERT_CHECKS.flatMap((check) =>
  TILL_ALERT_STATES.map((state) => ({ check, state }))
)

function fixtureDate(check: (typeof TILL_ALERT_CHECKS)[number]): string | null {
  return DATED_CHECKS.includes(check) ? '2027-02-15' : null
}

describe('the till alert text', () => {
  it('covers every check and state', () => {
    expect(combinations).toHaveLength(22)
    expect(TILL_ALERT_SCOPE).toBe('write:till_alerts')
  })

  it.each(combinations)('renders cleanly for $check $state', ({ check, state }) => {
    const text = buildTillAlertText(check, state, 7, fixtureDate(check))

    expect(text.trim()).not.toBe('')
    expect(text).not.toMatch(/undefined|NaN|null|Invalid Date|\[object|\{m\}|\{d\}/)
    expect(text).not.toMatch(/\s{2,}/)
    expect(text).toMatch(PLAIN_GSM7)
    expect(text).not.toContain('_')
    expect(text.startsWith('Till alert')).toBe(true)
  })

  it.each(TEXTED_CHECKS.flatMap((check) => TILL_ALERT_STATES.map((state) => ({ check, state }))))(
    'fits one text for $check $state at the largest number of minutes',
    ({ check, state }) => {
      const text = buildTillAlertText(check, state, 100000, fixtureDate(check))
      expect(text.length).toBeLessThanOrEqual(160)
    }
  )

  it('fills the minutes and the date', () => {
    expect(buildTillAlertText('relay_silent', 'raised', 7, null)).toContain('for 7 minutes')
    expect(buildTillAlertText('cashup_refused', 'raised', 0, '2027-02-15')).toContain('for 2027-02-15')
    expect(buildTillAlertText('cashup_waiting', 'raised', 75, '2027-02-15')).toContain(
      'cash-up for 2027-02-15 has waited 75 minutes'
    )
    expect(buildTillAlertText('relay_silent', 'cleared', 12, null)).toContain('after 12 minutes')
  })

  it('never writes a negative number of minutes', () => {
    expect(buildTillAlertText('sync_staff', 'raised', -4, null)).toContain('for 0 minutes')
  })

  it('names an owner and a first action in every raised text', () => {
    for (const check of TILL_ALERT_CHECKS) {
      const text = buildTillAlertText(check, 'raised', 7, fixtureDate(check))
      expect(text).toContain('Owner:')
      expect(text).toContain('First:')
    }
  })

  it('gives every combination its own wording', () => {
    const texts = new Set(combinations.map(({ check, state }) => buildTillAlertText(check, state, 7, fixtureDate(check))))
    expect(texts.size).toBe(combinations.length)
  })

  it('texts only the relay and the refused cash-up', () => {
    expect([...TEXTED_CHECKS]).toEqual(['relay_silent', 'cashup_refused'])
  })

  it('does not text the voucher undo check', () => {
    expect(TEXTED_CHECKS).not.toContain('voucher_undo_waiting')
    expect(buildTillAlertText('voucher_undo_waiting', 'raised', 10, null)).toContain('put back in the management app')
    expect(buildTillAlertText('voucher_undo_waiting', 'cleared', 0, null)).toContain('voucher undos have reached')
  })

  it('report_email_failed is email only, with the wording from the A15 spec', () => {
    expect(TEXTED_CHECKS).not.toContain('report_email_failed')
    expect(buildTillAlertText('report_email_failed', 'raised', 0, null)).toBe(
      "Till alert: a till report email could not be sent. Owner: duty manager. First: open the till's Sync status page and press Retry, or check the management app's email log."
    )
    expect(buildTillAlertText('report_email_failed', 'cleared', 0, null)).toBe(
      'Till alert cleared: till report emails are sending again.'
    )
  })

  it('online_refund_needed is email only, undated, with plain wording', () => {
    expect(TILL_ALERT_CHECKS).toContain('online_refund_needed')
    expect(TEXTED_CHECKS).not.toContain('online_refund_needed')
    expect(DATED_CHECKS).not.toContain('online_refund_needed')
    expect(buildTillAlertText('online_refund_needed', 'raised', 0, null)).toBe(
      'Till alert: a phone payment was taken but could not go on the bill and is being refunded. Owner: duty manager. First: check the till.'
    )
    expect(buildTillAlertText('online_refund_needed', 'cleared', 0, null)).toBe(
      'Till alert cleared: the phone payment refunds have gone back to the customers.'
    )
  })

  it('day_not_closed is email only, dated, with plain wording', () => {
    expect(TILL_ALERT_CHECKS).toContain('day_not_closed')
    expect(TEXTED_CHECKS).not.toContain('day_not_closed')
    expect(DATED_CHECKS).toContain('day_not_closed')
    expect(buildTillAlertText('day_not_closed', 'raised', 0, '2027-02-15')).toBe(
      'Till alert: the till day for 2027-02-15 has not been cashed up. Owner: duty manager. First: open Cashing up on the till.'
    )
    expect(buildTillAlertText('day_not_closed', 'cleared', 0, '2027-02-15')).toBe(
      'Till alert cleared: the day has been cashed up.'
    )
  })

  it('online_capture_stuck is email only, undated, with plain wording', () => {
    expect(TILL_ALERT_CHECKS).toContain('online_capture_stuck')
    expect(TEXTED_CHECKS).not.toContain('online_capture_stuck')
    expect(DATED_CHECKS).not.toContain('online_capture_stuck')
    expect(buildTillAlertText('online_capture_stuck', 'raised', 15, null)).toBe(
      'Till alert: a phone payment has not gone through after 15 minutes, so the day cannot be cashed up. Owner: duty manager. First: open the bill on the till.'
    )
    expect(buildTillAlertText('online_capture_stuck', 'cleared', 0, null)).toBe(
      'Till alert cleared: the stuck phone payment has been settled.'
    )
  })

  it('tags the subject, never with the PayPal default', () => {
    expect(tillAlertSubjectTag('raised')).toBe('TILL ALERT')
    expect(tillAlertSubjectTag('cleared')).toBe('TILL ALERT CLEARED')
  })
})

describe('the ten minute slot', () => {
  const T0 = Date.UTC(2027, 1, 15, 12, 0, 0)

  it('is the same inside one ten minute window and new after it', () => {
    const first = tillAlertSlot('relay_silent', 'raised', T0)
    expect(tillAlertSlot('relay_silent', 'raised', T0 + 9 * 60 * 1000)).toBe(first)
    expect(tillAlertSlot('relay_silent', 'raised', T0 + 10 * 60 * 1000)).not.toBe(first)
  })

  it('differs by check and by state', () => {
    const base = tillAlertSlot('relay_silent', 'raised', T0)
    expect(tillAlertSlot('cashup_refused', 'raised', T0)).not.toBe(base)
    expect(tillAlertSlot('relay_silent', 'cleared', T0)).not.toBe(base)
  })
})
