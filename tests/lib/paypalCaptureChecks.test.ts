import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkPayPalCapture, completedCaptureFromOrder, paypalAmountsMatch } from '@/lib/payments/paypal-capture-checks'
import { isLapsedHold, isTableBookingLive, lapsedHoldTablesStillFree, confirmPaidLapsedHold } from '@/lib/table-bookings/lapsed-hold'
import { getPayPalDepositCaptureBlockReason } from '@/lib/table-bookings/paypal-deposit'
import { createRecordingSupabase } from '../mocks/recordingSupabase'

describe('paypalAmountsMatch: the one amount comparison', () => {
  it('matches to the penny and no further', () => {
    expect(paypalAmountsMatch(80, 80.0)).toBe(true)
    expect(paypalAmountsMatch(0.1 + 0.2, 0.3)).toBe(true)
    expect(paypalAmountsMatch(80, 80.01)).toBe(false)
    expect(paypalAmountsMatch(Number.NaN, 80)).toBe(false)
  })
})

describe('checkPayPalCapture', () => {
  const expected = { bookingId: 'b-1', expectedGbp: 80, requireCustomId: true }

  it('passes a capture for this booking, in pounds, for what it owes', () => {
    expect(checkPayPalCapture({ customId: 'b-1', currency: 'gbp', amountValue: '80.00' }, expected)).toEqual({ ok: true, amountGbp: 80 })
  })

  it('refuses another booking, a missing custom_id where one is required, other currencies and other amounts', () => {
    expect(checkPayPalCapture({ customId: 'b-2', currency: 'GBP', amountValue: '80.00' }, expected)).toMatchObject({ reason: 'booking_mismatch' })
    expect(checkPayPalCapture({ customId: null, currency: 'GBP', amountValue: '80.00' }, expected)).toMatchObject({ reason: 'booking_mismatch' })
    expect(checkPayPalCapture({ customId: 'b-1', currency: 'USD', amountValue: '80.00' }, expected)).toMatchObject({ reason: 'currency_mismatch' })
    expect(checkPayPalCapture({ customId: 'b-1', currency: 'GBP', amountValue: 'abc' }, expected)).toMatchObject({ reason: 'amount_unreadable' })
    expect(checkPayPalCapture({ customId: 'b-1', currency: 'GBP', amountValue: '50.00' }, expected)).toMatchObject({ reason: 'amount_mismatch' })
  })

  it('accepts a missing custom_id when the caller binds by order id, but never a different one', () => {
    const byOrder = { ...expected, requireCustomId: false }
    expect(checkPayPalCapture({ customId: null, currency: 'GBP', amountValue: '80.00' }, byOrder)).toMatchObject({ ok: true })
    expect(checkPayPalCapture({ customId: 'b-2', currency: 'GBP', amountValue: '80.00' }, byOrder)).toMatchObject({ reason: 'booking_mismatch' })
  })

  it('reads the completed capture off an order', () => {
    const order = {
      purchase_units: [{
        custom_id: 'b-1',
        payments: { captures: [
          { id: 'C-0', status: 'DECLINED', amount: { value: '80.00', currency_code: 'GBP' } },
          { id: 'C-1', status: 'COMPLETED', amount: { value: '80.00', currency_code: 'GBP' }, create_time: '2026-12-18T10:00:00Z' },
        ] },
      }],
    }
    expect(completedCaptureFromOrder(order)).toEqual({ id: 'C-1', customId: 'b-1', currency: 'GBP', amountValue: '80.00', createTime: '2026-12-18T10:00:00Z' })
    expect(completedCaptureFromOrder({ purchase_units: [{ payments: { captures: [] } }] })).toBeNull()
  })
})

describe('the hold grace', () => {
  const now = new Date('2026-12-19T12:00:00Z')
  const booking = {
    id: 'b-1',
    status: 'pending_payment',
    payment_status: 'pending',
    hold_expires_at: '2026-12-19T11:55:00Z',
  }

  it('refuses the instant the hold passes unless the caller allows the grace', () => {
    expect(getPayPalDepositCaptureBlockReason(booking, now)).toBe('hold_expired')
    expect(getPayPalDepositCaptureBlockReason(booking, now, { graceMs: 10 * 60 * 1000 })).toBeNull()
    expect(getPayPalDepositCaptureBlockReason({ ...booking, hold_expires_at: '2026-12-19T11:49:00Z' }, now, { graceMs: 10 * 60 * 1000 })).toBe('hold_expired')
  })

  it('mirrors is_booking_live: a lapsed unpaid hold holds no table, a paid one does', () => {
    expect(isLapsedHold(booking, now)).toBe(true)
    expect(isTableBookingLive(booking, now)).toBe(false)
    expect(isTableBookingLive({ ...booking, payment_status: 'completed' }, now)).toBe(true)
    expect(isTableBookingLive({ status: 'confirmed' }, now)).toBe(true)
    expect(isTableBookingLive({ status: 'confirmed', left_at: '2026-12-19T11:00:00Z' }, now)).toBe(false)
    expect(isTableBookingLive({ status: 'no_show' }, now)).toBe(false)
  })
})

describe('lapsedHoldTablesStillFree', () => {
  const now = new Date('2026-12-19T12:00:00Z')
  const mine = [{ table_id: 't-1', start_datetime: '2026-12-20T18:00:00Z', end_datetime: '2026-12-20T20:15:00Z' }]

  function db(others: unknown[] | { error: string }, outside = false) {
    let call = 0
    return createRecordingSupabase({
      tables: {
        table_bookings: () => ({ data: { is_outside_seating: outside }, error: null }),
        booking_table_assignments: () => {
          call++
          if (call === 1) return { data: mine, error: null }
          return Array.isArray(others) ? { data: others, error: null } : { data: null, error: { message: others.error } }
        },
      },
    }).client as never
  }

  it('is free when nothing live overlaps', async () => {
    const free = await lapsedHoldTablesStillFree(db([
      { table_id: 't-1', start_datetime: '2026-12-20T19:00:00Z', end_datetime: '2026-12-20T21:00:00Z', booking: { status: 'cancelled' } },
      { table_id: 't-1', start_datetime: '2026-12-20T20:15:00Z', end_datetime: '2026-12-20T22:00:00Z', booking: { status: 'confirmed' } },
    ]), 'b-1', now)
    expect(free).toBe(true)
  })

  it('is taken when a live booking overlaps on the same table', async () => {
    const free = await lapsedHoldTablesStillFree(db([
      { table_id: 't-1', start_datetime: '2026-12-20T19:00:00Z', end_datetime: '2026-12-20T21:00:00Z', booking: [{ status: 'confirmed' }] },
    ]), 'b-1', now)
    expect(free).toBe(false)
  })

  it('cannot tell when the read fails, and says so', async () => {
    expect(await lapsedHoldTablesStillFree(db({ error: 'boom' }), 'b-1', now)).toBeNull()
  })

  it('cannot tell for an outside booking, whose garden places are not tied to a table', async () => {
    expect(await lapsedHoldTablesStillFree(db([], true), 'b-1', now)).toBeNull()
  })
})

describe('confirmPaidLapsedHold', () => {
  const input = { bookingId: 'b-1', orderId: 'ORDER-1', captureId: 'CAP-1', amountGbp: 40, capturedAtIso: '2026-12-26T18:00:00Z' }

  it('asks the database to recheck and confirm in one call, and passes its answer back', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 'tables_taken', error: null })
    expect(await confirmPaidLapsedHold({ rpc } as never, input)).toEqual({ outcome: 'tables_taken' })
    expect(rpc).toHaveBeenCalledWith('confirm_paid_lapsed_table_hold_v01', {
      p_booking_id: 'b-1', p_order_id: 'ORDER-1', p_capture_id: 'CAP-1', p_amount: 40, p_captured_at: '2026-12-26T18:00:00Z',
    })
  })

  it('reports a database error, or an answer it does not know, as an error and never as confirmed', async () => {
    const failed = vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect(await confirmPaidLapsedHold({ rpc: failed } as never, input)).toEqual({ outcome: null, error: 'boom' })
    const odd = vi.fn().mockResolvedValue({ data: 'maybe', error: null })
    expect(await confirmPaidLapsedHold({ rpc: odd } as never, input)).toMatchObject({ outcome: null })
  })
})

describe('PayPal client calls', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('PAYPAL_CLIENT_ID', 'id')
    vi.stubEnv('PAYPAL_CLIENT_SECRET', 'secret')
    vi.stubEnv('PAYPAL_ENVIRONMENT', 'sandbox')
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('sends a capture-<orderId> request id and a deadline, and returns when PayPal took the money', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: 'COMPLETED',
        purchase_units: [{
          custom_id: 'b-1',
          payments: { captures: [{ id: 'C-1', status: 'COMPLETED', amount: { value: '80.00', currency_code: 'GBP' }, create_time: '2026-12-18T10:00:00Z' }] },
        }],
      }), { status: 201 }))
    const { capturePayPalPayment } = await import('@/lib/paypal')

    const result = await capturePayPalPayment('ORDER-9', 'GBP')

    const [url, init] = fetchMock.mock.calls[1]
    expect(url).toContain('/v2/checkout/orders/ORDER-9/capture')
    expect((init as RequestInit).headers).toMatchObject({ 'PayPal-Request-Id': 'capture-ORDER-9' })
    expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal)
    expect(result.createTime).toBe('2026-12-18T10:00:00Z')
  })

  it('puts a deadline on reading an order', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'ORDER-9', status: 'CREATED' }), { status: 200 }))
    const { getPayPalOrder } = await import('@/lib/paypal')

    await getPayPalOrder('ORDER-9')

    expect((fetchMock.mock.calls[1][1] as RequestInit).signal).toBeInstanceOf(AbortSignal)
  })
})
