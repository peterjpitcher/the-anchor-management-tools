import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Money-flows review, 19 December 2026: a double submit or a retried capture gets
 * ORDER_ALREADY_CAPTURED from PayPal. The table path used to answer CAPTURE_FAILED while the money
 * was taken; it now records the capture through the reconciliation path, as the event path does.
 */

const mocks = vi.hoisted(() => ({
  getPayPalOrder: vi.fn(),
  capturePayPalPayment: vi.fn(),
  reconcile: vi.fn(),
}))

vi.mock('@/lib/paypal', () => ({
  PAYPAL_DEFAULT_CURRENCY: 'GBP',
  getPayPalOrder: mocks.getPayPalOrder,
  capturePayPalPayment: mocks.capturePayPalPayment,
  isPayPalOrderAlreadyCapturedError: (error: unknown) => (error as { alreadyCaptured?: boolean })?.alreadyCaptured === true,
  isPayPalOrderNotFoundError: () => false,
}))
vi.mock('@/lib/table-bookings/paypal-deposit-reconcile', () => ({
  TABLE_DEPOSIT_ORDER_BOOKING_COLUMNS: 'id',
  reconcileTableDepositOrder: mocks.reconcile,
}))
vi.mock('@/lib/table-bookings/deposit-alerts', () => ({ alertTableDepositNeedsAPerson: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { captureTableDeposit } from '@/lib/table-bookings/capture-deposit'
import { createRecordingSupabase } from '../mocks/recordingSupabase'

const BOOKING_ID = 'b1111111-1111-4111-8111-111111111111'

function supabase() {
  return createRecordingSupabase({
    tables: {
      table_bookings: () => ({
        data: {
          id: BOOKING_ID,
          status: 'pending_payment',
          payment_status: 'pending',
          hold_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          paypal_deposit_order_id: 'ORDER-1',
          paypal_deposit_capture_id: null,
          customer_id: 'cust-1',
          party_size: 16,
          deposit_amount: 160,
          deposit_amount_locked: null,
          deposit_waived: false,
          booking_type: null,
        },
        error: null,
      }),
    },
  })
}

const input = { bookingId: BOOKING_ID, orderId: 'ORDER-1', source: 'website capture', createdVia: 'api' }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getPayPalOrder.mockResolvedValue({ purchase_units: [{ amount: { value: '160.00', currency_code: 'GBP' } }] })
  mocks.capturePayPalPayment.mockRejectedValue(Object.assign(new Error('ORDER_ALREADY_CAPTURED'), { alreadyCaptured: true }))
})

describe('a table deposit PayPal says was already captured', () => {
  it('records it and answers success instead of CAPTURE_FAILED', async () => {
    mocks.reconcile.mockResolvedValue({ outcome: 'recorded', amountGbp: 160 })
    const db = supabase()
    await expect(captureTableDeposit(db.client as never, input)).resolves.toEqual({ ok: true, alreadyRecorded: true, confirmationChannel: null })
    expect(mocks.reconcile).toHaveBeenCalledWith(db.client, expect.objectContaining({ id: BOOKING_ID }), { source: 'api' })
  })

  it('tells the guest the team knows when the money needs a person', async () => {
    mocks.reconcile.mockResolvedValue({ outcome: 'needs_attention' })
    await expect(captureTableDeposit(supabase().client as never, input)).resolves.toEqual({ ok: false, code: 'CAPTURED_BOOKING_UPDATE_FAILED' })
  })

  it('still answers CAPTURE_FAILED when the order shows nothing paid', async () => {
    mocks.reconcile.mockResolvedValue({ outcome: 'not_paid' })
    await expect(captureTableDeposit(supabase().client as never, input)).resolves.toMatchObject({ ok: false, code: 'CAPTURE_FAILED' })
  })
})
