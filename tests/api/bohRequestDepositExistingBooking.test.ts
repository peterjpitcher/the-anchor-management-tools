import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createFakeSupabase } from '../helpers/fakeSupabase'

/**
 * A manager asks a booking taken before the group deposit applied to a party its size to pay the
 * deposit now (owner decision, 7 December 2026: the bookings of 7 to 14 taken while the rule
 * started at 15).
 *
 * The booking must stay confirmed with the deposit owed, so nothing cancels it; the guest gets ONE
 * request by email first; and the words say the rule came in after they booked, never that their
 * party size was updated. Every booking that should not be asked is refused with nothing written
 * and nothing sent.
 */

const mocks = vi.hoisted(() => ({
  requireBohTableBookingPermission: vi.fn(),
  notify: vi.fn(),
  createTablePaymentToken: vi.fn(),
  audit: vi.fn(async () => undefined),
  actionAudit: vi.fn(async () => undefined),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/foh/api-auth', () => ({ requireBohTableBookingPermission: mocks.requireBohTableBookingPermission }))
vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.orangejelly.co.uk' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/services/audit', () => ({ AuditService: { logAuditEvent: mocks.audit } }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.actionAudit }))
vi.mock('@/lib/sms/support', () => ({ ensureReplyInstruction: (body: string) => body }))
vi.mock('@/lib/sms/bulk', () => ({ getSmartFirstName: (name: string) => name }))
vi.mock('@/lib/twilio', () => ({ sendSMS: vi.fn() }))
vi.mock('@/lib/table-bookings/bookings', () => ({ createTablePaymentToken: mocks.createTablePaymentToken }))
vi.mock('@/lib/guest/guest-short-link', () => ({
  buildGuestShortLink: vi.fn(async () => ({ url: 'https://l.the-anchor.pub/pay123', shortened: true })),
}))
vi.mock('@/lib/table-bookings/guest-notify', () => ({
  GUEST_CHANNEL_COLUMNS: 'id, first_name, email, mobile_e164, mobile_number',
  notifyTableBookingGuestEmailFirst: mocks.notify,
}))

import { POST } from '@/app/api/boh/table-bookings/[id]/request-deposit/route'

const BOOKING_ID = 'aaaaaaaa-0000-4000-8000-000000000010'
// Sunday 13 December 2026 at 1:30pm in London (GMT).
const START = '2026-12-13T13:30:00.000Z'
const NOW = new Date('2026-12-07T12:00:00.000Z')

function bookingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: BOOKING_ID,
    booking_reference: 'TB-TEN',
    customer_id: 'customer-1',
    party_size: 10,
    status: 'confirmed',
    payment_status: null,
    payment_method: null,
    booking_type: 'regular',
    booking_date: '2026-12-13',
    booking_time: '13:30:00',
    start_datetime: START,
    hold_expires_at: null,
    deposit_amount: null,
    deposit_amount_locked: null,
    deposit_waived: false,
    deposit_rule: 'none',
    deposit_basis: null,
    deposit_rate: null,
    deposit_refund_cutoff_days: null,
    paypal_deposit_capture_id: null,
    paypal_deposit_order_id: null,
    // A booking in the Christmas window that declined the Christmas menu keeps the period id.
    booking_period_id: 'period-1',
    booking_period_name: 'Christmas dinner 2026',
    booking_period_answer: false,
    event_id: null,
    is_venue_event: false,
    seated_at: null,
    left_at: null,
    ...overrides,
  }
}

function seed(overrides: Record<string, unknown> = {}) {
  const db = createFakeSupabase({
    customers: [{ id: 'customer-1', first_name: 'KATHRYN', email: 'guest@example.com', mobile_e164: '+447700900123', mobile_number: null }],
    table_bookings: [bookingRow(overrides)],
  })
  mocks.requireBohTableBookingPermission.mockResolvedValue({ ok: true, userId: 'user-1', supabase: db })
  return db
}

async function ask(body: unknown = { reason: 'Owner asked: taken while the deposit started at 15' }) {
  const response = await POST(
    new NextRequest(`https://management.orangejelly.co.uk/api/boh/table-bookings/${BOOKING_ID}/request-deposit`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
    { params: Promise.resolve({ id: BOOKING_ID }) }
  )
  return { status: response.status, body: await response.json() }
}

function stored(db: ReturnType<typeof createFakeSupabase>): Record<string, any> {
  return (db as any).tables.table_bookings[0]
}

describe('asking an existing booking for the group deposit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    mocks.createTablePaymentToken.mockImplementation(async (_db: unknown, input: { holdExpiresAt: string }) => ({
      rawToken: 'raw',
      url: 'https://management.orangejelly.co.uk/g/raw/table-payment',
      expiresAt: input.holdExpiresAt,
    }))
    mocks.notify.mockResolvedValue({ status: 'sent', channel: 'email', fallbackUsed: false })
  })

  it('needs the manage permission', async () => {
    seed()
    await ask()
    expect(mocks.requireBohTableBookingPermission).toHaveBeenCalledWith('manage')
  })

  it('records the deposit as owed, keeps the booking confirmed and sends ONE request', async () => {
    const db = seed()

    const { status, body } = await ask()

    expect(status).toBe(200)
    expect(body.data).toMatchObject({
      state: 'deposit_required',
      stillConfirmed: true,
      bookingReference: 'TB-TEN',
      partySize: 10,
      depositAmount: 100,
      linkExpiresAt: START,
      warning: null,
    })

    // Confirmed, deposit owed: nothing for the timeout cron (pending_payment only) to cancel.
    expect(stored(db)).toMatchObject({
      status: 'confirmed',
      payment_status: 'pending',
      payment_method: 'payment_link',
      deposit_amount: 100,
      deposit_rule: 'group',
      deposit_basis: 'per_head',
      deposit_rate: 10,
      hold_expires_at: START,
      deposit_waived: false,
    })

    // The payment link lasts until the booking starts: the deposit is owed, not a hold.
    expect(mocks.createTablePaymentToken).toHaveBeenCalledTimes(1)
    expect(mocks.createTablePaymentToken.mock.calls[0][1]).toMatchObject({ holdExpiresAt: START, tableBookingId: BOOKING_ID })

    expect(mocks.notify).toHaveBeenCalledTimes(1)
    const sent = mocks.notify.mock.calls[0][0]
    expect(sent.templateKey).toBe('table_booking_pending_payment')
    expect(sent.idempotencyKey).toBe(`table_booking_pending_payment:rule_now_applies:${BOOKING_ID}:10000`)
    expect(sent.fallback.message).toBe('rule_change_deposit_request')
    expect(sent.sms.metadata).toEqual({ trigger: 'deposit_rule_now_applies' })

    expect(sent.email.subject).toBe('Your booking at The Anchor now has a deposit to pay')
    expect(sent.email.text).toContain(
      'Hi Kathryn, since you booked your table for 10 people on Sunday 13 December 2026 at 1:30pm, ' +
        'we have started taking a deposit for groups of 7 or more. Your table is still booked. ' +
        "There's now a table deposit of £100.00 (10 x GBP 10) to pay."
    )
    expect(sent.email.text).toContain('Groups of 7 or more: a £10 per person deposit, fully deducted from your bill.')
    expect(sent.email.text).toContain('Your table stays booked. Please pay the deposit before your visit.')
    expect(sent.email.text).toContain(
      'Cancel 2 or more days before and the deposit is refunded in full. Fewer than 2 days before, it is not refunded.'
    )
    expect(sent.email.text).toContain('Pay your deposit: https://l.the-anchor.pub/pay123')
    expect(sent.sms.body).toBe(
      'The Anchor: Hi Kathryn, since you booked your table for 10 people, we have started taking a deposit for groups of 7 or more. ' +
        "Your table is still booked. There's now a table deposit of £100.00 (10 x GBP 10) to pay before your visit. " +
        'Pay here: https://l.the-anchor.pub/pay123'
    )
    for (const part of [sent.email.subject, sent.email.html, sent.email.text, sent.sms.body]) {
      expect(part).not.toMatch(/undefined|NaN|Invalid Date|£0|KATHRYN|party size has been updated|secure|hold/)
    }

    expect(mocks.actionAudit).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 'user-1',
      operation_type: 'table_booking.deposit_owed',
      resource_id: BOOKING_ID,
      new_values: expect.objectContaining({ deposit_amount: 100, status: 'confirmed', payment_status: 'pending' }),
      additional_info: expect.objectContaining({
        trigger: 'deposit_rule_now_applies',
        stays_confirmed: true,
        note: 'Owner asked: taken while the deposit started at 15',
      }),
    }))
  })

  it('says so, and keeps the deposit owed, when the message cannot be sent', async () => {
    const db = seed()
    mocks.notify.mockResolvedValue({ status: 'failed', channel: null, fallbackUsed: false, error: 'provider down' })

    const { status, body } = await ask()

    expect(status).toBe(200)
    expect(body.data.warning).toMatch(/could not be sent/)
    expect(stored(db)).toMatchObject({ status: 'confirmed', payment_status: 'pending', deposit_amount: 100 })
  })

  it('fails loudly when the payment link cannot be made, and sends nothing', async () => {
    seed()
    mocks.createTablePaymentToken.mockRejectedValue(new Error('token store down'))

    const { status, body } = await ask()

    expect(status).toBe(500)
    expect(body.error).toMatch(/payment link could not be made and nothing was sent/)
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('asks a second time for nothing: the booking already owes the deposit', async () => {
    const db = seed()
    await ask()
    const afterFirst = { ...stored(db) }

    const { status, body } = await ask()

    expect(status).toBe(409)
    expect(body.error).toMatch(/already has a deposit owed or paid/)
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(stored(db)).toEqual(afterFirst)
  })

  it.each([
    ['a party under the line', { party_size: 6 }, /does not owe a deposit/],
    ['a booking waiting for payment', { status: 'pending_payment', payment_status: 'pending' }, /Only a confirmed booking/],
    ['a cancelled booking', { status: 'cancelled' }, /Only a confirmed booking/],
    ['a waived deposit', { deposit_waived: true }, /has been waived/],
    ['a paid deposit', { payment_status: 'completed', paypal_deposit_capture_id: 'CAP-1' }, /already has a deposit owed or paid/],
    ['a Christmas booking', { booking_type: 'christmas' }, /seasonal menu/],
    ['an accepted seasonal menu', { booking_period_answer: true }, /seasonal menu/],
    ['an event table', { event_id: 'event-1' }, /Event tables/],
    ['a venue event', { is_venue_event: true }, /Event tables/],
    ['a party seated before its booked time', { seated_at: '2026-12-07T11:55:00.000Z' }, /already been seated/],
    ['a booking with no customer', { customer_id: null }, /no customer/],
    ['a booking that has started', { start_datetime: '2026-12-07T11:00:00.000Z' }, /already started/],
  ])('refuses %s, writes nothing and sends nothing', async (_label, overrides, message) => {
    const db = seed(overrides)
    const before = { ...stored(db) }

    const { status, body } = await ask()

    expect(status).toBe(409)
    expect(body.error).toMatch(message)
    expect(stored(db)).toEqual(before)
    expect(mocks.createTablePaymentToken).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('refuses a request with no reason', async () => {
    seed()
    const { status } = await ask({ reason: '' })
    expect(status).toBe(400)
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('answers 404 for a booking that does not exist', async () => {
    const db = seed()
    ;(db as any).tables.table_bookings.length = 0
    const { status } = await ask()
    expect(status).toBe(404)
  })
})
