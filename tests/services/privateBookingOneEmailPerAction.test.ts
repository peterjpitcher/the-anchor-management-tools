import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { createFakeSupabase } from '../helpers/fakeSupabase'
import { assertCleanText, expectedLongDate } from '../mocks/emailRenderChecks'

/**
 * Owner decision, 5 December 2026: a guest gets one email for one thing. Real cases: a contract and
 * a deposit request in the same second; a confirmation and a calendar invite in the same minute (one
 * guest marked us as spam after three in a minute); a "Provisional booking hold" and a "Deposit
 * received: your booking is confirmed" four seconds apart on a booking staff had already confirmed;
 * and a confirmed booking whose cancellation said "your hold is cancelled".
 *
 * Every test here counts the emails that actually reach the email provider (sendEmail is mocked,
 * the messenger, the email builders and the services are real).
 *
 * The Confirm deposit combined email and its fallback are in privateBookingConfirmDepositContract.test.ts.
 */

const state = vi.hoisted(() => ({ db: null as any }))

vi.mock('@/services/private-bookings/readiness', async (importOriginal) =>
  (await import('../helpers/readyHire')).readyHireReadiness(importOriginal))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => state.db) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => state.db) }))
vi.mock('@/lib/messaging/flags', () => ({ isMessagingFlagOn: vi.fn(async () => false) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn(async () => undefined), reportPaymentAlert: vi.fn(async () => ({ sent: true })) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn(() => Promise.resolve()) }))
vi.mock('@/lib/analytics/events', () => ({ recordAnalyticsEvent: vi.fn(async () => undefined) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/sms/customers', () => ({ ensureCustomerForPhone: vi.fn(async () => ({ customerId: 'customer-1' })) }))
vi.mock('@/lib/google-calendar', () => ({
  syncCalendarEvent: vi.fn(),
  deleteCalendarEvent: vi.fn(),
  isCalendarConfigured: vi.fn(() => false),
}))
vi.mock('@/services/private-bookings/financial', () => ({ getPrivateBookingCancellationOutcome: vi.fn() }))
vi.mock('@/services/private-bookings/conflicts', () => ({
  getBookingConflictSummary: vi.fn(async () => []),
  getBookingSpaceIds: vi.fn(async () => []),
  findBookingConflicts: vi.fn(async () => []),
  checkCapacity: vi.fn(() => ({ ok: true })),
}))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/services/sms-queue', async () => {
  const actual = await vi.importActual<typeof import('@/services/sms-queue')>('@/services/sms-queue')
  return {
    shouldAutoSendPrivateBookingSms: actual.shouldAutoSendPrivateBookingSms,
    SmsQueueService: { queueAndSend: vi.fn() },
  }
})
// The standalone invite email is spied on so the tests can prove it no longer goes in these flows.
vi.mock('@/lib/email/private-booking-emails', async () => {
  const actual = await vi.importActual<typeof import('@/lib/email/private-booking-emails')>('@/lib/email/private-booking-emails')
  return { ...actual, sendBookingCalendarInvite: vi.fn(async () => ({ sent: true })) }
})

import { sendEmail } from '@/lib/email/emailService'
import { SmsQueueService } from '@/services/sms-queue'
import { sendBookingCalendarInvite } from '@/lib/email/private-booking-emails'
import { recordAnalyticsEvent } from '@/lib/analytics/events'
import { getPrivateBookingCancellationOutcome } from '@/services/private-bookings/financial'
import { getBookingConflictSummary } from '@/services/private-bookings/conflicts'
import { PrivateBookingService } from '@/services/private-bookings'
import { finalizeDepositPayment } from '@/services/private-bookings/payments'
import { sendBookingConfirmedSideEffects } from '@/services/private-bookings/payments'

const mockedSendEmail = sendEmail as unknown as Mock
const mockedQueueAndSend = SmsQueueService.queueAndSend as unknown as Mock

// 10:00 in London on Friday 11 September 2026. The event is Saturday 21 November 2026.
const NOW = new Date('2026-09-11T09:00:00.000Z')
const EVENT_DATE = '2026-11-21'
/** "Saturday, 21 November 2026", worked out from the calendar, never typed. */
const EVENT_LONG = (() => {
  const [weekday, ...rest] = expectedLongDate(EVENT_DATE).split(' ')
  return `${weekday}, ${rest.join(' ')}`
})()

function bookingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'booking-1',
    status: 'draft',
    customer_id: 'customer-1',
    customer_first_name: 'Alex',
    customer_last_name: 'Smith',
    customer_name: 'Alex Smith',
    contact_phone: '+447700900123',
    contact_email: 'host@example.com',
    event_type: 'Birthday party',
    event_date: EVENT_DATE,
    start_time: '19:00:00',
    end_time: '23:30:00',
    end_time_next_day: false,
    setup_date: null,
    setup_time: null,
    guest_count: 40,
    date_tbd: false,
    internal_notes: null,
    hold_expiry: '2026-09-25T22:30:00.000Z',
    deposit_amount: 250,
    deposit_paid_date: null,
    deposit_waived: false,
    deposit_confirmed_at: '2026-09-11T08:00:00.000Z',
    balance_due_date: '2026-11-07',
    total_amount: 1200,
    calendar_event_id: null,
    contract_sent_at: '2026-09-10T10:00:00.000Z',
    contract_accepted_at: null,
    layout: null,
    risk_status: 'normal',
    updated_at: '2026-09-11T08:30:00.000Z',
    ...overrides,
  }
}

function seed(booking: Record<string, unknown>) {
  state.db = createFakeSupabase({
    private_bookings: [booking],
    private_bookings_with_details: [{ id: 'booking-1', gross_total: 1440, calculated_total: 1200 }],
    customers: [{ id: 'customer-1', email: 'alex@example.com', email_status: null, email_deactivated_at: null, mobile_number: '+447700900123' }],
    email_suppressions: [],
    private_booking_sms_queue: [],
    notification_deliveries: [],
    notification_attempts: [],
    private_booking_audit: [],
    private_booking_items: [],
  })
}

type SentEmail = {
  to: string
  subject: string
  html: string
  text: string
  commType?: string
  attachments?: Array<{ name: string; content: Buffer; contentType: string }>
}

const sentEmails = (): SentEmail[] => mockedSendEmail.mock.calls.map((call) => call[0] as SentEmail)

/** A rendered customer email carries no broken value, no dash character and no empty link. */
function expectCleanRender(email: SentEmail): void {
  for (const part of [email.subject, email.html, email.text]) assertCleanText(part)
  expect(email.html).not.toMatch(/href=""/)
  expect(email.html).not.toMatch(/href="#"/)
}

/** The calendar invite the email carries, as text. */
function inviteOf(email: SentEmail): string {
  const attachment = (email.attachments ?? []).find((file) => file.name === 'booking.ics')
  expect(attachment).toBeDefined()
  expect(attachment?.contentType).toBe('text/calendar; charset=utf-8; method=PUBLISH')
  return (attachment as { content: Buffer }).content.toString('utf-8')
}

const CALENDAR_LINE = 'Your calendar invite is attached: open it to add the date to your calendar.'

beforeEach(() => {
  vi.clearAllMocks()
  // Only Date is faked, so the background sends still flush on real timers.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
  mockedQueueAndSend.mockResolvedValue({ success: true, sent: true, queueId: 'queue-1' })
  ;(getPrivateBookingCancellationOutcome as unknown as Mock).mockResolvedValue({
    outcome: 'no_money',
    refund_amount: 0,
    retained_amount: 0,
    deposit_deduction: 0,
    max_retainable: 0,
  })
})
afterEach(() => vi.useRealTimers())

describe('item 1: the calendar invite travels inside the confirmation', () => {
  it('an automatic confirmation sends one email, with the invite attached and no separate invite', async () => {
    // confirmIfReady ends in this sender (confirmation.ts), as do the waiver and manual paths.
    const row = bookingRow({ status: 'confirmed', deposit_paid_date: '2026-09-10T09:00:00.000Z', hold_expiry: null, contract_accepted_at: '2026-09-10T11:00:00.000Z' })
    seed(row)

    await sendBookingConfirmedSideEffects({ db: state.db, booking: row, performedByUserId: 'user-1', analyticsVia: 'private_booking_auto_confirmed' })

    expect(sentEmails()).toHaveLength(1)
    expect(sendBookingCalendarInvite).not.toHaveBeenCalled()
    expect(mockedQueueAndSend).not.toHaveBeenCalled()
    const email = sentEmails()[0]
    expect(email.commType).toBe('private_booking_confirmed')
    expect(email.subject).toBe(`Booking confirmed: ${EVENT_LONG}`)
    expect(email.text).toContain(CALENDAR_LINE)
    const ics = inviteOf(email)
    expect(ics).toContain('STATUS:CONFIRMED')
    expect(ics).toContain('DTSTART;TZID=Europe/London:20261121T190000')
    expectCleanRender(email)
  })

  it('a confirmation that goes by text because there is no usable email sends no invite', async () => {
    const row = bookingRow({ status: 'confirmed', contact_email: null, deposit_paid_date: '2026-09-10T09:00:00.000Z', hold_expiry: null })
    seed(row)
    state.db.tables.customers[0].email = null

    await sendBookingConfirmedSideEffects({ db: state.db, booking: row, performedByUserId: 'user-1', analyticsVia: 'private_booking_auto_confirmed' })

    expect(sentEmails()).toHaveLength(0)
    expect(mockedQueueAndSend).toHaveBeenCalledTimes(1)
    expect(sendBookingCalendarInvite).not.toHaveBeenCalled()
  })

  it('a deposit that confirms the booking sends one email with the invite attached', async () => {
    seed(bookingRow())

    await finalizeDepositPayment({ bookingId: 'booking-1', amount: 250, method: 'cash', performedByUserId: 'user-1' }, state.db)

    expect(sentEmails()).toHaveLength(1)
    expect(sendBookingCalendarInvite).not.toHaveBeenCalled()
    const email = sentEmails()[0]
    expect(email.commType).toBe('private_booking_deposit_received')
    expect(email.subject).toBe('Deposit received: your booking at The Anchor is confirmed')
    expect(email.text).toContain(CALENDAR_LINE)
    expect(inviteOf(email)).toContain('STATUS:CONFIRMED')
    expectCleanRender(email)
  })

  it('a deposit held back by the checks stays a draft, says so, and carries no invite', async () => {
    seed(bookingRow())
    // Another hold on the same room blocks the confirmation, as the diary check finds it.
    // (Only the fields the gate reads; the full conflict row is built by the diary check.)
    vi.mocked(getBookingConflictSummary).mockResolvedValueOnce([
      { space_name: 'The Dining Room', customer_name: 'Another guest', booking_status: 'confirmed' },
    ] as unknown as Awaited<ReturnType<typeof getBookingConflictSummary>>)

    await finalizeDepositPayment({ bookingId: 'booking-1', amount: 250, method: 'cash', performedByUserId: 'user-1' }, state.db)

    expect(sentEmails()).toHaveLength(1)
    expect(sentEmails()[0].attachments).toBeUndefined()
    expect(sentEmails()[0].subject).toBe('Deposit received: we will confirm your booking shortly')
  })

  it('moving a confirmed booking sends one email carrying the new invite, and no separate invite', async () => {
    seed(bookingRow({ status: 'confirmed', deposit_paid_date: '2026-09-10T09:00:00.000Z', hold_expiry: null, contract_accepted_at: '2026-09-10T11:00:00.000Z' }))

    await PrivateBookingService.updateBooking('booking-1', { event_date: '2026-11-28' }, 'user-1')

    expect(sendBookingCalendarInvite).not.toHaveBeenCalled()
    const moved = sentEmails().filter((email) => email.commType === 'private_booking_date_changed')
    expect(moved).toHaveLength(1)
    expect(sentEmails()).toHaveLength(1)
    const [weekday, ...rest] = expectedLongDate('2026-11-28').split(' ')
    expect(moved[0].subject).toBe(`Your booking at The Anchor has moved to ${weekday}, ${rest.join(' ')}`)
    expect(moved[0].text).toContain('Your calendar invite for the new date is attached: open it to update your calendar.')
    expect(inviteOf(moved[0])).toContain('DTSTART;TZID=Europe/London:20261128T190000')
    expectCleanRender(moved[0])
  })

  it('moving a draft hold carries no invite', async () => {
    seed(bookingRow({ status: 'draft' }))

    await PrivateBookingService.updateBooking('booking-1', { event_date: '2026-11-28' }, 'user-1')

    const moved = sentEmails().filter((email) => email.commType === 'private_booking_date_changed')
    for (const email of moved) expect(email.attachments).toBeUndefined()
    expect(sendBookingCalendarInvite).not.toHaveBeenCalled()
  })
})

describe('item 3: a deposit on a booking that is already confirmed', () => {
  it('sends one short thank-you that does not announce a confirmation, with no invite', async () => {
    // Staff confirmed it with the deposit still to pay; the cash deposit is recorded afterwards.
    seed(bookingRow({ status: 'confirmed' }))

    await finalizeDepositPayment({ bookingId: 'booking-1', amount: 250, method: 'cash', performedByUserId: 'user-1' }, state.db)

    expect(sentEmails()).toHaveLength(1)
    const email = sentEmails()[0]
    expect(email.commType).toBe('private_booking_deposit_received')
    expect(email.subject).toBe('Deposit received, thank you')
    expect(email.text).toContain('Thank you. We have received your deposit.')
    expect(`${email.subject}\n${email.text}`).not.toMatch(/confirmed|confirm your booking|is yours/i)
    expect(email.attachments).toBeUndefined()
    expect(sendBookingCalendarInvite).not.toHaveBeenCalled()
    // Not a second confirmation in the analytics either.
    expect(recordAnalyticsEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'private_booking_confirmed' }))
    // The bounce fallback can rebuild the same thank-you text.
    expect(state.db.tables.notification_deliveries[0].metadata.booking_facts).toMatchObject({ already_confirmed: 1 })
    expectCleanRender(email)
  })

  it('the text version says thank you and nothing about confirming', async () => {
    const { depositReceivedMessage } = await import('@/lib/private-bookings/messages')
    const body = depositReceivedMessage({ customerFirstName: 'Alex', eventDate: '21 November 2026', alreadyConfirmed: true })
    expect(body).toBe("Hi Alex, deposit received, thank you. We'll be in touch closer to the time.")
  })
})

describe('item 4: a manual Change Status to confirmed', () => {
  it('sends exactly one confirmation email with the invite, and never "Provisional booking hold"', async () => {
    seed(bookingRow({ deposit_paid_date: '2026-09-10T09:00:00.000Z', hold_expiry: null, contract_accepted_at: '2026-09-10T11:00:00.000Z' }))

    await PrivateBookingService.updateBookingStatus('booking-1', 'confirmed', 'user-1')

    expect(state.db.tables.private_bookings[0].status).toBe('confirmed')
    expect(sentEmails()).toHaveLength(1)
    expect(sendBookingCalendarInvite).not.toHaveBeenCalled()
    const email = sentEmails()[0]
    expect(email.commType).toBe('private_booking_confirmed')
    expect(email.subject).toBe(`Booking confirmed: ${EVENT_LONG}`)
    expect(email.text).toContain('We have received your deposit.')
    expect(email.text).toContain(CALENDAR_LINE)
    expect(inviteOf(email)).toContain('STATUS:CONFIRMED')
    expect(`${email.subject}${email.html}`).not.toMatch(/provisional/i)
    expectCleanRender(email)
  })

  it('confirmed with the deposit still to pay: one email, "deposit still to pay", the amount and the pay link, never a hold', async () => {
    seed(bookingRow({ contract_accepted_at: '2026-09-10T11:00:00.000Z' }))

    await PrivateBookingService.updateBookingStatus('booking-1', 'confirmed', 'user-1')

    expect(sentEmails()).toHaveLength(1)
    expect(sendBookingCalendarInvite).not.toHaveBeenCalled()
    const email = sentEmails()[0]
    expect(email.subject).toBe(`Booking confirmed: deposit still to pay (${EVENT_LONG})`)
    expect(`${email.subject}${email.html}${email.text}`).not.toMatch(/provisional/i)
    expect(email.text).toContain('Your booking at The Anchor is confirmed.')
    expect(email.text).toContain('Your deposit is still to pay.')
    expect(email.text).toContain('Deposit due: £250')
    expect(email.text).toContain('Deposit due by: 25 September 2026')
    expect(email.html).toContain('Pay the deposit by PayPal')
    expect(email.text).toContain(CALENDAR_LINE)
    expect(inviteOf(email)).toContain('STATUS:CONFIRMED')
    expectCleanRender(email)
  })

  it('case C, 2 November: confirmed by hand, then a cash deposit: two emails in all, and they agree', async () => {
    seed(bookingRow({ contract_accepted_at: '2026-09-10T11:00:00.000Z' }))

    await PrivateBookingService.updateBookingStatus('booking-1', 'confirmed', 'user-1')
    await finalizeDepositPayment({ bookingId: 'booking-1', amount: 250, method: 'cash', performedByUserId: 'user-1' }, state.db)

    const subjects = sentEmails().map((email) => email.subject)
    expect(subjects).toEqual([
      `Booking confirmed: deposit still to pay (${EVENT_LONG})`,
      'Deposit received, thank you',
    ])
    expect(sendBookingCalendarInvite).not.toHaveBeenCalled()
    // Exactly one of them carries the invite.
    expect(sentEmails().filter((email) => email.attachments?.some((file) => file.name === 'booking.ics'))).toHaveLength(1)
  })
})

describe('item 5: cancelling a confirmed booking with no money paid', () => {
  it('says booking, not hold, in the subject, the first line and the text, and withdraws the invite', async () => {
    seed(bookingRow({ status: 'confirmed', deposit_waived: true, deposit_amount: 0, hold_expiry: null, contract_accepted_at: '2026-09-10T11:00:00.000Z' }))

    await PrivateBookingService.cancelBooking('booking-1', 'Customer asked', 'user-1')

    expect(sentEmails()).toHaveLength(1)
    const email = sentEmails()[0]
    expect(email.commType).toBe('private_booking_cancelled_hold')
    expect(email.subject).toBe('Your booking at The Anchor is cancelled')
    expect(email.text).toContain(`Your booking on ${EVENT_LONG} is cancelled.`)
    expect(`${email.subject}\n${email.html}\n${email.text}`).not.toMatch(/\bhold\b/i)
    // It was a confirmed booking, so the guest's diary entry is taken out.
    expect((email.attachments ?? []).map((file) => file.name)).toEqual(['booking-cancelled.ics'])
    expect(mockedQueueAndSend).not.toHaveBeenCalled()
    expectCleanRender(email)
  })

  it('a draft that was only ever a hold keeps the hold wording and sends no calendar withdrawal', async () => {
    seed(bookingRow({ status: 'draft' }))

    await PrivateBookingService.cancelBooking('booking-1', 'Customer asked', 'user-1')

    const email = sentEmails()[0]
    expect(email.subject).toBe('Your hold at The Anchor is cancelled')
    expect(email.text).toContain(`Your hold on ${EVENT_LONG} is cancelled.`)
    expect(email.attachments).toBeUndefined()
  })
})

describe('rendering with fixture data', () => {
  const tbd = { id: 'booking-1', event_type: 'Birthday party', event_date: '2026-09-11', date_tbd: true, start_time: '12:00:00', guest_count: 40 }

  it('a booking with no firm date is confirmed without a date or an invite, whatever the deposit state', async () => {
    const { buildBookingConfirmedMessageEmail, buildDepositReceivedMessageEmail, buildDateChangedEmail } = await import('@/lib/email/private-booking-emails')

    const due = buildBookingConfirmedMessageEmail({ booking: tbd, firstName: 'Alex', depositState: 'due', depositAmount: 250, paymentLink: 'https://management.example.com/p/token' })
    const paid = buildBookingConfirmedMessageEmail({ booking: tbd, firstName: 'Alex', depositState: 'paid', depositAmount: 250 })
    const received = buildDepositReceivedMessageEmail({ booking: tbd, firstName: 'Alex', depositAmount: 250, bookingConfirmed: true })
    const thanks = buildDepositReceivedMessageEmail({ booking: tbd, firstName: 'Alex', depositAmount: 250, bookingConfirmed: true, alreadyConfirmed: true })
    const moved = buildDateChangedEmail({ booking: tbd, firstName: 'Alex', balanceDueDate: null, attachCalendarInvite: true })

    expect(due.subject).toBe('Booking confirmed at The Anchor: deposit still to pay')
    expect(paid.subject).toBe('Your booking at The Anchor is confirmed')
    expect(thanks.subject).toBe('Deposit received, thank you')
    for (const email of [due, paid, received, thanks, moved]) {
      expect(email.attachments).toBeUndefined()
      expect(email.text).not.toContain(CALENDAR_LINE)
      expect(email.text).not.toContain('2026-09-11')
      for (const part of [email.subject, email.html, email.text]) assertCleanText(part)
      expect(email.html).not.toMatch(/href=""/)
    }
  })

  it('the deposit still to pay email omits the deadline once it has passed', async () => {
    const { buildBookingConfirmedMessageEmail } = await import('@/lib/email/private-booking-emails')
    const email = buildBookingConfirmedMessageEmail({
      booking: { ...tbd, event_date: EVENT_DATE, date_tbd: false },
      firstName: 'Alex',
      depositState: 'due',
      depositAmount: 250,
      holdExpiry: '2026-09-01T22:30:00.000Z',
      now: NOW,
      paymentLink: 'https://management.example.com/p/token',
    })
    expect(email.text).not.toContain('Deposit due by')
    expect(email.text).toContain('Deposit due: £250')
    expect(email.subject).toBe(`Booking confirmed: deposit still to pay (${EVENT_LONG})`)
  })
})

describe('the text a bounced email falls back to says the same thing', () => {
  const booking = {
    ...bookingRow({ status: 'cancelled' }),
    final_payment_date: null,
  } as never

  it('a cancelled confirmed booking is a booking in the rebuilt text, from the stored facts', async () => {
    const { renderPrivateBookingMessage } = await import('@/lib/private-bookings/message-catalogue')
    const { cancellationFromFacts } = await import('@/lib/private-bookings/message-context')
    const facts = { refund_amount: 0, retained_amount: 0, deduction_amount: 0, was_confirmed: 1 }

    const rebuilt = renderPrivateBookingMessage('booking_cancelled_hold', { booking, now: NOW, cancellation: cancellationFromFacts(facts) })

    expect(rebuilt?.smsBody).toContain('your booking on')
    expect(rebuilt?.smsBody).not.toMatch(/hold/i)
    expect(rebuilt?.facts).toMatchObject({ was_confirmed: 1 })
    // A draft's facts keep the hold wording.
    const draft = renderPrivateBookingMessage('booking_cancelled_hold', {
      booking,
      now: NOW,
      cancellation: cancellationFromFacts({ refund_amount: 0, retained_amount: 0, deduction_amount: 0 }),
    })
    expect(draft?.smsBody).toContain('your hold on')
  })

  it('a deposit thank-you rebuilds as a thank-you, not a confirmation', async () => {
    const { renderPrivateBookingMessage } = await import('@/lib/private-bookings/message-catalogue')
    const rebuilt = renderPrivateBookingMessage('deposit_received', {
      booking: bookingRow({ status: 'confirmed', deposit_paid_date: '2026-09-11T09:00:00.000Z' }) as never,
      now: NOW,
      storedFacts: { already_confirmed: 1 },
    })
    expect(rebuilt?.smsBody).toBe("Hi Alex, deposit received, thank you. We'll be in touch closer to the time.")
    expect(rebuilt?.facts).toMatchObject({ already_confirmed: 1 })
  })
})
