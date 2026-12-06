import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { buildEnquiryAcknowledgementEmail } from '@/lib/email/private-booking-emails'

/**
 * The acknowledgement a website enquiry gets by email. Rendered with a name and without, because
 * a template that prints a missing value has reached customers before.
 */
const BAD_VALUES = /undefined|null|NaN|Invalid Date|\[object Object\]/

describe('the enquiry acknowledgement email', () => {
  it.each([
    ['with a first name', 'Sam'],
    ['with no name', null],
    ['with a blank name', '  '],
  ])('renders cleanly %s', (_label, firstName) => {
    const email = buildEnquiryAcknowledgementEmail({ bookingId: 'booking-1', firstName })

    expect(email.subject).toBe("We've got your enquiry")
    for (const part of [email.subject, email.text, email.html]) {
      expect(part).toBeTruthy()
      expect(part).not.toMatch(BAD_VALUES)
    }
    expect(email.text).toContain("we've got your request and we'll call you back")
    expect(email.text).toContain('01753 682707')
  })

  it('greets by name when there is one', () => {
    const email = buildEnquiryAcknowledgementEmail({ bookingId: 'booking-1', firstName: 'Sam' })
    expect(email.text).toContain('Sam')
  })
})
