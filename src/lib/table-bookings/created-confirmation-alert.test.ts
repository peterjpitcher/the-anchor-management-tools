import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A CONFIRMED booking whose confirmation did not reach the guest tells the manager, by booking
 * reference and reason code only, and never retries the send. The transports are stubbed; the
 * wording and decision code in bookings.ts is real.
 */

const notifyCustomerMock = vi.fn()
const alertMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/notifications/notify', () => ({ notifyCustomer: (input: unknown) => notifyCustomerMock(input) }))
vi.mock('@/lib/money-alerts', () => ({ alertMoneyNeedsAPerson: (...args: unknown[]) => alertMock(...args) }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }))
vi.mock('@/lib/twilio', () => ({ sendSMS: vi.fn(async () => ({ success: true, code: null, logFailure: false })) }))
vi.mock('@/lib/table-bookings/manage-booking', () => ({
  createTableManageToken: vi.fn(async () => ({ rawToken: 'raw', url: 'https://example.test/g/raw/table-manage', expiresAt: '2026-07-10T00:00:00.000Z' })),
}))
vi.mock('@/services/audit', () => ({ AuditService: { logAuditEvent: (...args: unknown[]) => auditMock(...args) } }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from: vi.fn() })) }))
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))

import { sendTableBookingCreatedSmsIfAllowed, type TableBookingRpcResult } from './bookings'

const CUSTOMER = {
  id: 'cust-1', first_name: 'Sam', last_name: 'Jones', mobile_e164: '+447700900123', mobile_number: '+447700900123',
  email: 'sam@example.test', sms_status: 'active', sms_opt_in: true, marketing_sms_opt_in: true,
  email_status: 'active', email_deactivated_at: null, marketing_email_opt_in: true,
}

function client(customer: Record<string, unknown> | null = CUSTOMER, error: { message: string } | null = null) {
  return {
    from: vi.fn(() => ({
      select: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: customer, error })) })) })),
    })),
  } as never
}

function result(partial: Partial<TableBookingRpcResult> = {}): TableBookingRpcResult {
  return {
    state: 'confirmed', table_booking_id: 'tb-1', booking_reference: 'TB-0001', party_size: 4,
    start_datetime: '2026-07-10T18:00:00.000Z', high_chair_count: 0, is_outside_seating: false, ...partial,
  }
}

const base = { customerId: 'cust-1', normalizedPhone: '+447700900123', alertManagerIfNotDelivered: true }

beforeEach(() => {
  vi.clearAllMocks()
  alertMock.mockResolvedValue({ sent: true, duplicate: false })
})

describe('sendTableBookingCreatedSmsIfAllowed: confirmation not delivered', () => {
  it('alerts with the reference only when no channel reached the guest, and does not retry', async () => {
    notifyCustomerMock.mockResolvedValue({
      selectedChannels: ['email', 'sms'],
      attempts: [
        { channel: 'email', success: false, error: 'mailbox for sam@example.test is full' },
        { channel: 'sms', success: false, code: 'rate_limit', error: 'To +447700900123 failed' },
      ],
    })

    const out = await sendTableBookingCreatedSmsIfAllowed(client(), { ...base, bookingResult: result() })

    expect(out.notificationSent).toBe(false)
    expect(notifyCustomerMock).toHaveBeenCalledTimes(1)
    expect(alertMock).toHaveBeenCalledTimes(1)
    const alert = alertMock.mock.calls[0][1]
    expect(alert).toMatchObject({ domain: 'table_bookings', bookingId: 'tb-1', kind: 'confirmation_not_delivered', subjectTag: 'BOOKING ACTION NEEDED' })
    const text = JSON.stringify(alert)
    expect(text).toContain('TB-0001')
    expect(text).not.toMatch(/sam@example|447700900123|Sam|Jones/)
  })

  it('alerts when the notification throws', async () => {
    notifyCustomerMock.mockRejectedValue(new Error('twilio down for +447700900123'))

    const out = await sendTableBookingCreatedSmsIfAllowed(client(), { ...base, bookingResult: result() })

    expect(out.sms).toMatchObject({ success: false })
    expect(alertMock).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(alertMock.mock.calls[0][1])).not.toContain('447700900123')
    expect(notifyCustomerMock).toHaveBeenCalledTimes(1)
  })

  it('alerts when the customer cannot be loaded, so no confirmation was even attempted', async () => {
    const out = await sendTableBookingCreatedSmsIfAllowed(client(null, { message: 'connection refused' }), { ...base, bookingResult: result() })

    expect(out).toEqual({ sms: null })
    expect(notifyCustomerMock).not.toHaveBeenCalled()
    expect(alertMock).toHaveBeenCalledTimes(1)
  })

  it('stays quiet when the guest was told, when the caller did not ask for alerts, and for a pending-payment booking', async () => {
    notifyCustomerMock.mockResolvedValue({ selectedChannels: ['email'], attempts: [{ channel: 'email', success: true }] })
    await sendTableBookingCreatedSmsIfAllowed(client(), { ...base, bookingResult: result() })

    notifyCustomerMock.mockResolvedValue({ selectedChannels: ['email'], attempts: [{ channel: 'email', success: false }] })
    await sendTableBookingCreatedSmsIfAllowed(client(), { customerId: 'cust-1', normalizedPhone: '+447700900123', bookingResult: result() })
    await sendTableBookingCreatedSmsIfAllowed(client(), { ...base, bookingResult: result({ state: 'pending_payment', hold_expires_at: '2026-07-10T20:00:00.000Z' }) })

    expect(alertMock).not.toHaveBeenCalled()
  })

  it('still returns the same answer when the alert itself throws', async () => {
    notifyCustomerMock.mockResolvedValue({ selectedChannels: ['email'], attempts: [{ channel: 'email', success: false }] })
    alertMock.mockRejectedValue(new Error('alert store down'))

    const out = await sendTableBookingCreatedSmsIfAllowed(client(), { ...base, bookingResult: result() })

    expect(out.notificationSent).toBe(false)
  })
})
