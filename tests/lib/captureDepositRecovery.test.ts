import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The browser capture of a table deposit (bookings review, 19 December 2026):
 *  - the webhook can record the same capture first; that is a success, not money lost;
 *  - PayPal can answer ORDER_ALREADY_CAPTURED to a retry; the money is in, so carry on with it;
 *  - a guest still inside PayPal may pay in the ten-minute grace after the hold ends, but only while
 *    the booking's tables are still free;
 *  - the booking is stamped with when PayPal took the money.
 */

const mocks = vi.hoisted(() => ({
  getPayPalOrder: vi.fn(),
  capturePayPalPayment: vi.fn(),
  alert: vi.fn(),
  tablesFree: vi.fn(),
  confirmLapsed: vi.fn(),
  reconcile: vi.fn(),
}))

class FakeAlreadyCaptured extends Error {}

vi.mock('@/lib/paypal', () => ({
  PAYPAL_DEFAULT_CURRENCY: 'GBP',
  getPayPalOrder: mocks.getPayPalOrder,
  capturePayPalPayment: mocks.capturePayPalPayment,
  isPayPalOrderAlreadyCapturedError: (error: unknown) => error instanceof FakeAlreadyCaptured,
}))
vi.mock('@/lib/table-bookings/deposit-alerts', () => ({ alertTableDepositNeedsAPerson: mocks.alert }))
vi.mock('@/lib/table-bookings/lapsed-hold', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/lapsed-hold')>()),
  lapsedHoldTablesStillFree: mocks.tablesFree,
  confirmPaidLapsedHold: mocks.confirmLapsed,
}))
vi.mock('@/lib/table-bookings/paypal-deposit-reconcile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/paypal-deposit-reconcile')>()),
  reconcileTableDepositOrder: mocks.reconcile,
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/table-bookings/paypal-deposit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/paypal-deposit')>()),
  sendTableBookingDepositCapturedNotifications: vi.fn().mockResolvedValue({ confirmationChannel: 'email' }),
}))

import { captureTableDeposit } from '@/lib/table-bookings/capture-deposit'
import { createRecordingSupabase } from '../mocks/recordingSupabase'

const BOOKING_ID = 'c1111111-1111-4111-8111-111111111111'

function bookingRow(overrides: Record<string, unknown> = {}) {
  return {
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
    ...overrides,
  }
}

/** First read answers `first`; a write answers `updated`; a later read answers `reread`. */
function db(opts: { first: Record<string, unknown>; updated: boolean; reread?: Record<string, unknown> }) {
  const updates: Record<string, unknown>[] = []
  let reads = 0
  const supabase = createRecordingSupabase({
    tables: {
      table_bookings: (query) => {
        const update = query.calls.find((call) => call.method === 'update')
        if (update) {
          updates.push(update.args[0] as Record<string, unknown>)
          return { data: opts.updated ? { id: BOOKING_ID } : null, error: null }
        }
        reads++
        return { data: reads === 1 ? opts.first : opts.reread ?? null, error: null }
      },
    },
  })
  return { client: supabase.client as never, updates }
}

const input = { bookingId: BOOKING_ID, orderId: 'ORDER-1', source: 'guest payment link', createdVia: 'guest_table_payment' }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getPayPalOrder.mockResolvedValue({ purchase_units: [{ amount: { value: '160.00', currency_code: 'GBP' } }] })
  mocks.capturePayPalPayment.mockResolvedValue({
    transactionId: 'CAP-1',
    captureStatus: 'COMPLETED',
    amount: '160.00',
    currency: 'GBP',
    customId: BOOKING_ID,
    createTime: '2026-12-18T19:30:00Z',
  })
  mocks.tablesFree.mockResolvedValue(true)
  mocks.confirmLapsed.mockResolvedValue({ outcome: 'confirmed' })
})

describe('browser capture of a table deposit', () => {
  it('stamps the booking with when PayPal took the money', async () => {
    const { client, updates } = db({ first: bookingRow(), updated: true })

    const result = await captureTableDeposit(client, input)

    expect(result).toEqual({ ok: true, alreadyRecorded: false, confirmationChannel: 'email' })
    expect(updates[0]).toMatchObject({ confirmed_at: '2026-12-18T19:30:00Z', card_capture_completed_at: '2026-12-18T19:30:00Z' })
  })

  it('answers success, with no alert, when the webhook recorded the same capture first', async () => {
    const { client } = db({
      first: bookingRow(),
      updated: false,
      reread: { status: 'confirmed', paypal_deposit_capture_id: 'CAP-1' },
    })

    const result = await captureTableDeposit(client, input)

    expect(result).toEqual({ ok: true, alreadyRecorded: true, confirmationChannel: null })
    expect(mocks.alert).not.toHaveBeenCalled()
  })

  it('still alerts when a different capture is on the booking', async () => {
    const { client } = db({
      first: bookingRow(),
      updated: false,
      reread: { status: 'confirmed', paypal_deposit_capture_id: 'CAP-OTHER' },
    })

    const result = await captureTableDeposit(client, input)

    expect(result).toEqual({ ok: false, code: 'CAPTURED_BOOKING_UPDATE_FAILED' })
    expect(mocks.alert).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'capture_not_recorded' }))
  })

  it('carries on with the completed capture when PayPal says the order is already captured', async () => {
    mocks.capturePayPalPayment.mockRejectedValue(new FakeAlreadyCaptured('ORDER_ALREADY_CAPTURED'))
    mocks.getPayPalOrder
      .mockResolvedValueOnce({ purchase_units: [{ amount: { value: '160.00', currency_code: 'GBP' } }] })
      .mockResolvedValueOnce({
        status: 'COMPLETED',
        purchase_units: [{
          custom_id: BOOKING_ID,
          payments: { captures: [{ id: 'CAP-EARLIER', status: 'COMPLETED', amount: { value: '160.00', currency_code: 'GBP' }, create_time: '2026-12-18T19:29:00Z' }] },
        }],
      })
    const { client, updates } = db({ first: bookingRow(), updated: true })

    const result = await captureTableDeposit(client, input)

    expect(result).toMatchObject({ ok: true, alreadyRecorded: false })
    expect(updates[0]).toMatchObject({ paypal_deposit_capture_id: 'CAP-EARLIER', deposit_amount_locked: 160 })
  })

  it('lets a guest pay in the grace after the hold ends while the tables are still free', async () => {
    const { client } = db({ first: bookingRow({ hold_expires_at: new Date(Date.now() - 3 * 60 * 1000).toISOString() }), updated: true })

    const result = await captureTableDeposit(client, input)

    expect(mocks.tablesFree).toHaveBeenCalledWith(client, BOOKING_ID, expect.any(Date))
    expect(mocks.confirmLapsed).toHaveBeenCalledWith(client, expect.objectContaining({ bookingId: BOOKING_ID, orderId: expect.any(String), captureId: 'CAP-1', amountGbp: 160 }))
    expect(result).toMatchObject({ ok: true })
  })

  it('refuses before taking money in the grace when the table has gone to someone else', async () => {
    mocks.tablesFree.mockResolvedValue(false)
    const { client } = db({ first: bookingRow({ hold_expires_at: new Date(Date.now() - 3 * 60 * 1000).toISOString() }), updated: true })

    const result = await captureTableDeposit(client, input)

    expect(result).toEqual({ ok: false, code: 'NOT_PAYABLE', blockReason: 'hold_expired' })
    expect(mocks.capturePayPalPayment).not.toHaveBeenCalled()
  })

  it('sends the payment for review, unconfirmed, when the table goes while the guest is in PayPal', async () => {
    mocks.confirmLapsed.mockResolvedValue({ outcome: 'tables_taken' })
    mocks.reconcile.mockResolvedValue({ outcome: 'needs_attention' })
    const lapsed = bookingRow({ hold_expires_at: new Date(Date.now() - 3 * 60 * 1000).toISOString() })
    const { client, updates } = db({ first: lapsed, updated: true, reread: lapsed })

    const result = await captureTableDeposit(client, input)

    expect(mocks.capturePayPalPayment).toHaveBeenCalled()
    expect(mocks.reconcile).toHaveBeenCalledWith(client, expect.objectContaining({ id: BOOKING_ID }), { source: input.source })
    expect(updates).toHaveLength(0)
    expect(result).toEqual({ ok: false, code: 'CAPTURED_BOOKING_UPDATE_FAILED' })
  })

  it('refuses once the grace has passed too', async () => {
    const { client } = db({ first: bookingRow({ hold_expires_at: new Date(Date.now() - 11 * 60 * 1000).toISOString() }), updated: true })

    const result = await captureTableDeposit(client, input)

    expect(result).toEqual({ ok: false, code: 'NOT_PAYABLE', blockReason: 'hold_expired' })
    expect(mocks.capturePayPalPayment).not.toHaveBeenCalled()
  })
})
