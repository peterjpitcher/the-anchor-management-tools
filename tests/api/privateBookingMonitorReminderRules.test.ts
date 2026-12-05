import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { createFakeSupabase } from '../helpers/fakeSupabase'

const state = vi.hoisted(() => ({ db: null as any, flags: {} as Record<string, boolean> }))

vi.mock('@/lib/cron-auth', () => ({
  authorizeCronRequest: vi.fn(() => ({ authorized: true })),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => state.db),
}))

vi.mock('@/lib/messaging/flags', () => ({
  isMessagingFlagOn: vi.fn(async (key: string) => state.flags[key] === true),
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@/lib/cron/alerting', () => ({
  reportCronFailure: vi.fn(async () => undefined),
}))

vi.mock('@/lib/cron-run-results', () => ({
  persistCronRunResult: vi.fn().mockResolvedValue(undefined),
  recoverCronRunLock: vi.fn().mockResolvedValue({ result: 'already_running', runId: 'run-1' }),
}))

vi.mock('@/lib/private-bookings/manager-notifications', () => ({
  sendPrivateBookingOutcomeEmail: vi.fn(async () => ({ success: true })),
}))

vi.mock('@/lib/sms/review-once', () => ({
  getFirstVisitReviewEligibleCandidateKeys: vi.fn(async () => new Set()),
  reviewVisitCandidateKey: vi.fn(() => 'key'),
}))

vi.mock('@/lib/events/review-link', () => ({
  getGoogleReviewLink: vi.fn(async () => 'https://g.page/r/test'),
}))

vi.mock('@/lib/email/emailService', () => ({
  sendEmail: vi.fn(),
}))

vi.mock('@/services/sms-queue', async () => {
  const actual = await vi.importActual<typeof import('@/services/sms-queue')>('@/services/sms-queue')
  return {
    shouldAutoSendPrivateBookingSms: actual.shouldAutoSendPrivateBookingSms,
    SmsQueueService: { queueAndSend: vi.fn() },
  }
})

import { sendEmail } from '@/lib/email/emailService'
import { SmsQueueService } from '@/services/sms-queue'
import { logger } from '@/lib/logger'
import { GET } from '@/app/api/cron/private-booking-monitor/route'

const mockedSendEmail = sendEmail as unknown as Mock
const mockedQueueAndSend = SmsQueueService.queueAndSend as unknown as Mock

// The balance is due on Saturday 26 September 2026 and the event is on 10 October 2026.
const DUE = '2026-09-26'
const atNineUtc = (isoDate: string): Date => new Date(`${isoDate}T09:00:00.000Z`)

function confirmedBooking(overrides: Record<string, unknown> = {}) {
  return {
    id: 'booking-1',
    status: 'confirmed',
    customer_id: 'customer-1',
    customer_first_name: 'Alex',
    customer_name: 'Alex Smith',
    contact_phone: '+447700900123',
    customer_mobile: '+447700900123',
    contact_email: 'host@example.com',
    event_date: '2026-10-10',
    event_type: 'Birthday party',
    start_time: '19:00:00',
    end_time: '23:30:00',
    end_time_next_day: false,
    guest_count: 40,
    date_tbd: false,
    internal_notes: null,
    total_amount: 0,
    calculated_total: 1000,
    gross_total: 1200,
    balance_remaining: 900,
    total_balance_paid: 300,
    deposit_amount: 250,
    balance_due_date: DUE,
    final_payment_date: null,
    ...overrides,
  }
}

function seed(options: { queue?: Record<string, unknown>[]; idempotency?: Record<string, unknown>[]; signingEvents?: Record<string, unknown>[] } = {}) {
  const booking = confirmedBooking()
  state.db = createFakeSupabase(
    {
      cron_job_runs: [],
      messages: [],
      private_bookings: [
        {
          id: booking.id,
          status: booking.status,
          invoice_id: null,
          invoice_deposit_treatment: null,
          deposit_amount: 250,
          deposit_paid_date: '2026-08-12T10:00:00.000Z',
          deposit_payment_method: 'paypal',
        },
      ],
      private_bookings_with_details: [booking],
      private_booking_payments: [
        { id: 'pay-1', booking_id: 'booking-1', amount: 300, method: 'cash', created_at: '2026-09-01T18:00:00.000Z' },
      ],
      private_booking_sms_queue: options.queue ?? [],
      private_booking_send_idempotency: options.idempotency ?? [],
      signing_documents: [{ id: 'doc-contract', subject_type: 'private_booking', subject_id: 'booking-1' }],
      signing_events: options.signingEvents ?? [],
      customers: [{ id: 'customer-1', email: null, email_status: null, email_deactivated_at: null, mobile_number: '+447700900123' }],
      email_suppressions: [],
      notification_deliveries: [],
      notification_attempts: [],
      private_booking_audit: [],
    },
    {
      unique: {
        cron_job_runs: (row) => `${row.job_name}:${row.run_key}`,
        private_booking_send_idempotency: (row) => row.idempotency_key,
      },
    }
  )
}

async function runMonitorOn(isoDate: string) {
  vi.setSystemTime(atNineUtc(isoDate))
  // One run a day: the run lock is per day, and each walked day is a new one.
  state.db.tables.cron_job_runs.length = 0
  const response = await GET(new Request('http://localhost/api/cron/private-booking-monitor'))
  return { status: response.status, body: await response.json() }
}

const balanceEmailStages = (): string[] =>
  mockedSendEmail.mock.calls.map((call) => String(call[0].commType)).filter((type) => type.includes('balance_reminder'))

describe('balance reminders: two, not four (owner decision, 5 December 2026)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    state.flags = {}
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
    mockedQueueAndSend.mockResolvedValue({ success: true, requiresApproval: true, queueId: 'queue-1' })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('walks 10 days before the due date to 2 days after: the first reminder a week before, one the day before, nothing else', async () => {
    seed()
    const sentOn: Record<string, string[]> = {}

    // 16 September to 28 September: day -10 to day +2 around the due date of the 26th.
    for (let day = 16; day <= 28; day += 1) {
      const isoDate = `2026-09-${String(day).padStart(2, '0')}`
      const before = balanceEmailStages().length
      const result = await runMonitorOn(isoDate)
      expect(result.status, isoDate).toBe(200)
      const stages = balanceEmailStages().slice(before)
      if (stages.length > 0) sentOn[isoDate] = stages
    }

    expect(sentOn).toEqual({
      // Seven days before the deadline: the first reminder, "due by".
      '2026-09-19': ['private_booking_balance_reminder_21day'],
      // The day before: "due tomorrow".
      '2026-09-25': ['private_booking_balance_reminder_15day'],
    })
    // Nothing went by text either: every reminder was an email.
    expect(mockedQueueAndSend).not.toHaveBeenCalled()
    // And the two reservations are the only two the run took.
    expect(state.db.tables.private_booking_send_idempotency.map((row: any) => row.trigger_type)).toEqual([
      'balance_reminder_21day',
      'balance_reminder_15day',
    ])
  })

  it('never sends the 2-days-before or on-the-day stage, or queues one', async () => {
    seed()
    await runMonitorOn('2026-09-24')
    await runMonitorOn(DUE)
    expect(mockedSendEmail).not.toHaveBeenCalled()
    expect(mockedQueueAndSend).not.toHaveBeenCalled()
    expect(state.db.tables.private_booking_send_idempotency).toEqual([])
  })

  it('a text still queued for a retired stage is not sent, and is not queued again', async () => {
    seed({
      queue: [
        { id: 'old-2day', booking_id: 'booking-1', trigger_type: 'balance_reminder_16day', status: 'pending', metadata: { balance_due_date: DUE, balance_email_auto: true }, created_at: '2026-09-18T09:00:00.000Z' },
        { id: 'old-due', booking_id: 'booking-1', trigger_type: 'balance_reminder_due', status: 'approved', metadata: { balance_due_date: DUE, balance_email_auto: true }, created_at: '2026-09-18T09:00:00.000Z' },
      ],
    })

    await runMonitorOn('2026-09-24')
    await runMonitorOn(DUE)

    expect(mockedSendEmail).not.toHaveBeenCalled()
    expect(mockedQueueAndSend).not.toHaveBeenCalled()
    // The monitor leaves the rows alone: the queue refuses them and the daily sweep cancels them.
    expect(state.db.tables.private_booking_sms_queue.map((row: any) => row.status)).toEqual(['pending', 'approved'])
  })
})

describe('one automatic reminder a day to a booking (owner decision, 5 December 2026)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    state.flags = {}
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
    mockedQueueAndSend.mockResolvedValue({ success: true, requiresApproval: true, queueId: 'queue-1' })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a deposit reminder already sent to this booking today holds the balance reminder, and it is not reserved', async () => {
    seed({
      idempotency: [
        { idempotency_key: 'booking-1:deposit_reminder_1day:2026-09-19', booking_id: 'booking-1', trigger_type: 'deposit_reminder_1day', window_key: '2026-09-19', created_at: '2026-09-19T09:00:02.000Z' },
      ],
    })

    const result = await runMonitorOn('2026-09-19')

    expect(result.body.stats.balanceRemindersSent).toBe(0)
    expect(mockedSendEmail).not.toHaveBeenCalled()
    expect(state.db.tables.private_booking_send_idempotency).toHaveLength(1)

    // Tomorrow the reminder is still inside its window and goes.
    await runMonitorOn('2026-09-20')
    expect(balanceEmailStages()).toEqual(['private_booking_balance_reminder_21day'])
  })

  it('a signing reminder never holds a balance reminder back: the money reminder wins', async () => {
    seed({
      signingEvents: [{ id: 'e1', document_id: 'doc-contract', event: 'reminded', occurred_at: '2026-09-19T08:00:00.000Z' }],
    })

    const result = await runMonitorOn('2026-09-19')

    expect(result.body.stats.balanceRemindersSent).toBe(1)
    expect(balanceEmailStages()).toEqual(['private_booking_balance_reminder_21day'])
  })

  it('a record that cannot be read does not stop a balance reminder', async () => {
    seed()
    state.db.failures.push({ table: 'private_booking_send_idempotency', op: 'select', error: { message: 'connection reset' } })

    const result = await runMonitorOn('2026-09-19')

    expect(result.body.stats.balanceRemindersSent).toBe(1)
  })
})

describe('the event reminder text agrees with the number of guests', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    state.flags = {}
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
    mockedQueueAndSend.mockResolvedValue({ success: true, sent: true, queueId: 'queue-1' })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    [1, 'for your 1 guest.'],
    [2, 'for your 2 guests.'],
    [40, 'for your 40 guests.'],
  ])('%i guest(s): the text says it right', async (guests, expected) => {
    // No email address, so the reminder goes as a text. The event is on the 10th; the run is the 9th.
    seed()
    state.db.tables.private_bookings.length = 0
    state.db.tables.private_bookings.push({
      id: 'booking-1',
      status: 'confirmed',
      customer_id: 'customer-1',
      customer_first_name: 'Alex',
      customer_name: 'Alex Smith',
      contact_phone: '+447700900123',
      contact_email: null,
      event_date: '2026-10-10',
      start_time: '19:00:00',
      guest_count: guests,
      internal_notes: null,
    })

    await runMonitorOn('2026-10-09')

    const eventTexts = mockedQueueAndSend.mock.calls.map((call) => call[0]).filter((input) => input.trigger_type === 'event_reminder_1d')
    expect(eventTexts).toHaveLength(1)
    expect(eventTexts[0].message_body).toContain(expected)
    expect(eventTexts[0].message_body).not.toContain('1 guests')
  })
})
