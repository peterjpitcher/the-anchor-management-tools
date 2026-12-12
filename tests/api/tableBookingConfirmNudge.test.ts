import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The 14:00 London nudge (R2): a text, once, for a guest whose 10:00 reminder email was not
 * opened, after a catch-up for bookings the 10:00 job missed. The clock is pinned with fake Date
 * only, so these run the same under TEST_TZ=Europe/London and TEST_TZ=UTC.
 *
 * sendSMS is replaced here (the real one would reach Twilio), so what it would do is pinned by
 * the separate dedupe test at the end, which uses the real key builder.
 */

vi.mock('@/lib/cron-auth', () => ({ authorizeCronRequest: vi.fn(() => ({ authorized: true })) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn(async () => true) }))
vi.mock('@/lib/messaging/flags', () => ({ isMessagingFlagOn: vi.fn(async () => false) }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/email/logging', () => ({ isEmailSuppressed: vi.fn(async () => false) }))
vi.mock('@/lib/twilio', () => ({
  sendSMS: vi.fn(),
  sendWhatsApp: vi.fn(),
  isCustomerSmsSendAllowed: vi.fn(async () => ({ allowed: true })),
  isCustomerWhatsAppSendAllowed: vi.fn(),
}))
vi.mock('@/services/audit', () => ({ AuditService: { logAuditEvent: vi.fn() } }))
vi.mock('@/lib/unified-job-queue', () => ({ jobQueue: { enqueue: vi.fn() } }))
vi.mock('@/lib/table-bookings/manage-booking', () => ({
  createBookingConfirmToken: vi.fn(async () => ({
    url: 'https://management.example.com/g/fresh-token/confirm-booking',
    rawToken: 'fresh-token',
    expiresAt: '2026-12-14T18:30:00Z',
  })),
}))
const createShortLinkInternal = vi.hoisted(() => vi.fn())
vi.mock('@/services/short-links', () => ({ ShortLinkService: { createShortLinkInternal } }))

import { sendEmail } from '@/lib/email/emailService'
import { sendSMS } from '@/lib/twilio'
import { reportCronFailure } from '@/lib/cron/alerting'
import { createAdminClient } from '@/lib/supabase/admin'
import { GET } from '@/app/api/cron/table-booking-confirm-nudge/route'
import { createBookingConfirmToken } from '@/lib/table-bookings/manage-booking'
import { buildSmsDedupContext } from '@/lib/sms/safety'
import { resolveSmsSuspensionReason } from '@/lib/sms/suspension'
import { argsOf, called, createRecordingSupabase } from '../mocks/recordingSupabase'
import { assertCleanText } from '../mocks/emailRenderChecks'

const SHORT = 'https://l.the-anchor.pub/nd1'

// 14:00 GMT on Friday 11 December 2026 (winter); 14:00 BST on Friday 11 September 2026 (summer).
const WINTER_14_00 = '2026-12-11T14:00:00Z'
const SUMMER_14_00 = '2026-09-11T13:00:00Z'

const JANE = {
  id: 'cust-1',
  first_name: 'Jane',
  mobile_e164: '+447700900001',
  mobile_number: '07700900001',
  sms_status: 'active',
  sms_opt_in: true,
  email: 'jane@example.com',
  email_status: 'valid',
  email_deactivated_at: null,
}

type Scenario = {
  date?: string
  booking?: Record<string, unknown>
  customer?: Record<string, unknown> | null
  /** Rows of email_messages for the booking. Default: delivered, never opened. */
  emails?: Array<Record<string, unknown>>
  /** Rows of messages for the booking. */
  texts?: Array<Record<string, unknown>>
  /** Bookings with no ledger row that the catch-up should find. */
  catchUp?: Array<Record<string, unknown>>
  claimFails?: boolean
  messagesError?: boolean
  /** What the re-read just before the send returns; undefined means unchanged. */
  reread?: { data: Record<string, unknown> | null; error: { message: string } | null }
}

function bookingRow(date: string, customer: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  return {
    id: 'tb-1',
    booking_reference: 'TB-0001',
    booking_date: date,
    booking_time: '19:30:00',
    start_datetime: null,
    party_size: 4,
    status: 'confirmed',
    guest_confirmed_at: null,
    customer_id: 'cust-1',
    customers: customer,
    ...extra,
  }
}

function setup(scenario: Scenario = {}) {
  const date = scenario.date ?? '2026-12-12'
  const customer = scenario.customer === undefined ? JANE : scenario.customer
  const booking = bookingRow(date, customer, scenario.booking)
  const catchUp = scenario.catchUp ?? []
  const db = createRecordingSupabase({
    tables: {
      table_bookings: (query) =>
        called(query, 'maybeSingle')
          ? (scenario.reread ?? { data: { status: booking.status, guest_confirmed_at: booking.guest_confirmed_at }, error: null })
          :
        // The catch-up filters on booking_date; the nudge reads the ledger's ids.
        called(query, 'eq')
          ? { data: scenario.catchUp ?? [], error: null }
          : { data: [booking, ...catchUp.filter((row) => row.id !== booking.id)], error: null },
      table_booking_confirm_reminders: (query) => {
        if (called(query, 'insert')) return { error: scenario.claimFails ? { code: '23505' } : null }
        // The nudge reads today's ledger rows (gte); the catch-up asks which of its bookings already have one.
        if (called(query, 'gte')) {
          const ids = ['tb-1', ...catchUp.map((row) => row.id as string)]
          return { data: [...new Set(ids)].map((id) => ({ table_booking_id: id, sent_at: '2026-12-11T09:00:00Z' })), error: null }
        }
        return { data: catchUp.length > 0 ? [] : [{ table_booking_id: 'tb-1' }], error: null }
      },
      email_messages: () => ({
        data: scenario.emails ?? [{ table_booking_id: 'tb-1', status: 'delivered', opened_at: null, clicked_at: null }],
        error: null,
      }),
      messages: () =>
        scenario.messagesError ? { data: null, error: { message: 'boom' } } : { data: scenario.texts ?? [], error: null },
      notification_deliveries: (query) =>
        called(query, 'insert') ? { data: { id: 'delivery-1' }, error: null } : { data: null, error: null },
      notification_attempts: () => ({ data: null, error: null }),
    },
  })
  vi.mocked(createAdminClient).mockReturnValue(db.client as never)
  return db
}

async function run() {
  const response = await GET(new Request('http://localhost/api/cron/table-booking-confirm-nudge') as never)
  return response.json()
}

afterEach(() => {
  vi.useRealTimers()
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(WINTER_14_00))
  vi.mocked(sendEmail).mockResolvedValue({ success: true, messageId: 're_1' } as never)
  vi.mocked(sendSMS).mockResolvedValue({ success: true, sid: 'SM1' } as never)
  vi.mocked(reportCronFailure).mockResolvedValue(true)
  createShortLinkInternal.mockResolvedValue({ short_code: 'nd1', full_url: SHORT, already_exists: false })
})

describe('14:00 nudge: who is texted', () => {
  it('texts a guest whose reminder email was delivered and never opened, with a fresh link and its own template key', async () => {
    setup()

    const payload = await run()

    expect(payload).toEqual(expect.objectContaining({ success: true, sent: 1, failed: 0, failedReferences: [] }))
    expect(sendSMS).toHaveBeenCalledTimes(1)
    const [to, body, options] = vi.mocked(sendSMS).mock.calls[0]
    expect(to).toBe('+447700900001')
    // The existing confirm reminder wording, the weekday from the date helper (12 December 2026 is a Saturday).
    expect(body).toBe(
      `The Anchor: Jane, your table for 4 is Saturday 12 December at 7:30pm. Still coming? Tap to confirm or cancel: ${SHORT}`,
    )
    assertCleanText(body)
    expect(options).toEqual({
      customerId: 'cust-1',
      metadata: { table_booking_id: 'tb-1', template_key: 'table_booking_confirm_nudge' },
    })
    // A fresh booking_confirm token, minted for this guest and booking.
    expect(createBookingConfirmToken).toHaveBeenCalledTimes(1)
    expect(vi.mocked(createBookingConfirmToken).mock.calls[0][1]).toEqual(
      expect.objectContaining({ customerId: 'cust-1', tableBookingId: 'tb-1' }),
    )
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('texts a guest whose reminder email failed', async () => {
    setup({ emails: [{ table_booking_id: 'tb-1', status: 'failed', opened_at: null, clicked_at: null }] })
    expect((await run()).sent).toBe(1)
  })

  it('texts a guest with no email row at all when no reminder text went either', async () => {
    setup({ emails: [] })
    expect((await run()).sent).toBe(1)
  })

  it('does not text a guest who opened the email', async () => {
    setup({ emails: [{ table_booking_id: 'tb-1', status: 'opened', opened_at: '2026-12-11T10:05:00Z', clicked_at: null }] })

    const payload = await run()

    expect(sendSMS).not.toHaveBeenCalled()
    expect(payload.skipReasons).toEqual({ email_opened: 1 })
  })

  it('does not text a guest who has already answered', async () => {
    setup({ booking: { guest_confirmed_at: '2026-12-11T12:00:00Z' } })
    const payload = await run()
    expect(sendSMS).not.toHaveBeenCalled()
    expect(payload.skipReasons).toEqual({ already_answered: 1 })
  })

  it('does not text a cancelled booking', async () => {
    setup({ booking: { status: 'cancelled' } })
    const payload = await run()
    expect(sendSMS).not.toHaveBeenCalled()
    expect(payload.skipReasons).toEqual({ status_not_confirmable: 1 })
  })

  it('does not text a guest with no mobile', async () => {
    setup({ customer: { ...JANE, mobile_e164: null, mobile_number: null } })
    const payload = await run()
    expect(sendSMS).not.toHaveBeenCalled()
    expect(payload.skipReasons).toEqual({ no_mobile: 1 })
  })

  it.each([
    ['sms_opt_in false', { sms_opt_in: false }],
    ['sms_status opted_out', { sms_status: 'opted_out' }],
  ])('does not text a guest who opted out (%s)', async (_label, change) => {
    setup({ customer: { ...JANE, ...change } })
    const payload = await run()
    expect(sendSMS).not.toHaveBeenCalled()
    expect(payload.skipReasons).toEqual({ sms_not_active: 1 })
  })

  it('does not text a guest whose 10:00 reminder already went by text', async () => {
    setup({
      emails: [],
      texts: [{ table_booking_id: 'tb-1', template_key: 'table_booking_confirm_reminder', status: 'sent' }],
    })
    const payload = await run()
    expect(sendSMS).not.toHaveBeenCalled()
    expect(payload.skipReasons).toEqual({ reminder_went_by_sms: 1 })
  })

  it('does not text twice: a nudge already logged means no new link is minted and nothing is sent', async () => {
    setup({ texts: [{ table_booking_id: 'tb-1', template_key: 'table_booking_confirm_nudge', status: 'sent' }] })

    const payload = await run()

    expect(sendSMS).not.toHaveBeenCalled()
    expect(createBookingConfirmToken).not.toHaveBeenCalled()
    expect(payload.skipReasons).toEqual({ already_nudged: 1 })
  })

  it('treats the SMS layer refusing a repeat (duplicate or key conflict) as already nudged, not a failure', async () => {
    setup()
    vi.mocked(sendSMS).mockResolvedValueOnce({ success: true, suppressed: true, status: 'suppressed_duplicate' } as never)
    expect(await run()).toEqual(expect.objectContaining({ sent: 0, failed: 0, skipReasons: { already_nudged: 1 } }))

    setup()
    vi.mocked(sendSMS).mockResolvedValueOnce({ success: false, code: 'idempotency_conflict', error: 'x' } as never)
    expect(await run()).toEqual(expect.objectContaining({ sent: 0, failed: 0, skipReasons: { already_nudged: 1 } }))
    expect(reportCronFailure).not.toHaveBeenCalled()
  })

  it('does not nudge a booking the catch-up has only just emailed', async () => {
    const catchUp = bookingRow('2026-12-12', JANE)
    setup({ catchUp: [catchUp] })

    const payload = await run()

    // The catch-up claimed and emailed tb-1; the nudge then leaves it alone.
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendSMS).not.toHaveBeenCalled()
    expect(payload).toEqual(expect.objectContaining({ catchUpSent: 1, sent: 0, skipReasons: { reminded_this_run: 1 } }))
  })
})

describe('14:00 nudge: the booking changes during the run', () => {
  it('does not text a guest who answered after the list was read', async () => {
    setup({ reread: { data: { status: 'confirmed', guest_confirmed_at: '2026-12-11T14:00:01Z' }, error: null } })
    const payload = await run()
    expect(sendSMS).not.toHaveBeenCalled()
    expect(createBookingConfirmToken).not.toHaveBeenCalled()
    expect(payload).toEqual(expect.objectContaining({ sent: 0, failed: 0, skipReasons: { answered_meanwhile: 1 } }))
  })

  it('does not text a booking cancelled after the list was read', async () => {
    setup({ reread: { data: { status: 'cancelled', guest_confirmed_at: null }, error: null } })
    const payload = await run()
    expect(sendSMS).not.toHaveBeenCalled()
    expect(payload).toEqual(expect.objectContaining({ sent: 0, failed: 0, skipReasons: { no_longer_confirmed: 1 } }))
  })

  it('counts a failed re-read as failed for that booking, names it and sends nothing', async () => {
    setup({ reread: { data: null, error: { message: 'boom' } } })
    const payload = await run()
    expect(sendSMS).not.toHaveBeenCalled()
    expect(payload).toEqual(expect.objectContaining({ sent: 0, failed: 1, failedReferences: ['TB-0001'] }))
    expect(reportCronFailure).toHaveBeenCalledTimes(1)
  })
})

describe('14:00 nudge: catch-up', () => {
  it('sends the reminder by email for a booking that has no ledger row, claiming the ledger first', async () => {
    const db = setup({ catchUp: [bookingRow('2026-12-12', JANE, { id: 'tb-9', booking_reference: 'TB-0009' })] })

    const payload = await run()

    expect(payload.catchUpSent).toBe(1)
    expect(vi.mocked(sendEmail).mock.calls[0][0]).toEqual(
      expect.objectContaining({ commType: 'table_booking_confirm_reminder', idempotencyKey: 'table_booking_confirm_reminder:tb-9' }),
    )
    const claim = db.queries.find((query) => query.table === 'table_booking_confirm_reminders' && called(query, 'insert'))
    expect(argsOf(claim!, 'insert')[0][0]).toEqual({ table_booking_id: 'tb-9' })
  })
})

describe('14:00 nudge: the London hour guard', () => {
  it('acts at 14:00 London in winter (14:00 UTC) and in summer (13:00 UTC)', async () => {
    setup()
    expect((await run()).state).toBeUndefined()

    vi.setSystemTime(new Date(SUMMER_14_00))
    setup({ date: '2026-09-12' })
    expect(await run()).toEqual(expect.objectContaining({ success: true, sent: 1 }))
  })

  it.each([
    ['13:00 UTC in winter is 13:00 London', '2026-12-11T13:00:00Z'],
    ['14:00 UTC in summer is 15:00 London', '2026-09-11T14:00:00Z'],
    ['13:00 UTC in summer is 14:00 London but 12:00 UTC is 13:00', '2026-09-11T12:00:00Z'],
  ])('does nothing and reads nothing when %s', async (_label, instant) => {
    vi.setSystemTime(new Date(instant))
    const db = setup()

    const payload = await run()

    expect(payload.state).toBe('not_due')
    expect(sendSMS).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(db.queries.filter((query) => query.table !== 'cron_job_runs')).toEqual([])
  })
})

describe('14:00 nudge: failures are seen, never retried', () => {
  it('names the booking reference, raises the cron alert once, and does not send a second time', async () => {
    setup()
    vi.mocked(sendSMS).mockResolvedValue({ success: false, code: 'safety_unavailable', error: 'paused' } as never)

    const payload = await run()

    expect(sendSMS).toHaveBeenCalledTimes(1)
    expect(payload).toEqual(expect.objectContaining({ sent: 0, failed: 1, failedReferences: ['TB-0001'] }))
    expect(reportCronFailure).toHaveBeenCalledTimes(1)
    const [jobName, error, context] = vi.mocked(reportCronFailure).mock.calls[0]
    expect(jobName).toBe('table-booking-confirm-nudge')
    expect((error as Error).message).toContain('TB-0001')
    expect(context).toEqual({ failedReferences: 'TB-0001' })
  })

  it('does not alert when a kill switch held the text on purpose', async () => {
    setup()
    vi.mocked(sendSMS).mockResolvedValue({ success: false, code: 'sms_suspended', error: 'suspended' } as never)

    const payload = await run()

    expect(payload).toEqual(expect.objectContaining({ failed: 0, skipReasons: { sms_suspended: 1 } }))
    expect(reportCronFailure).not.toHaveBeenCalled()
  })

  it('fails the run, and texts nobody, when the reads cannot be done', async () => {
    setup({ messagesError: true })

    const response = await GET(new Request('http://localhost/api/cron/table-booking-confirm-nudge') as never)

    expect(response.status).toBe(500)
    expect(sendSMS).not.toHaveBeenCalled()
  })
})

describe('what can hold the 14:00 text', () => {
  it('is one key per booking whatever the body, so a fresh link cannot make a second text', () => {
    const a = buildSmsDedupContext({
      to: '+447700900001',
      customerId: 'cust-1',
      body: 'link one',
      metadata: { table_booking_id: 'tb-1', template_key: 'table_booking_confirm_nudge' },
    })
    const b = buildSmsDedupContext({
      to: '+447700900001',
      customerId: 'cust-1',
      body: 'link two',
      metadata: { table_booking_id: 'tb-1', template_key: 'table_booking_confirm_nudge' },
    })
    const other = buildSmsDedupContext({
      to: '+447700900001',
      customerId: 'cust-1',
      body: 'link one',
      metadata: { table_booking_id: 'tb-2', template_key: 'table_booking_confirm_nudge' },
    })
    expect(a?.key).toBe(b?.key)
    expect(a?.requestHash).not.toBe(b?.requestHash)
    expect(other?.key).not.toBe(a?.key)
  })

  it('is held by SUSPEND_EVENT_SMS, because the text carries a table booking id', () => {
    expect(
      resolveSmsSuspensionReason({
        suspendEventSms: 'true',
        metadata: { table_booking_id: 'tb-1', template_key: 'table_booking_confirm_nudge' },
      }),
    ).toBe('event_sms')
  })
})
