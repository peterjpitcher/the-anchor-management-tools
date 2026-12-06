// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))

import { GUEST, STAFF } from '@/lib/brand/palette'
import {
  buildUploadedCompletedEmail,
  buildUploadedOwnerCopyEmail,
  buildUploadedReminderEmail,
  buildUploadedRequestEmail,
  buildUploadedWithdrawnEmail,
  type SigningEmail,
} from '@/lib/signing/uploads/emails'
import type { SigningBrand } from '@/lib/signing/types'

const BRANDS: SigningBrand[] = ['staff', 'guest']
const TITLE = 'Supply Agreement 2027'
const LINK = 'https://management.example.test/sign/abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'
const COPY = 'https://management.example.test/api/signing/copy/11111111-1111-4111-8111-111111111111.1799999999.sig'
const EXPIRES = '2027-01-03T10:00:00.000Z'
const EM_DASH = String.fromCharCode(0x2014)

/** Every fixture, under both brands, so one loop can hold them all to the same rules. */
function everyEmail(brand: SigningBrand): Array<{ name: string; email: SigningEmail }> {
  const request = { brand, recipientName: 'Sam Example', title: TITLE, signingUrl: LINK, expiresAt: EXPIRES }
  return [
    { name: 'request', email: buildUploadedRequestEmail({ ...request, senderName: 'Pat Owner', message: 'Thanks for your patience.\nPlease sign by the end of the month.' }) },
    { name: 'request, no sender or message', email: buildUploadedRequestEmail({ ...request, senderName: null, message: null }) },
    { name: 'reminder', email: buildUploadedReminderEmail({ ...request, senderName: 'Pat Owner', message: null }) },
    { name: 'completed, attached', email: buildUploadedCompletedEmail({ brand, recipientName: 'Sam Example', title: TITLE, attached: true, copyUrl: null }) },
    { name: 'completed, link', email: buildUploadedCompletedEmail({ brand, recipientName: 'Sam Example', title: TITLE, attached: false, copyUrl: COPY }) },
    { name: 'owner copy, attached', email: buildUploadedOwnerCopyEmail({ brand, title: TITLE, signerNames: ['Sam Example', 'Jo Other'], attached: true, copyUrl: null }) },
    { name: 'owner copy, link', email: buildUploadedOwnerCopyEmail({ brand, title: TITLE, signerNames: ['Sam Example'], attached: false, copyUrl: COPY }) },
    { name: 'withdrawn, reason', email: buildUploadedWithdrawnEmail({ brand, recipientName: 'Sam Example', title: TITLE, senderName: 'Pat Owner', reason: 'The price changed.' }) },
    { name: 'withdrawn, no reason', email: buildUploadedWithdrawnEmail({ brand, recipientName: 'Sam Example', title: TITLE, senderName: null, reason: null }) },
  ]
}

const WEEKDAY = /\b(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day\b/

/** Links belong to whichever app serves them; the brand check is about the words and colours. */
function withoutUrls(value: string): string {
  return value.replace(/https?:\/\/[^\s"'<>)]+/g, '')
}

describe.each(BRANDS)('uploaded document emails, %s brand', (brand) => {
  const emails = everyEmail(brand)

  it.each(emails.map((entry) => [entry.name, entry.email] as const))('%s has no holes', (_name, email) => {
    for (const part of [email.subject, email.text, email.html]) {
      expect(part).not.toMatch(/undefined|Invalid Date|NaN|\bnull\b/)
      expect(part).toContain(TITLE)
      expect(part).not.toContain(EM_DASH)
    }
    expect(email.subject.length).toBeGreaterThan(0)
    expect(email.subject).not.toMatch(/[\r\n]/)
    // No weekday is ever named: dates are given as dates.
    expect(email.text).not.toMatch(WEEKDAY)
  })

  it('shows the expiry as a real date, in London time', () => {
    const request = emails.find((entry) => entry.name === 'request')!.email
    expect(request.text).toContain('It works until 3 January 2027.')
    expect(request.html).toContain('3 January 2027')
    const lateEvening = buildUploadedRequestEmail({
      brand, recipientName: 'Sam', title: TITLE, signingUrl: LINK, expiresAt: '2026-07-01T23:30:00.000Z', senderName: null, message: null,
    })
    // 23:30 UTC on 1 July is half past midnight on 2 July in London.
    expect(lateEvening.text).toContain('2 July 2026')
  })

  it('puts the owner message in a clearly separate block and escapes it', () => {
    const email = buildUploadedRequestEmail({
      brand, recipientName: 'Sam', title: TITLE, signingUrl: LINK, expiresAt: EXPIRES, senderName: 'Pat Owner',
      message: 'Hello <script>alert(1)</script> & "quotes"',
    })
    expect(email.html).not.toContain('<script')
    expect(email.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;')
    expect(email.text).toContain('A note from Pat Owner:')
    expect(email.text).toContain('> Hello <script>alert(1)</script> & "quotes"')
    expect(email.html).toContain('border-left')
  })

  it('names who it is from, and falls back to the business when the owner is unknown', () => {
    const named = emails.find((entry) => entry.name === 'request')!.email
    expect(named.text).toContain('Pat Owner at ')
    const unnamed = emails.find((entry) => entry.name === 'request, no sender or message')!.email
    expect(unnamed.text).not.toContain(' at ')
    expect(unnamed.text).not.toContain('A note from')
  })

  it('escapes the title and the recipient name everywhere they are printed', () => {
    const email = buildUploadedRequestEmail({
      brand, recipientName: 'Sam <b>Example</b>', title: 'A <i>Deal</i> & Co', signingUrl: LINK, expiresAt: EXPIRES, senderName: '<u>Pat</u>', message: null,
    })
    expect(email.html).not.toMatch(/<(i|b|u)>/)
    expect(email.html).toContain('A &lt;i&gt;Deal&lt;/i&gt; &amp; Co')
    expect(email.subject).toBe('Please sign: A <i>Deal</i> & Co')
  })

  it('keeps a line break in the title out of the subject', () => {
    const email = buildUploadedRequestEmail({
      brand, recipientName: 'Sam', title: 'Line one\r\nBcc: someone@example.com', signingUrl: LINK, expiresAt: EXPIRES, senderName: null, message: null,
    })
    expect(email.subject).not.toMatch(/[\r\n]/)
  })

  it('the reminder is the request with the reminder wording, and says the link is new', () => {
    const input = { brand, recipientName: 'Sam Example', title: TITLE, signingUrl: LINK, expiresAt: EXPIRES, senderName: 'Pat Owner', message: null }
    const viaFlag = buildUploadedRequestEmail({ ...input, isReminder: true })
    expect(buildUploadedReminderEmail(input)).toEqual(viaFlag)
    expect(viaFlag.subject).toBe(`Reminder: ${TITLE}`)
    expect(viaFlag.text).toContain('Any link we sent you before no longer works.')
  })

  it('a copy too large to attach says so and carries the link; an attached one says it is attached', () => {
    const linked = emails.find((entry) => entry.name === 'completed, link')!.email
    expect(linked.text).toContain('too large to attach')
    expect(linked.text).toContain(COPY)
    expect(linked.html).toContain(`href="${COPY}"`)
    expect(linked.text).toContain('30 days')
    const attached = emails.find((entry) => entry.name === 'completed, attached')!.email
    expect(attached.text).toContain('Your copy is attached.')
    expect(attached.text).not.toContain('http')
  })

  it('the owner copy lists who signed', () => {
    const owner = emails.find((entry) => entry.name === 'owner copy, attached')!.email
    expect(owner.text).toContain('signed by Sam Example and Jo Other')
  })

  it('refuses to build with no title, no link or a date that is not a date', () => {
    const good = { brand, recipientName: 'Sam', title: TITLE, signingUrl: LINK, expiresAt: EXPIRES, senderName: null, message: null }
    expect(() => buildUploadedRequestEmail({ ...good, title: '   ' })).toThrow()
    expect(() => buildUploadedRequestEmail({ ...good, signingUrl: '' })).toThrow()
    expect(() => buildUploadedRequestEmail({ ...good, signingUrl: 'javascript:alert(1)' })).toThrow()
    expect(() => buildUploadedRequestEmail({ ...good, expiresAt: 'not a date' })).toThrow()
    expect(() => buildUploadedCompletedEmail({ brand, recipientName: 'Sam', title: '', attached: true, copyUrl: null })).toThrow()
    expect(() => buildUploadedCompletedEmail({ brand, recipientName: 'Sam', title: TITLE, attached: false, copyUrl: null })).toThrow()
    expect(() => buildUploadedCompletedEmail({ brand, recipientName: 'Sam', title: TITLE, attached: false, copyUrl: '' })).toThrow()
    expect(() => buildUploadedOwnerCopyEmail({ brand, title: TITLE, signerNames: [], attached: false, copyUrl: null })).toThrow()
    expect(() => buildUploadedWithdrawnEmail({ brand, recipientName: 'Sam', title: ' ', senderName: null, reason: null })).toThrow()
  })
})

describe('the two brands never show each other', () => {
  it('an Anchor email carries nothing of Orange Jelly: name, colours or wordmark', () => {
    for (const { name, email } of everyEmail('guest')) {
      for (const part of [email.subject, withoutUrls(email.text), withoutUrls(email.html)]) {
        expect(part, name).not.toMatch(/orange\s*jelly/i)
      }
      expect(email.html, name).not.toContain('orange-jelly')
      expect(email.html.toLowerCase(), name).not.toContain(STAFF.primary.toLowerCase())
      expect(email.html, name).toContain('the-anchor-pub-logo')
      expect(email.html, name).toContain('The Anchor, Stanwell Moor Village')
    }
    const request = everyEmail('guest')[0].email
    expect(request.html.toLowerCase()).toContain(GUEST.green.toLowerCase())
    expect(request.text).toContain('The Anchor')
    expect(request.text).toContain('call us on')
  })

  it('an Orange Jelly email carries nothing of The Anchor: name, colours or mark', () => {
    for (const { name, email } of everyEmail('staff')) {
      for (const part of [email.subject, withoutUrls(email.text), withoutUrls(email.html)]) {
        expect(part, name).not.toMatch(/anchor/i)
      }
      expect(email.html.toLowerCase(), name).not.toContain(GUEST.green.toLowerCase())
      expect(email.html.toLowerCase(), name).not.toContain(GUEST.buttonBg.toLowerCase())
      expect(email.html, name).toContain('orange-jelly/logo-horizontal.png')
    }
    const request = everyEmail('staff')[0].email
    expect(request.html.toLowerCase()).toContain(STAFF.primary.toLowerCase())
    expect(request.text).toContain('Orange Jelly Limited')
  })
})
