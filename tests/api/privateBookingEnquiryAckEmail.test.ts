import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertCleanText } from '../mocks/emailRenderChecks'

/**
 * The acknowledgement of a website enquiry that asked for a call back goes by email first (owner
 * decision, 5 December 2026): an email when the enquiry gave a usable address, a text only when it
 * gave none or the email failed. The route's answer to the website must not change at all.
 * sendSMS and the email path are mocked: nothing here sends.
 */

const ADMIN_CLIENT = { __brand: 'admin-client' }
const auditInsert = vi.hoisted(() => vi.fn())
// private_booking_audit: the acknowledgement note and the staff alert counter rows are inserts;
// the staff alert cap counts come back as zero, so every alert here is under the cap.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    ...ADMIN_CLIENT,
    from: () => {
      const builder: any = {
        select: () => builder,
        eq: () => builder,
        gte: () => builder,
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ count: 0, error: null }).then(resolve),
        insert: auditInsert,
      }
      return builder
    },
  }),
}))

// after() runs its callback once the response has gone; here it is collected and run by the test.
const afterCallbacks = vi.hoisted(() => [] as Array<() => unknown>)
const after = vi.hoisted(() => vi.fn((callback: () => unknown) => { afterCallbacks.push(callback) }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after,
}))

const createBooking = vi.fn()
vi.mock('@/services/private-bookings', () => ({
  PrivateBookingService: { createBooking: (...args: unknown[]) => createBooking(...args) },
}))

const claimIdempotencyKey = vi.hoisted(() => vi.fn())
const persistIdempotencyResponse = vi.hoisted(() => vi.fn())
const computeIdempotencyRequestHash = vi.hoisted(() => vi.fn((payload: unknown) => JSON.stringify(payload)))
vi.mock('@/lib/api/idempotency', () => ({
  getIdempotencyKey: () => 'test-idempotency-key',
  computeIdempotencyRequestHash,
  claimIdempotencyKey,
  persistIdempotencyResponse,
  releaseIdempotencyClaim: vi.fn().mockResolvedValue(undefined),
  markIdempotencyClaimCommitted: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/api/booking-rate-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/booking-rate-limits')>()),
  limitBookingAttempt: vi.fn().mockResolvedValue(null),
}))

vi.mock('@/lib/api/auth', () => ({
  getApiKeyAuthState: vi.fn().mockResolvedValue('authenticated'),
  withApiAuth: vi.fn(
    async (handler: (request: Request) => Promise<Response>, _permissions: string[], request: Request) =>
      handler(request)
  ),
}))

vi.mock('@/lib/analytics/events', () => ({ recordAnalyticsEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/communications/web-enquiry', () => ({
  recordPrivateBookingWebEnquiryCommunication: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/private-bookings/manager-notifications', () => ({
  sendManagerPrivateBookingCreatedEmail: vi.fn().mockResolvedValue({ sent: true }),
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/consent/apply-booking-consent-safe', () => ({
  applyBookingContactConsentSafe: vi.fn().mockResolvedValue(undefined),
}))

// The send path underneath sendWebEnquiryTexts, so a rejected send is exercised for real.
const sendSMS = vi.hoisted(() => vi.fn())
vi.mock('@/lib/twilio', () => ({ sendSMS }))
vi.mock('@/lib/unified-job-queue', () => ({ jobQueue: { enqueue: vi.fn().mockResolvedValue({ success: true }) } }))

const { error } = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error, info: vi.fn() } }))

// The email-first path underneath the acknowledgement. Its own behaviour is tested in
// tests/lib/privateBookingMessenger.test.ts; here only what the enquiry asks of it matters.
const attemptPrivateBookingEmail = vi.hoisted(() => vi.fn())
const finishPrivateBookingEmailFirstDelivery = vi.hoisted(() => vi.fn())
vi.mock('@/lib/private-bookings/email-first', () => ({ attemptPrivateBookingEmail, finishPrivateBookingEmailFirstDelivery }))

import { POST } from '@/app/api/private-booking-enquiry/route'


function enquiry(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/private-booking-enquiry', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test-key' },
    body: JSON.stringify(body),
  })
}

const BASE = {
  phone: '+447700900123',
  name: 'Alex Example',
  event_type: 'Wake',
  callback_requested: true,
  communication_consent: { service_contact_notice_shown: true },
}
const WITH_EMAIL = { ...BASE, email: 'alex@example.com' }

const STAFF = '+447700900201'
const savedNumbers = process.env.PRIVATE_BOOKINGS_ENQUIRY_ALERT_SMS

async function runAfterWork(): Promise<void> {
  const callbacks = afterCallbacks.splice(0)
  for (const callback of callbacks) await callback()
}

const ackTexts = (): unknown[][] => sendSMS.mock.calls.filter((call) => call[2]?.metadata?.template_key === 'private_booking_enquiry_ack')

beforeEach(() => {
  vi.clearAllMocks()
  afterCallbacks.length = 0
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-17T14:00:00.000Z'))
  process.env.PRIVATE_BOOKINGS_ENQUIRY_ALERT_SMS = STAFF
  claimIdempotencyKey.mockResolvedValue({ state: 'claimed' })
  persistIdempotencyResponse.mockResolvedValue(undefined)
  createBooking.mockResolvedValue({ id: 'pb-test-1', customer_id: 'cust-test-1', booking_reference: 'PB-TEST-1' })
  auditInsert.mockResolvedValue({ error: null })
  sendSMS.mockResolvedValue({ success: true, sid: 'SM-test' })
  attemptPrivateBookingEmail.mockResolvedValue({ status: 'sent', deliveryId: 'd-1', emailMessageId: 'm-1', recipientSource: 'contact_email', to: 'alex@example.com' })
  finishPrivateBookingEmailFirstDelivery.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  if (savedNumbers === undefined) delete process.env.PRIVATE_BOOKINGS_ENQUIRY_ALERT_SMS
  else process.env.PRIVATE_BOOKINGS_ENQUIRY_ALERT_SMS = savedNumbers
})

describe('the acknowledgement goes by email first', () => {
  it('emails the address given, and sends the customer no text', async () => {
    await POST(enquiry(WITH_EMAIL) as never)
    await runAfterWork()

    expect(attemptPrivateBookingEmail).toHaveBeenCalledOnce()
    const input = attemptPrivateBookingEmail.mock.calls[0][0]
    expect(input.booking).toEqual({ id: 'pb-test-1', customer_id: 'cust-test-1', contact_email: 'alex@example.com' })
    expect(input).toMatchObject({ templateKey: 'private_booking_enquiry_ack', triggerType: 'web_enquiry_callback', delayedFallbackAllowed: false })
    expect(input.content.subject).toBe("We've got your enquiry")
    expect(input.content.text).toContain("Thanks, we've got your request and we'll call you back.")
    expect(input.content.text).toContain('Need us sooner? Call us on 01753 682707.')
    expect(ackTexts()).toHaveLength(0)
    expect(finishPrivateBookingEmailFirstDelivery).not.toHaveBeenCalled()
    // The staff alert is a text to staff mobiles and is unchanged.
    expect(sendSMS).toHaveBeenCalledTimes(1)
    expect(sendSMS.mock.calls[0][0]).toBe(STAFF)
  })

  it('texts as before when the enquiry gave no email address, and never tries the email', async () => {
    await POST(enquiry(BASE) as never)
    await runAfterWork()

    expect(attemptPrivateBookingEmail).not.toHaveBeenCalled()
    expect(ackTexts()).toHaveLength(1)
    expect(ackTexts()[0][1]).toBe("The Anchor: thanks Alex, we've got your request and we'll call you back. Need us sooner? Call 01753 682707.")
  })

  it('texts when the address is not usable (suppressed or bounced before)', async () => {
    attemptPrivateBookingEmail.mockResolvedValue({ status: 'no_usable_address', reason: 'suppressed' })
    await POST(enquiry(WITH_EMAIL) as never)
    await runAfterWork()

    expect(ackTexts()).toHaveLength(1)
    // Nothing was tried by email, so there is no delivery to finish.
    expect(finishPrivateBookingEmailFirstDelivery).not.toHaveBeenCalled()
  })

  it('texts when the email fails, and records the text on the email delivery', async () => {
    attemptPrivateBookingEmail.mockResolvedValue({ status: 'failed', deliveryId: 'd-9', error: 'provider said no' })
    await POST(enquiry(WITH_EMAIL) as never)
    await runAfterWork()

    expect(ackTexts()).toHaveLength(1)
    expect(finishPrivateBookingEmailFirstDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: 'd-9', bookingId: 'pb-test-1', templateKey: 'private_booking_enquiry_ack', sms: expect.objectContaining({ sent: true }) })
    )
    expect(error).toHaveBeenCalledWith('The acknowledgement email for a website callback request was not sent; texting instead', expect.anything())
  })

  it('texts when the email path throws, and still answers the website', async () => {
    attemptPrivateBookingEmail.mockRejectedValue(new Error('ledger down'))
    const response = await POST(enquiry(WITH_EMAIL) as never)
    expect(response.status).toBe(201)

    await expect(runAfterWork()).resolves.toBeUndefined()
    expect(ackTexts()).toHaveLength(1)
  })

  it('stays quiet about both channels failing: the text failure is recorded, nothing throws', async () => {
    attemptPrivateBookingEmail.mockResolvedValue({ status: 'failed', deliveryId: 'd-9', error: 'provider said no' })
    sendSMS.mockResolvedValue({ success: false, error: 'twilio down' })
    await POST(enquiry(WITH_EMAIL) as never)

    await expect(runAfterWork()).resolves.toBeUndefined()
    expect(finishPrivateBookingEmailFirstDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ sms: expect.objectContaining({ sent: false, error: 'twilio down' }) })
    )
  })

  it('sends nothing to the customer without the call back flag, even with an address', async () => {
    await POST(enquiry({ ...WITH_EMAIL, callback_requested: undefined }) as never)
    await runAfterWork()
    expect(attemptPrivateBookingEmail).not.toHaveBeenCalled()
    expect(sendSMS).not.toHaveBeenCalled()
  })
})

describe('what the website is told does not change', () => {
  const answer = async (body: Record<string, unknown>): Promise<{ status: number; text: string }> => {
    const response = await POST(enquiry(body) as never)
    await runAfterWork()
    return { status: response.status, text: await response.text() }
  }

  const EXPECTED_CREATED = '{"success":true,"state":"enquiry_created","booking_id":"pb-test-1","reference":"PB-TEST-1"}'

  it('201, byte for byte, with and without an email address', async () => {
    expect(await answer(BASE)).toEqual({ status: 201, text: EXPECTED_CREATED })
    expect(await answer(WITH_EMAIL)).toEqual({ status: 201, text: EXPECTED_CREATED })
  })

  it('202 when the answer could not be stored, byte for byte, with and without an email address', async () => {
    persistIdempotencyResponse.mockRejectedValueOnce(new Error('db wobble'))
    expect(await answer(BASE)).toEqual({ status: 202, text: EXPECTED_CREATED })
    persistIdempotencyResponse.mockRejectedValueOnce(new Error('db wobble'))
    expect(await answer(WITH_EMAIL)).toEqual({ status: 202, text: EXPECTED_CREATED })
  })

  it('the same answer whether the email, the text or both fail', async () => {
    attemptPrivateBookingEmail.mockResolvedValue({ status: 'failed', deliveryId: 'd-9', error: 'provider said no' })
    sendSMS.mockRejectedValue(new Error('twilio down'))
    expect(await answer(WITH_EMAIL)).toEqual({ status: 201, text: EXPECTED_CREATED })
  })

  it('still fails closed when the enquiry cannot be saved: a 500, and no acknowledgement of any kind', async () => {
    createBooking.mockRejectedValue(new Error('database unavailable'))
    const result = await answer(WITH_EMAIL)
    expect(result).toEqual({ status: 500, text: '{"success":false,"error":"Failed to create enquiry","code":"INTERNAL_ERROR"}' })
    expect(attemptPrivateBookingEmail).not.toHaveBeenCalled()
    expect(sendSMS).not.toHaveBeenCalled()
  })

  it('a replay answers 201 as before and acknowledges nothing a second time', async () => {
    claimIdempotencyKey.mockResolvedValueOnce({
      state: 'replay',
      response: { success: true, state: 'enquiry_created', booking_id: 'pb-test-1', reference: 'PB-TEST-1' },
    })
    expect(await answer(WITH_EMAIL)).toEqual({ status: 201, text: EXPECTED_CREATED })
    expect(attemptPrivateBookingEmail).not.toHaveBeenCalled()
  })

  it('a conflicting reuse of the key is still a 409 with its own body', async () => {
    claimIdempotencyKey.mockResolvedValueOnce({ state: 'conflict' })
    expect(await answer(WITH_EMAIL)).toEqual({
      status: 409,
      text: '{"success":false,"error":"Idempotency key already used with a different request payload","code":"IDEMPOTENCY_KEY_CONFLICT"}',
    })
  })
})

describe('the acknowledgement email, rendered with fixture data', () => {
  it('reads cleanly, names no day and no time, and carries the venue number', async () => {
    const { buildEnquiryAcknowledgementEmail } = await import('@/lib/email/private-booking-emails')
    for (const firstName of ['Alex', null, '', 'Customer']) {
      const email = buildEnquiryAcknowledgementEmail({ bookingId: '7f3a2c10-4b5d-4e6f-8a9b-0c1d2e3f4a5b', firstName })
      for (const part of [email.subject, email.html, email.text]) assertCleanText(part)
      expect(email.html).not.toMatch(/href=""/)
      expect(email.html).toContain('href="tel:+441753682707"')
      expect(email.text).toContain('01753 682707')
      expect(email.text).not.toMatch(/same day|today|tomorrow|hours?|within/i)
      // Nothing about the booking is listed: the enquiry is a draft with nothing settled.
      expect(email.text).not.toMatch(/Booking reference|Date to be confirmed|Guests:/)
      expect(email.html).not.toContain('<table style="width: 100%; border-collapse: collapse; margin: 20px 0;">')
    }
    expect(buildEnquiryAcknowledgementEmail({ bookingId: 'x', firstName: 'Alex' }).text).toContain('Hi Alex,')
    expect(buildEnquiryAcknowledgementEmail({ bookingId: 'x', firstName: null }).text).toContain('Hi there,')
  })
})
