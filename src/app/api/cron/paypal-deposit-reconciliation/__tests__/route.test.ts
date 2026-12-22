import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mockAuthorizeCronRequest = vi.fn()
vi.mock('@/lib/cron-auth', () => ({
  authorizeCronRequest: mockAuthorizeCronRequest,
}))

const mockGetPayPalOrder = vi.fn()
const mockCapturePayPalPayment = vi.fn()
const mockIsPayPalOrderNotFoundError = vi.fn()
vi.mock('@/lib/paypal', () => ({
  PAYPAL_DEFAULT_CURRENCY: 'GBP',
  getPayPalOrder: mockGetPayPalOrder,
  capturePayPalPayment: mockCapturePayPalPayment,
  isPayPalOrderNotFoundError: mockIsPayPalOrderNotFoundError,
  PayPalApiError: class PayPalApiError extends Error {
    status = 500
    statusText = 'Internal Server Error'
    details = null
  },
}))

vi.mock('@/services/private-bookings', () => ({
  finalizeDepositPayment: vi.fn(),
}))

const mockAlertMoneyNeedsAPerson = vi.fn()
vi.mock('@/lib/money-alerts', () => ({
  alertMoneyNeedsAPerson: mockAlertMoneyNeedsAPerson,
  formatPounds: (amount: number) => `£${amount.toFixed(2)}`,
}))

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

const mockFetchLimit = vi.fn()
const fetchBookingsChain = {
  not: vi.fn(() => fetchBookingsChain),
  is: vi.fn(() => fetchBookingsChain),
  in: vi.fn(() => fetchBookingsChain),
  order: vi.fn(() => fetchBookingsChain),
  limit: mockFetchLimit,
}

const mockClearMaybeSingle = vi.fn()
const clearOrderChain = {
  eq: vi.fn(() => clearOrderChain),
  is: vi.fn(() => clearOrderChain),
  // The visit stamp: .update({ paypal_reconciliation_last_checked_at }).in('id', ids)
  in: vi.fn(() => Promise.resolve({ error: null })),
  select: vi.fn(() => ({ maybeSingle: mockClearMaybeSingle })),
}

const mockSelect = vi.fn(() => fetchBookingsChain)
const mockUpdate = vi.fn(() => clearOrderChain)
const mockAuditInsert = vi.fn()
const mockFrom = vi.fn((table: string) => {
  if (table === 'private_bookings') {
    return {
      select: mockSelect,
      update: mockUpdate,
    }
  }

  if (table === 'audit_logs') {
    return {
      insert: mockAuditInsert,
    }
  }

  throw new Error(`Unexpected table: ${table}`)
})

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: mockFrom,
  })),
}))

async function callRoute() {
  const { GET } = await import('../route')
  const request = new NextRequest('http://localhost/api/cron/paypal-deposit-reconciliation')
  return GET(request)
}

describe('PayPal deposit reconciliation cron', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()

    mockAuthorizeCronRequest.mockReturnValue({ authorized: true })
    mockFetchLimit.mockResolvedValue({
      data: [{
        id: 'booking-1',
        paypal_deposit_order_id: 'ORDER-STALE',
        deposit_amount: 100,
        status: 'confirmed',
      }],
      error: null,
    })
    mockClearMaybeSingle.mockResolvedValue({ data: { id: 'booking-1' }, error: null })
    mockAuditInsert.mockResolvedValue({ error: null })
  })

  it('clears a stale PayPal order id when PayPal no longer recognizes the order', async () => {
    const notFoundError = Object.assign(new Error('PayPal order not found'), { status: 404 })
    mockGetPayPalOrder.mockRejectedValueOnce(notFoundError)
    mockIsPayPalOrderNotFoundError.mockReturnValueOnce(true)

    const response = await callRoute()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.results).toEqual([{ bookingId: 'booking-1', outcome: 'cleared_missing_order' }])
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({
      paypal_deposit_order_id: null,
      updated_at: expect.any(String),
    }))
    expect(clearOrderChain.eq).toHaveBeenCalledWith('id', 'booking-1')
    expect(clearOrderChain.eq).toHaveBeenCalledWith('paypal_deposit_order_id', 'ORDER-STALE')
    expect(clearOrderChain.is).toHaveBeenCalledWith('deposit_paid_date', null)
    expect(mockAuditInsert).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'paypal_deposit_order_cleared',
      resource_type: 'private_booking',
      resource_id: 'booking-1',
      operation_status: 'success',
      additional_info: expect.objectContaining({
        order_id: 'ORDER-STALE',
        reason: 'paypal_order_not_found',
        source: 'reconciliation_cron',
      }),
    }))
    expect(mockCapturePayPalPayment).not.toHaveBeenCalled()
  })

  it('clears a PayPal order id after repeated lookup failures', async () => {
    mockFetchLimit.mockResolvedValueOnce({
      data: [{
        id: 'booking-1',
        paypal_deposit_order_id: 'ORDER-STUCK',
        deposit_amount: 100,
        status: 'confirmed',
        paypal_reconciliation_attempts: 4,
      }],
      error: null,
    })
    mockGetPayPalOrder.mockRejectedValueOnce(new Error('PayPal lookup failed'))
    mockIsPayPalOrderNotFoundError.mockReturnValueOnce(false)

    const response = await callRoute()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.results).toEqual([{ bookingId: 'booking-1', outcome: 'cleared_exhausted_retries' }])
    expect(mockUpdate).toHaveBeenNthCalledWith(2, expect.objectContaining({
      paypal_reconciliation_attempts: 5,
      paypal_reconciliation_last_error: expect.stringContaining('PayPal lookup failed'),
      updated_at: expect.any(String),
    }))
    expect(mockUpdate).toHaveBeenNthCalledWith(3, expect.objectContaining({
      paypal_deposit_order_id: null,
      paypal_reconciliation_attempts: 0,
      paypal_reconciliation_last_error: null,
      updated_at: expect.any(String),
    }))
    expect(mockAuditInsert).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'paypal_deposit_order_cleared',
      additional_info: expect.objectContaining({
        order_id: 'ORDER-STUCK',
        reason: 'paypal_order_exhausted_retries',
      }),
    }))
  })

  // BK-019: the order can be COMPLETED while PayPal still holds its capture as PENDING; the
  // deposit used to be recorded as paid from the order's status alone.
  it('records no deposit for a completed order whose capture PayPal is still holding', async () => {
    const { finalizeDepositPayment } = await import('@/services/private-bookings')
    mockGetPayPalOrder.mockResolvedValueOnce({
      status: 'COMPLETED',
      purchase_units: [{ payments: { captures: [{ id: 'CAPTURE-1', status: 'PENDING', amount: { value: '100.00', currency_code: 'GBP' } }] } }],
    })

    const response = await callRoute()
    const body = await response.json()

    expect(body.results).toEqual([{ bookingId: 'booking-1', outcome: 'capture_pending' }])
    expect(finalizeDepositPayment).not.toHaveBeenCalled()
    // BK-114: a person is told, once per booking and kind.
    expect(mockAlertMoneyNeedsAPerson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      domain: 'private_bookings',
      bookingId: 'booking-1',
      kind: 'capture_pending',
    }))
  })

  it('tells a manager when a completed deposit does not match what the booking owes', async () => {
    mockGetPayPalOrder.mockResolvedValueOnce({
      status: 'COMPLETED',
      purchase_units: [{ payments: { captures: [{ id: 'CAPTURE-1', status: 'COMPLETED', amount: { value: '90.00', currency_code: 'GBP' } }] } }],
    })

    const response = await callRoute()
    const body = await response.json()

    expect(body.results).toEqual([{ bookingId: 'booking-1', outcome: 'amount_mismatch' }])
    expect(mockAlertMoneyNeedsAPerson).toHaveBeenCalledTimes(1)
    expect(mockAlertMoneyNeedsAPerson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'amount_mismatch' }))
  })

  it('records no deposit when the capture it makes for an approved order is not completed', async () => {
    const { finalizeDepositPayment } = await import('@/services/private-bookings')
    mockGetPayPalOrder.mockResolvedValueOnce({
      status: 'APPROVED',
      purchase_units: [{ amount: { value: '100.00', currency_code: 'GBP' } }],
    })
    mockCapturePayPalPayment.mockResolvedValueOnce({ transactionId: 'CAPTURE-1', status: 'COMPLETED', captureStatus: 'DECLINED', amount: '100.00', currency: 'GBP' })

    const response = await callRoute()
    const body = await response.json()

    expect(body.results).toEqual([{ bookingId: 'booking-1', outcome: 'capture_declined' }])
    expect(finalizeDepositPayment).not.toHaveBeenCalled()
  })

  // BK-063: cancelled bookings used to be left out, so money PayPal took after a cancellation was
  // never found. They are looked at now, and nothing is ever taken for them.
  describe('a booking that has closed', () => {
    beforeEach(() => {
      mockFetchLimit.mockResolvedValue({
        data: [{ id: 'booking-1', paypal_deposit_order_id: 'ORDER-LATE', deposit_amount: 100, status: 'cancelled' }],
        error: null,
      })
    })

    it('is included in the sweep', async () => {
      mockGetPayPalOrder.mockResolvedValueOnce({ status: 'CREATED', purchase_units: [{ amount: { value: '100.00', currency_code: 'GBP' } }] })

      await callRoute()

      expect(fetchBookingsChain.in).toHaveBeenCalledWith('status', ['draft', 'confirmed', 'cancelled', 'completed'])
    })

    it('records a deposit PayPal already took, whatever the amount, for refunding', async () => {
      const { finalizeDepositPayment } = await import('@/services/private-bookings')
      vi.mocked(finalizeDepositPayment).mockResolvedValueOnce({ success: true, paidAfterClose: true } as never)
      mockGetPayPalOrder.mockResolvedValueOnce({
        status: 'COMPLETED',
        purchase_units: [{ payments: { captures: [{ id: 'CAPTURE-LATE', status: 'COMPLETED', amount: { value: '90.00', currency_code: 'GBP' } }] } }],
      })

      const response = await callRoute()
      const body = await response.json()

      expect(body.results).toEqual([{ bookingId: 'booking-1', outcome: 'recorded_after_close' }])
      expect(finalizeDepositPayment).toHaveBeenCalledWith(
        { bookingId: 'booking-1', amount: 90, method: 'paypal', paypalCaptureId: 'CAPTURE-LATE' },
        expect.anything(),
      )
      // Not the amount-mismatch alert: finalizeDepositPayment tells the manager about this one.
      expect(mockAlertMoneyNeedsAPerson).not.toHaveBeenCalled()
      expect(mockAuditInsert).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'paypal_deposit_reconciled_after_close' }))
    })

    it('never takes an approved payment, and clears the order instead', async () => {
      const { finalizeDepositPayment } = await import('@/services/private-bookings')
      mockGetPayPalOrder.mockResolvedValueOnce({ status: 'APPROVED', purchase_units: [{ amount: { value: '100.00', currency_code: 'GBP' } }] })

      const response = await callRoute()
      const body = await response.json()

      expect(body.results).toEqual([{ bookingId: 'booking-1', outcome: 'cleared_booking_closed' }])
      expect(mockCapturePayPalPayment).not.toHaveBeenCalled()
      expect(finalizeDepositPayment).not.toHaveBeenCalled()
      expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ paypal_deposit_order_id: null }))
      expect(mockAuditInsert).toHaveBeenCalledWith(expect.objectContaining({
        operation_type: 'paypal_deposit_order_cleared_booking_closed',
        additional_info: expect.objectContaining({ reason: 'booking_closed', order_status: 'APPROVED' }),
      }))
    })
  })

  // Bookings review, 19 December 2026: the sweep captured an approved order and only then compared
  // the amount, so a deposit staff had changed after the guest approved was taken at the old figure.
  it('never captures an approved order whose amount no longer matches the deposit, and clears it', async () => {
    const { finalizeDepositPayment } = await import('@/services/private-bookings')
    mockGetPayPalOrder.mockResolvedValueOnce({
      status: 'APPROVED',
      purchase_units: [{ amount: { value: '80.00', currency_code: 'GBP' } }],
    })

    const response = await callRoute()
    const body = await response.json()

    expect(body.results).toEqual([{ bookingId: 'booking-1', outcome: 'amount_mismatch_not_captured' }])
    expect(mockCapturePayPalPayment).not.toHaveBeenCalled()
    expect(finalizeDepositPayment).not.toHaveBeenCalled()
    expect(mockAlertMoneyNeedsAPerson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'amount_mismatch' }))
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ paypal_deposit_order_id: null }))
    expect(mockAuditInsert).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'paypal_deposit_order_cleared_amount_mismatch',
      additional_info: expect.objectContaining({ reason: 'deposit_amount_changed' }),
    }))
  })

  it('visits the oldest-checked bookings first and stamps each visit', async () => {
    mockGetPayPalOrder.mockResolvedValueOnce({ status: 'CREATED', purchase_units: [{ amount: { value: '100.00', currency_code: 'GBP' } }] })

    await callRoute()

    expect(fetchBookingsChain.order).toHaveBeenCalledWith('paypal_reconciliation_last_checked_at', { ascending: true, nullsFirst: true })
    expect(mockUpdate).toHaveBeenNthCalledWith(1, { paypal_reconciliation_last_checked_at: expect.any(String) })
    expect(clearOrderChain.in).toHaveBeenCalledWith('id', ['booking-1'])
  })
})
