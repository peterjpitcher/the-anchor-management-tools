// @vitest-environment node
// Every automatic staff document email and the pay change notice, rendered with fixture data and
// refused if they hold undefined, NaN, Invalid Date or a zero amount. Set ONBOARDING_SAMPLE_DIR to
// write the rendered files out for a person to open.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { formatHourlyRate, generatePayChangeNoticeHTML } from '@/lib/signing/documents/pay-change-notice'
import {
  assertCleanEmail,
  buildNewStarterProblemsEmail,
  buildOutstandingStaffDocumentsEmail,
  buildPayRatesReminderEmail,
  buildStaffDocumentExpiredEmail,
} from '@/lib/signing/staff-notice-emails'
import { payChangeNoticeWording } from '@/lib/signing/pay-change-notice-wording'

const SAMPLE_DIR = process.env.ONBOARDING_SAMPLE_DIR
function sample(name: string, content: string): void {
  if (!SAMPLE_DIR) return
  mkdirSync(SAMPLE_DIR, { recursive: true })
  writeFileSync(join(SAMPLE_DIR, name), content)
}

const URL = 'https://management.example.test/employees/11111111-1111-4111-8111-111111111111'

describe('the staff document emails', () => {
  it('names exactly what is blocked and links to the record', () => {
    const built = buildNewStarterProblemsEmail({
      employeeName: 'Sam Example',
      employeeUrl: URL,
      problems: [
        { document: 'Worker agreement', fix: 'add these to their record: home address and post code; hourly rate (set it on the Pay tab).' },
        { document: '48-hour week opt-out', fix: 'The "Working time opt-out" template is switched off.' },
      ],
    })
    assertCleanEmail(built)
    expect(built.subject).toBe('Documents not sent: Sam Example')
    expect(built.text).toContain('home address and post code; hourly rate (set it on the Pay tab)')
    expect(built.text).toContain(URL)
    expect(built.html).toContain(URL)
    expect(built.text).toContain('never more than one a day')
    sample('email-new-starter-blocked.html', built.html)
  })

  it('says to send an under 18 agreement by hand', () => {
    const built = buildNewStarterProblemsEmail({
      employeeName: 'Alex Young',
      employeeUrl: URL,
      problems: [{ document: 'Worker agreement', fix: 'they are under 18, so a parent or guardian signs too.', retry: false }],
    })
    assertCleanEmail(built)
    expect(built.text).toContain('(Send it from their Signing tab.)')
    expect(built.text).not.toContain('sends it by itself')
  })

  it('words the 18th birthday email for the day, not for onboarding', () => {
    const built = buildNewStarterProblemsEmail({
      employeeName: 'Sam Example',
      employeeUrl: URL,
      problems: [{ document: 'Alcohol sales authorisation', fix: 'There is no email address on their record.' }],
      occasion: { kind: 'eighteenth_birthday', date: '2026-12-13' },
    })
    assertCleanEmail(built)
    expect(built.text).toContain('turned 18 on 13 December 2026')
    expect(built.text).not.toContain('finished onboarding')
    expect(built.text).toContain('send anything still missing from their Signing tab')
    sample('email-eighteenth-blocked.html', built.html)
  })

  it('lists every outstanding document with its dates', () => {
    const built = buildOutstandingStaffDocumentsEmail({
      today: '2026-12-13',
      documents: [
        { person: 'Sam Example', document: 'Zero-hours casual worker agreement', sentAt: '2026-12-01T10:00:00.000Z', lastReminderAt: '2026-12-08T09:30:00.000Z', url: URL },
        { person: 'Alex Young', document: 'Staff handbook and privacy notice', sentAt: '2026-12-10T10:00:00.000Z', lastReminderAt: null, url: URL },
      ],
    })
    assertCleanEmail(built)
    expect(built.subject).toBe('Staff documents outstanding: 2')
    expect(built.text).toContain('Sam Example: Zero-hours casual worker agreement. Sent 1 December 2026; last reminder 8 December 2026.')
    expect(built.text).toContain('Alex Young: Staff handbook and privacy notice. Sent 10 December 2026; no reminder yet.')
    sample('email-outstanding.html', built.html)
  })

  it('says one is outstanding in the singular', () => {
    const built = buildOutstandingStaffDocumentsEmail({
      today: '2026-12-13',
      documents: [{ person: 'Sam Example', document: 'Staff handbook', sentAt: '2026-12-10T10:00:00.000Z', lastReminderAt: null, url: URL }],
    })
    expect(built.text).toContain('1 staff document is still waiting')
  })

  it('says a staff document expired, with when it was sent', () => {
    const built = buildStaffDocumentExpiredEmail({ person: 'Sam Example', document: 'Staff handbook and privacy notice', sentAt: '2026-11-10T10:00:00.000Z', employeeUrl: URL })
    assertCleanEmail(built)
    expect(built.subject).toBe('Not signed in time: Staff handbook and privacy notice (Sam Example)')
    expect(built.text).toContain('sent on 10 November 2026')
    sample('email-expired.html', built.html)
  })

  it('names the bands whose rates are missing and the days to go', () => {
    const built = buildPayRatesReminderEmail({ year: 2027, payRatesUrl: 'https://management.example.test/settings/pay-bands', daysToGo: 21, missingBands: ['Under 18', '21 and over'] })
    assertCleanEmail(built)
    expect(built.subject).toBe('Enter the new pay rates before 1 April 2027')
    expect(built.text).toContain('Under 18, 21 and over')
    expect(built.text).toContain('in 21 days')
    sample('email-pay-rates-reminder.html', built.html)
    expect(buildPayRatesReminderEmail({ year: 2027, payRatesUrl: 'x', daysToGo: 1, missingBands: ['A'] }).text).toContain('in 1 day.')
  })

  it('refuses a notice with a value that is not real', () => {
    const bad = buildStaffDocumentExpiredEmail({ person: 'Sam Example', document: 'undefined', sentAt: '2026-11-10T10:00:00.000Z', employeeUrl: URL })
    expect(() => assertCleanEmail(bad)).toThrow()
    const nan = buildOutstandingStaffDocumentsEmail({ today: '2026-12-13', documents: [{ person: 'NaN', document: 'x', sentAt: '2026-12-10T10:00:00.000Z', lastReminderAt: null, url: URL }] })
    expect(() => assertCleanEmail(nan)).toThrow()
    // A person who is really called Nan or Null must not stop the whole list going out.
    const nameLike = buildOutstandingStaffDocumentsEmail({ today: '2026-12-13', documents: [{ person: 'Nan Null', document: 'Staff handbook', sentAt: '2026-12-10T10:00:00.000Z', lastReminderAt: null, url: URL }] })
    expect(() => assertCleanEmail(nameLike)).not.toThrow()
    const date = buildStaffDocumentExpiredEmail({ person: 'Sam', document: 'x', sentAt: 'not a date', employeeUrl: URL })
    expect(() => assertCleanEmail(date)).toThrow()
  })
})

describe('the pay change notice', () => {
  const fixture = {
    year: '2027',
    initials: 'SE',
    workerName: 'Sam Example',
    oldRate: 10.85,
    newRate: 12.71,
    effectiveDate: '2027-04-01',
    reason: 'age_band_rate' as const,
    logoUrl: 'data:image/png;base64,AAAA',
  }

  it('states the old rate, the new rate, the start date and that nothing else changes', () => {
    const html = generatePayChangeNoticeHTML(fixture)
    expect(html).toContain('£10.85')
    expect(html).toContain('£12.71')
    expect(html).toContain('from <b>1 April 2027</b>')
    expect(html).toContain('Everything else in your staff agreement is unchanged')
    expect(html).toContain('The hourly rate for your age band has changed.')
    expect(html).toContain('<!--signing-slot:pay-change-notice:worker-->')
    expect(html).not.toMatch(/undefined|NaN|Invalid Date|£0\.00/)
    sample('pay-change-notice.html', html)
  })

  it('says why, for a personal rate and a birthday', () => {
    expect(generatePayChangeNoticeHTML({ ...fixture, reason: 'personal_rate' })).toContain('Your personal hourly rate has changed.')
    expect(generatePayChangeNoticeHTML({ ...fixture, reason: 'age_band_birthday' })).toContain('moved into a different age band')
  })

  it('refuses a rate that is zero, missing or not a number', () => {
    expect(() => generatePayChangeNoticeHTML({ ...fixture, oldRate: 0 })).toThrow('real hourly rate')
    expect(() => generatePayChangeNoticeHTML({ ...fixture, newRate: Number.NaN })).toThrow('real hourly rate')
    expect(() => generatePayChangeNoticeHTML({ ...fixture, newRate: undefined as unknown as number })).toThrow('real hourly rate')
    expect(() => formatHourlyRate(-1)).toThrow()
  })

  it('refuses a notice for a rate that did not change, or with no real date or name', () => {
    expect(() => generatePayChangeNoticeHTML({ ...fixture, newRate: 10.85 })).toThrow('only for a rate that has changed')
    expect(() => generatePayChangeNoticeHTML({ ...fixture, effectiveDate: 'soon' })).toThrow('real start date')
    expect(() => generatePayChangeNoticeHTML({ ...fixture, workerName: '  ' })).toThrow('name')
  })

  it('has acknowledge wording that does not ask for agreement', () => {
    expect(payChangeNoticeWording({ title: 'x' } as never)).toBe('I confirm that I have read this notice of a change to my rate of pay.')
  })
})
