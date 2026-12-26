import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * PayPal took a table deposit for a booking that could no longer take it (cancelled, or its hold
 * had run out). The webhook used to log that and stop, so the money sat in PayPal with nothing on
 * the booking and nobody was told (BK-010, customer bookings review of 24 October 2026). Staff must
 * now hear about it, once per capture, and a booking that can take the payment must not raise it.
 *
 * A booking that had closed (cancelled, no-show, completed) now goes further (BK-047, owner
 * decision D19): the capture is handed to settleDepositOnClosedBooking, which records it on the
 * booking, keeps it closed and refunds a cancelled one in full. Tested in lateDeposit.test.ts.
 */

const reportPaymentAlert = vi.fn()
const claimIdempotencyKey = vi.fn()
const logAuditEvent = vi.fn()
const sendTableBookingDepositCapturedNotifications = vi.fn()

vi.mock('@/lib/cron/alerting', () => ({ reportPaymentAlert: (...args: unknown[]) => reportPaymentAlert(...args) }))
vi.mock('@/lib/api/idempotency', () => ({
  claimIdempotencyKey: (...args: unknown[]) => claimIdempotencyKey(...args),
  computeIdempotencyRequestHash: () => 'hash',
  persistIdempotencyResponse: vi.fn().mockResolvedValue(undefined),
  releaseIdempotencyClaim: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: (...args: unknown[]) => logAuditEvent(...args) }))
vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env')>()),
  getAppUrl: () => 'https://management.example.test',
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/table-bookings/paypal-deposit', async () => {
  const actual = await vi.importActual<typeof import('@/lib/table-bookings/paypal-deposit')>('@/lib/table-bookings/paypal-deposit')
  return {
    ...actual,
    sendTableBookingDepositCapturedNotifications: (...args: unknown[]) => sendTableBookingDepositCapturedNotifications(...args),
  }
})

const settleDepositOnClosedBooking = vi.fn()
vi.mock('@/lib/table-bookings/late-deposit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/late-deposit')>()),
  settleDepositOnClosedBooking: (...args: unknown[]) => settleDepositOnClosedBooking(...args),
}))

// Confirming a lapsed hold (recheck and confirm in one transaction) is the database function's job,
// tested on its own (scripts/testing/confirm-paid-lapsed-table-hold-postgres.py).
const confirmPaidLapsedHold = vi.fn()
vi.mock('@/lib/table-bookings/lapsed-hold', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/lapsed-hold')>()),
  confirmPaidLapsedHold: (...args: unknown[]) => confirmPaidLapsedHold(...args),
}))

const { handleDepositCaptureCompleted } = await import('@/lib/paypal-domains/table-bookings')

const BOOKING_ID = '11111111-1111-4111-8111-111111111111'

/** Booking reads answer `booking`; every write is kept, and an update reports one row changed. */
function supabaseWith(booking: Record<string, unknown>) {
  const updates: Record<string, unknown>[] = []
  const client = {
    from: () => {
      let op: 'select' | 'update' = 'select'
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'not', 'neq', 'in']) chain[m] = () => chain
      chain.update = (values: Record<string, unknown>) => {
        op = 'update'
        updates.push(values)
        return chain
      }
      chain.maybeSingle = async () => ({ data: op === 'update' ? { id: BOOKING_ID } : booking, error: null })
      ;(chain as { then?: unknown }).then = (resolve: (value: unknown) => void) => resolve({ data: null, error: null })
      return chain
    },
  }
  return { client: client as never, updates }
}

function captureEvent() {
  return {
    id: 'WH-1',
    event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: {
      id: 'CAP-1',
      amount: { value: '40.00', currency_code: 'GBP' },
      supplementary_data: { related_ids: { order_id: 'ORDER-1' } },
    },
  }
}

const cancelledBooking = {
  id: BOOKING_ID,
  status: 'cancelled',
  payment_status: 'pending',
  hold_expires_at: null,
  paypal_deposit_order_id: 'ORDER-1',
  paypal_deposit_capture_id: null,
  customer_id: 'cust-1',
  booking_reference: 'TB-1',
  party_size: 8,
  deposit_amount: 40,
  deposit_amount_locked: null,
  deposit_waived: false,
  booking_type: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  reportPaymentAlert.mockResolvedValue({ sent: true })
  claimIdempotencyKey.mockResolvedValue({ state: 'claimed' })
  logAuditEvent.mockResolvedValue(undefined)
  settleDepositOnClosedBooking.mockResolvedValue({ outcome: 'refunded', amountGbp: 40 })
  confirmPaidLapsedHold.mockResolvedValue({ outcome: 'confirmed' })
})

describe('a PayPal deposit captured for a booking that can no longer take it', () => {
  it('hands a capture on a cancelled booking to the closed-booking settle step, and never confirms it', async () => {
    const { client, updates } = supabaseWith(cancelledBooking)

    await handleDepositCaptureCompleted(client, captureEvent())

    expect(settleDepositOnClosedBooking).toHaveBeenCalledWith(client, {
      bookingId: BOOKING_ID,
      captureId: 'CAP-1',
      orderId: 'ORDER-1',
      amountGbp: 40,
      capturedAtIso: null,
      source: 'webhook',
    })
    // No confirming write and no "deposit confirmed" message from the webhook itself.
    expect(updates).toEqual([])
    expect(sendTableBookingDepositCapturedNotifications).not.toHaveBeenCalled()
  })

  it('lets PayPal retry when the closed booking could not be updated', async () => {
    settleDepositOnClosedBooking.mockResolvedValue({ outcome: 'record_failed' })
    const { client } = supabaseWith(cancelledBooking)

    await expect(handleDepositCaptureCompleted(client, captureEvent())).rejects.toThrow(/closed table booking/)
  })

  it('still only alerts when the capture is not in pounds', async () => {
    const { client } = supabaseWith(cancelledBooking)
    const event = captureEvent()
    event.resource.amount.currency_code = 'USD'

    await handleDepositCaptureCompleted(client, event)

    expect(settleDepositOnClosedBooking).not.toHaveBeenCalled()
    expect(reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(reportPaymentAlert.mock.calls[0][0].context).toMatchObject({ 'Why it was not recorded': 'booking_closed' })
  })

  it('confirms a deposit that lands after the hold ran out while the table is still free', async () => {
    const { client, updates } = supabaseWith({ ...cancelledBooking, status: 'pending_payment', hold_expires_at: '2026-01-01T00:00:00Z' })

    await handleDepositCaptureCompleted(client, captureEvent())

    expect(confirmPaidLapsedHold).toHaveBeenCalledWith(client, expect.objectContaining({ bookingId: BOOKING_ID, orderId: expect.any(String), captureId: 'CAP-1', amountGbp: 40 }))
    // The database function wrote the confirmation; no second plain update.
    expect(updates).toEqual([])
    expect(sendTableBookingDepositCapturedNotifications).toHaveBeenCalledTimes(1)
  })

  it('never confirms a lapsed hold onto a table another party now has: records the money and tells a person', async () => {
    confirmPaidLapsedHold.mockResolvedValue({ outcome: 'tables_taken' })
    const { client, updates } = supabaseWith({ ...cancelledBooking, status: 'pending_payment', hold_expires_at: '2026-01-01T00:00:00Z' })

    await handleDepositCaptureCompleted(client, captureEvent())

    expect(updates[0]).toMatchObject({ paypal_deposit_capture_id: 'CAP-1', deposit_amount_locked: 40, deposit_review_needed_at: expect.any(String) })
    expect(updates[0]).not.toHaveProperty('status')
    expect(updates[0]).not.toHaveProperty('payment_status')
    expect(sendTableBookingDepositCapturedNotifications).not.toHaveBeenCalled()
    expect(reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(reportPaymentAlert.mock.calls[0][0].summary).toMatch(/after its hold had run out and its table has since been booked/)
  })

  it('does not email twice when PayPal delivers the same lapsed-hold capture again', async () => {
    confirmPaidLapsedHold.mockResolvedValue({ outcome: 'tables_taken' })
    claimIdempotencyKey.mockResolvedValue({ state: 'replay', response: { state: 'alerted' } })
    const { client } = supabaseWith({ ...cancelledBooking, status: 'pending_payment', hold_expires_at: '2026-01-01T00:00:00Z' })

    await handleDepositCaptureCompleted(client, captureEvent())

    expect(reportPaymentAlert).not.toHaveBeenCalled()
  })

  it('does nothing once the capture is recorded, so a redelivery cannot refund twice', async () => {
    const { client, updates } = supabaseWith({ ...cancelledBooking, paypal_deposit_capture_id: 'CAP-1', payment_status: 'refunded' })

    await handleDepositCaptureCompleted(client, captureEvent())

    expect(settleDepositOnClosedBooking).not.toHaveBeenCalled()
    expect(updates).toEqual([])
  })

  it('raises nothing for a booking that is still waiting for its deposit', async () => {
    const holdFuture = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const { client, updates } = supabaseWith({ ...cancelledBooking, status: 'pending_payment', hold_expires_at: holdFuture })

    await handleDepositCaptureCompleted(client, captureEvent())

    expect(updates).toHaveLength(1)
    expect(reportPaymentAlert).not.toHaveBeenCalled()
    expect(sendTableBookingDepositCapturedNotifications).toHaveBeenCalledTimes(1)
  })
})
