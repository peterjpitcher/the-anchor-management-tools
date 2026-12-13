import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The 10:00 London reminder job (R2): it acts at 10:00 London all year, and a failed send is named
 * by booking reference, raises the cron alert, and is never retried or released. The clock is
 * pinned with fake Date only, so this runs the same under TEST_TZ=Europe/London and UTC.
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
  createBookingConfirmToken: vi.fn(async () => ({ url: 'https://management.example.com/g/t/confirm-booking', rawToken: 't', expiresAt: '2026-12-14T18:30:00Z' })),
}))
const createShortLinkInternal = vi.hoisted(() => vi.fn())
vi.mock('@/services/short-links', () => ({ ShortLinkService: { createShortLinkInternal } }))

import { sendEmail } from '@/lib/email/emailService'
import { sendSMS } from '@/lib/twilio'
import { reportCronFailure } from '@/lib/cron/alerting'
import { createAdminClient } from '@/lib/supabase/admin'
import { GET } from '@/app/api/cron/table-booking-confirm/route'
import { createBookingConfirmToken } from '@/lib/table-bookings/manage-booking'
import { called, createRecordingSupabase } from '../mocks/recordingSupabase'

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

function setup(references: string[] = ['TB-0001'], bookingDate = '2026-12-12') {
  const rows = references.map((reference, index) => ({
    id: `tb-${index + 1}`,
    booking_reference: reference,
    booking_date: bookingDate,
    booking_time: '19:30:00',
    start_datetime: null,
    party_size: 4,
    status: 'confirmed',
    guest_confirmed_at: null,
    customer_id: 'cust-1',
    customers: JANE,
  }))
  const db = createRecordingSupabase({
    tables: {
      table_bookings: () => ({ data: rows, error: null }),
      table_booking_confirm_reminders: (query) => (called(query, 'insert') ? { error: null } : { data: [], error: null }),
      notification_deliveries: (query) =>
        called(query, 'insert') ? { data: { id: 'delivery-1' }, error: null } : { data: null, error: null },
      notification_attempts: () => ({ data: null, error: null }),
    },
  })
  vi.mocked(createAdminClient).mockReturnValue(db.client as never)
  return db
}

async function run() {
  const response = await GET(new Request('http://localhost/api/cron/table-booking-confirm') as never)
  return { status: response.status, body: await response.json() }
}

afterEach(() => {
  vi.useRealTimers()
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-11T10:00:00Z'))
  vi.mocked(sendEmail).mockResolvedValue({ success: true, messageId: 're_1' } as never)
  vi.mocked(sendSMS).mockResolvedValue({ success: true, sid: 'SM1' } as never)
  vi.mocked(reportCronFailure).mockResolvedValue(true)
  createShortLinkInternal.mockResolvedValue({ short_code: 'cf1', full_url: 'https://l.the-anchor.pub/cf1', already_exists: false })
})

describe('10:00 London guard', () => {
  it.each([
    ['winter, 10:00 UTC is 10:00 London', '2026-12-11T10:00:00Z', true],
    ['winter, 09:00 UTC is 09:00 London', '2026-12-11T09:00:00Z', false],
    ['summer, 09:00 UTC is 10:00 London', '2026-09-11T09:00:00Z', true],
    ['summer, 10:00 UTC is 11:00 London', '2026-09-11T10:00:00Z', false],
  ])('%s', async (_label, instant, acts) => {
    vi.setSystemTime(new Date(instant))
    const db = setup(['TB-0001'], instant.startsWith('2026-09') ? '2026-09-12' : '2026-12-12')

    const { body } = await run()

    if (acts) {
      expect(body).toEqual(expect.objectContaining({ success: true, sent: 1 }))
      expect(sendEmail).toHaveBeenCalledTimes(1)
    } else {
      expect(body.state).toBe('not_due')
      expect(sendEmail).not.toHaveBeenCalled()
      expect(db.queries.filter((query) => query.table !== 'cron_job_runs')).toEqual([])
    }
  })
})

describe('a failed send is seen and never re-sent', () => {
  it('names the failed references in the answer, alerts with them, keeps the ledger claim and does not retry', async () => {
    vi.mocked(sendEmail).mockResolvedValue({ success: false, error: 'Resend 500' } as never)
    vi.mocked(sendSMS).mockResolvedValue({ success: false, error: 'Twilio 21211' } as never)
    const db = setup(['TB-0001', 'TB-0002'])

    const { status, body } = await run()

    expect(status).toBe(200)
    expect(body).toEqual(expect.objectContaining({ sent: 0, failed: 2, failedReferences: ['TB-0001', 'TB-0002'] }))
    // One attempt per booking, never a second.
    expect(sendEmail).toHaveBeenCalledTimes(2)
    // The claim stays: nothing deletes or updates the ledger.
    const ledger = db.queries.filter((query) => query.table === 'table_booking_confirm_reminders')
    expect(ledger.some((query) => called(query, 'delete') || called(query, 'update'))).toBe(false)
    expect(reportCronFailure).toHaveBeenCalledTimes(1)
    const [jobName, error, context] = vi.mocked(reportCronFailure).mock.calls[0]
    expect(jobName).toBe('table-booking-confirm')
    expect((error as Error).message).toContain('TB-0001, TB-0002')
    expect(context).toEqual({ failedReferences: 'TB-0001, TB-0002' })
  })

  it('names the reference when something throws before the send, still without a retry', async () => {
    vi.mocked(createBookingConfirmToken).mockRejectedValueOnce(new Error('token insert failed'))
    setup()

    const { body } = await run()

    expect(body).toEqual(expect.objectContaining({ failed: 1, failedReferences: ['TB-0001'] }))
    expect(sendEmail).not.toHaveBeenCalled()
    expect(reportCronFailure).toHaveBeenCalledTimes(1)
  })

  it('raises no alert when every send worked', async () => {
    setup()
    const { body } = await run()
    expect(body).toEqual(expect.objectContaining({ sent: 1, failed: 0, failedReferences: [] }))
    expect(reportCronFailure).not.toHaveBeenCalled()
  })
})
