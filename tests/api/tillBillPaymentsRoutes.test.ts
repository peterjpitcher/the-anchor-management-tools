import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * /api/till/bill-payments (OJ-EPOS slices L24 and A18). The real key guard runs with the key table,
 * the two bill payment tables and a fake PayPal behind them, so nothing reaches PayPal and every id,
 * amount and name is made up.
 */

type Row = Record<string, any> // a fake table row

const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  failOn: null as null | { table: string; action: string },
  nextId: 1,
}))

const HOLD = '11111111-1111-4111-8111-111111111111'
const OTHER_HOLD = '22222222-2222-4222-8222-222222222222'

function chain(table: string) {
  const filters: Array<(row: Row) => boolean> = []
  let action: 'select' | 'insert' | 'update' = 'select'
  let payload: Row = {}
  let limit = Infinity
  const c: Record<string, any> = {}
  c.select = () => c
  c.insert = (value: Row) => {
    action = 'insert'
    payload = value
    return c
  }
  c.update = (value: Row) => {
    action = 'update'
    payload = value
    return c
  }
  c.eq = (column: string, value: unknown) => {
    filters.push((row) => row[column] === value)
    return c
  }
  c.is = (column: string, value: unknown) => {
    filters.push((row) => (row[column] ?? null) === value)
    return c
  }
  c.in = () => c
  c.order = () => c
  c.range = () => c
  c.lt = () => c
  c.gte = () => c
  c.neq = () => c
  c.limit = (value: number) => {
    limit = value
    return c
  }
  const run = (): { data: any; error: any; count?: number } => {
    if (db.failOn && db.failOn.table === table && db.failOn.action === action) {
      return { data: null, error: { code: 'XX000', message: 'database down' } }
    }
    // The key guard's own tables: the fake ignores the key hash and answers the one key, and no usage.
    if (table === 'api_keys') return { data: action === 'update' ? [{ id: 'key-1' }] : db.tables.api_keys, error: null }
    if (table === 'api_usage') return { data: null, error: null, count: 0 }
    const rows = (db.tables[table] ??= [])
    if (action === 'insert') {
      const row: Row = { id: `id-${db.nextId++}`, state: 'created', refunded_pence: 0, status: 'pending', ...payload }
      const unique: Record<string, string[]> = {
        till_bill_payments: ['till_online_payment_id', 'paypal_order_id', 'capture_id'],
        till_bill_payment_refunds: ['request_id', 'paypal_refund_id'],
      }
      for (const column of unique[table] ?? []) {
        if (row[column] != null && rows.some((other) => other[column] === row[column])) {
          return { data: null, error: { code: '23505', message: 'duplicate key' } }
        }
      }
      rows.push(row)
      return { data: [row], error: null }
    }
    const matched = rows.filter((row) => filters.every((test) => test(row))).slice(0, limit)
    if (action === 'update') {
      for (const row of matched) Object.assign(row, payload)
    }
    return { data: matched.map((row) => ({ ...row })), error: null, count: matched.length }
  }
  const one = () => {
    const result = run()
    return { ...result, data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data }
  }
  c.maybeSingle = () => Promise.resolve(one())
  c.single = () => Promise.resolve(one())
  c.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(run()).then(resolve, reject)
  return c
}

const paypal = vi.hoisted(() => ({
  createTillBillCardOrder: vi.fn(),
  getPayPalOrder: vi.fn(),
  capturePayPalPayment: vi.fn(),
  refundPayPalPayment: vi.fn(),
  getPayPalPublicClientId: vi.fn(),
}))

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => undefined }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (table: string) => chain(table) }) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('@/lib/paypal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/paypal')>()),
  ...paypal,
}))

import { PayPalApiError } from '@/lib/paypal'
import { POST as createRoute } from '@/app/api/till/bill-payments/route'
import { GET as statusRoute } from '@/app/api/till/bill-payments/[online_payment_id]/route'
import { POST as captureRoute } from '@/app/api/till/bill-payments/[online_payment_id]/capture/route'
import { POST as refundRoute } from '@/app/api/till/bill-payments/[online_payment_id]/refund/route'

const KEY = { id: 'key-1', name: 'Till', permissions: ['write:till_bill_payments'], rate_limit: 5000, is_active: true, expires_at: null }

const BASE = 'https://management.example.com/api/till/bill-payments'

function post(path: string, payload?: unknown, headers: Record<string, string> = { 'x-api-key': 'secret' }): NextRequest {
  return new NextRequest(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: payload === undefined ? undefined : typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
}
const get = (path: string) => new NextRequest(`${BASE}${path}`, { method: 'GET', headers: { 'x-api-key': 'secret' } })
const params = (id: string) => ({ params: Promise.resolve({ online_payment_id: id }) })

async function answer(response: Response) {
  return { status: response.status, body: await response.json(), cache: response.headers.get('Cache-Control') }
}

function paypalOrder(overrides: { status?: string; customId?: string; value?: string; capture?: Row | null } = {}) {
  const capture = overrides.capture === undefined ? undefined : overrides.capture
  return {
    id: 'ORDER-1',
    status: overrides.status ?? 'APPROVED',
    purchase_units: [
      {
        custom_id: overrides.customId ?? `till_bill:${HOLD}`,
        amount: { currency_code: 'GBP', value: overrides.value ?? '12.50' },
        ...(capture ? { payments: { captures: [capture] } } : {}),
      },
    ],
  }
}

const captured = (over: Row = {}) => ({
  transactionId: 'CAP-1',
  status: 'COMPLETED',
  captureStatus: 'COMPLETED',
  captureStatusReason: null,
  payerId: 'PAYER',
  amount: '12.50',
  currency: 'GBP',
  customId: `till_bill:${HOLD}`,
  ...over,
})

function seedPayment(over: Row = {}): Row {
  const row = {
    id: 'pay-1',
    till_online_payment_id: HOLD,
    paypal_order_id: 'ORDER-1',
    capture_id: null,
    amount_pence: 1250,
    currency: 'GBP',
    label: 'Order 7',
    state: 'created',
    refunded_pence: 0,
    fee_pence: null,
    problem: null,
    ...over,
  }
  db.tables.till_bill_payments = [row]
  return row
}

beforeEach(() => {
  vi.clearAllMocks()
  db.tables = { api_keys: [{ ...KEY }], api_usage: [], till_bill_payments: [], till_bill_payment_refunds: [] }
  db.failOn = null
  db.nextId = 1
  paypal.getPayPalPublicClientId.mockReturnValue('client-id-1')
  paypal.createTillBillCardOrder.mockResolvedValue({ orderId: 'ORDER-1' })
  paypal.getPayPalOrder.mockResolvedValue(paypalOrder())
  paypal.capturePayPalPayment.mockResolvedValue(captured())
  paypal.refundPayPalPayment.mockResolvedValue({ refundId: 'REF-1', status: 'COMPLETED', amount: '5.00', currency: 'GBP' })
})

// The guard's key lookup reads api_keys by key_hash: the fake ignores the hash and returns the row.
const asKey = (permissions: string[]) => {
  db.tables.api_keys = [{ ...KEY, permissions }]
}

describe('the guard', () => {
  it('refuses a request with no valid key (401) on every route', async () => {
    db.tables.api_keys = []
    expect((await createRoute(post('', { onlinePaymentId: HOLD, amountPence: 1250, label: 'Order 7' }))).status).toBe(401)
    expect((await statusRoute(get(`/${HOLD}`), params(HOLD))).status).toBe(401)
    expect((await captureRoute(post(`/${HOLD}/capture`), params(HOLD))).status).toBe(401)
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'r1' }), params(HOLD))).status).toBe(401)
  })

  it('refuses a key holding only the wildcard (403): the scope is named, never granted by *', async () => {
    asKey(['*'])
    const res = await createRoute(post('', { onlinePaymentId: HOLD, amountPence: 1250, label: 'Order 7' }))
    expect(res.status).toBe(403)
    expect(paypal.createTillBillCardOrder).not.toHaveBeenCalled()
    expect((await captureRoute(post(`/${HOLD}/capture`), params(HOLD))).status).toBe(403)
    expect(paypal.capturePayPalPayment).not.toHaveBeenCalled()
  })

  it('refuses another till scope (403)', async () => {
    asKey(['write:till_cashup'])
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'r1' }), params(HOLD))).status).toBe(403)
    expect(paypal.refundPayPalPayment).not.toHaveBeenCalled()
  })
})

describe('POST /api/till/bill-payments (create)', () => {
  const body = { onlinePaymentId: HOLD, amountPence: 1250, label: 'Order 7' }

  it('creates the order with custom_id till_bill:{id}, answers paypalOrderId and clientId, and is never cached', async () => {
    const { status, body: out, cache } = await answer(await createRoute(post('', body)))
    expect(status).toBe(200)
    expect(out).toEqual({ success: true, data: { paypalOrderId: 'ORDER-1', clientId: 'client-id-1' } })
    expect(cache).toBe('no-store')
    expect(paypal.createTillBillCardOrder).toHaveBeenCalledWith({
      customId: `till_bill:${HOLD}`,
      description: 'Order 7',
      amountPence: 1250,
      requestId: `till-bill-${HOLD}`,
    })
    expect(db.tables.till_bill_payments).toHaveLength(1)
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'created', amount_pence: 1250, paypal_order_id: 'ORDER-1', currency: 'GBP' })
  })

  it('is idempotent on onlinePaymentId: the same hold answers the same order and makes no second one', async () => {
    await createRoute(post('', body))
    const again = await answer(await createRoute(post('', body)))
    expect(again.status).toBe(200)
    expect(again.body.data.paypalOrderId).toBe('ORDER-1')
    expect(paypal.createTillBillCardOrder).toHaveBeenCalledTimes(1)
    expect(db.tables.till_bill_payments).toHaveLength(1)
  })

  it('refuses the same hold with a different amount (409 AMOUNT_MISMATCH)', async () => {
    await createRoute(post('', body))
    const out = await answer(await createRoute(post('', { ...body, amountPence: 9999 })))
    expect(out.status).toBe(409)
    expect(out.body.error.code).toBe('AMOUNT_MISMATCH')
  })

  it('refuses a hold that has already finished (409 PAYMENT_NOT_OPEN)', async () => {
    seedPayment({ state: 'completed', capture_id: 'CAP-1' })
    const out = await answer(await createRoute(post('', body)))
    expect(out.status).toBe(409)
    expect(out.body.error).toMatchObject({ code: 'PAYMENT_NOT_OPEN', details: { state: 'completed' } })
    expect(paypal.createTillBillCardOrder).not.toHaveBeenCalled()
  })

  it('retries a row whose order was never saved, with the same PayPal request id', async () => {
    seedPayment({ paypal_order_id: null })
    const out = await answer(await createRoute(post('', body)))
    expect(out.body.data.paypalOrderId).toBe('ORDER-1')
    expect(paypal.createTillBillCardOrder).toHaveBeenCalledWith(expect.objectContaining({ requestId: `till-bill-${HOLD}` }))
    expect(db.tables.till_bill_payments[0].paypal_order_id).toBe('ORDER-1')
  })

  it('refuses a bad body naming only the fields (400 VALIDATION_ERROR)', async () => {
    for (const bad of [
      { ...body, onlinePaymentId: 'not-an-id' },
      { ...body, amountPence: 12.5 },
      { ...body, amountPence: 0 },
      { ...body, label: '   ' },
      { onlinePaymentId: HOLD },
    ]) {
      const out = await answer(await createRoute(post('', bad)))
      expect(out.status).toBe(400)
      expect(out.body.error.code).toBe('VALIDATION_ERROR')
    }
    expect((await createRoute(post('', 'not json'))).status).toBe(400)
    expect(paypal.createTillBillCardOrder).not.toHaveBeenCalled()
  })

  it('fails closed when PayPal cannot be reached (502), and when it is not configured (503)', async () => {
    paypal.createTillBillCardOrder.mockRejectedValueOnce(new Error('timeout'))
    expect((await answer(await createRoute(post('', body)))).body.error.code).toBe('PAYPAL_UNAVAILABLE')
    paypal.getPayPalPublicClientId.mockImplementationOnce(() => {
      throw new Error('PayPal credentials not configured')
    })
    const out = await answer(await createRoute(post('', body)))
    expect(out.status).toBe(503)
    expect(out.body.error.code).toBe('PAYPAL_NOT_CONFIGURED')
  })

  it('fails visibly when the database fails (500), without calling PayPal', async () => {
    db.failOn = { table: 'till_bill_payments', action: 'insert' }
    const out = await answer(await createRoute(post('', body)))
    expect(out.status).toBe(500)
    expect(out.body.success).toBe(false)
    expect(paypal.createTillBillCardOrder).not.toHaveBeenCalled()
  })
})

describe('POST .../capture', () => {
  it('checks the order, captures once and answers completed with the capture id and amount', async () => {
    seedPayment()
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data).toMatchObject({ state: 'completed', captureId: 'CAP-1', amountPence: 1250 })
    expect(paypal.capturePayPalPayment).toHaveBeenCalledWith('ORDER-1')
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'completed', capture_id: 'CAP-1' })
  })

  it('is idempotent: a second call answers what the first did and captures nothing more', async () => {
    seedPayment()
    await captureRoute(post(`/${HOLD}/capture`), params(HOLD))
    const again = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(again.body.data).toMatchObject({ state: 'completed', captureId: 'CAP-1', amountPence: 1250 })
    expect(paypal.capturePayPalPayment).toHaveBeenCalledTimes(1)
  })

  it('recovers when PayPal says the order was already captured, and answers from the order', async () => {
    seedPayment()
    paypal.capturePayPalPayment.mockRejectedValueOnce(
      new PayPalApiError('capture PayPal payment', new Response(null, { status: 422 }), { details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }),
    )
    paypal.getPayPalOrder
      .mockResolvedValueOnce(paypalOrder())
      .mockResolvedValueOnce(
        paypalOrder({ status: 'COMPLETED', capture: { id: 'CAP-9', status: 'COMPLETED', amount: { value: '12.50', currency_code: 'GBP' } } }),
      )
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.body.data).toMatchObject({ state: 'completed', captureId: 'CAP-9' })
  })

  it.each([
    ['a different amount', () => paypalOrder({ value: '99.00' })],
    ['another hold\'s custom_id', () => paypalOrder({ customId: `till_bill:${OTHER_HOLD}` })],
    ['no custom_id', () => paypalOrder({ customId: '' })],
    [
      'another currency',
      () => {
        const order = paypalOrder()
        order.purchase_units[0].amount.currency_code = 'USD'
        return order
      },
    ],
  ])('never captures an order with %s (409 ORDER_MISMATCH)', async (_label, makeOrder) => {
    seedPayment()
    paypal.getPayPalOrder.mockResolvedValueOnce(makeOrder())
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(409)
    expect(out.body.error.code).toBe('ORDER_MISMATCH')
    expect(paypal.capturePayPalPayment).not.toHaveBeenCalled()
    expect(db.tables.till_bill_payments[0].state).toBe('created')
  })

  it('does not capture an order the card has not confirmed yet (409 ORDER_NOT_APPROVED), and does not decline it', async () => {
    seedPayment()
    paypal.getPayPalOrder.mockResolvedValueOnce(paypalOrder({ status: 'PAYER_ACTION_REQUIRED' }))
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(409)
    expect(out.body.error.code).toBe('ORDER_NOT_APPROVED')
    expect(paypal.capturePayPalPayment).not.toHaveBeenCalled()
    expect(db.tables.till_bill_payments[0].state).toBe('created')
  })

  it('answers declined only when PayPal positively refuses the card, and keeps it declined', async () => {
    seedPayment()
    paypal.capturePayPalPayment.mockRejectedValueOnce(
      new PayPalApiError('capture PayPal payment', new Response(null, { status: 422 }), { details: [{ issue: 'INSTRUMENT_DECLINED' }] }),
    )
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data).toMatchObject({ state: 'declined', amountPence: 1250 })
    const again = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(again.body.data.state).toBe('declined')
    expect(paypal.capturePayPalPayment).toHaveBeenCalledTimes(1)
  })

  it('answers declined when the capture itself comes back DECLINED', async () => {
    seedPayment()
    paypal.capturePayPalPayment.mockResolvedValueOnce(captured({ captureStatus: 'DECLINED', transactionId: 'CAP-X' }))
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.body.data.state).toBe('declined')
  })

  it('never answers declined for an outage: PayPal down or a 5xx is a 502 and the row stays created', async () => {
    seedPayment()
    paypal.capturePayPalPayment.mockRejectedValueOnce(new Error('socket hang up'))
    const first = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(first.status).toBe(502)
    expect(first.body.error.code).toBe('PAYPAL_UNAVAILABLE')
    paypal.capturePayPalPayment.mockRejectedValueOnce(
      new PayPalApiError('capture PayPal payment', new Response(null, { status: 500 }), { name: 'INTERNAL_SERVER_ERROR' }),
    )
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).status).toBe(502)
    paypal.getPayPalOrder.mockRejectedValueOnce(new Error('timeout'))
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).status).toBe(502)
    expect(db.tables.till_bill_payments[0].state).toBe('created')
  })

  it('answers pending, not completed, when PayPal holds the capture (the webhook finishes it)', async () => {
    seedPayment()
    paypal.capturePayPalPayment.mockResolvedValueOnce(captured({ captureStatus: 'PENDING' }))
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data.state).toBe('pending')
    expect(db.tables.till_bill_payments[0].state).toBe('created')
    expect(db.tables.till_bill_payments[0].capture_id).toBe('CAP-1')
  })

  it('refuses a capture that took a different amount: never completed, capture kept for a refund (409 CAPTURE_MISMATCH)', async () => {
    seedPayment()
    paypal.capturePayPalPayment.mockResolvedValueOnce(captured({ amount: '13.00' }))
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(409)
    expect(out.body.error).toMatchObject({ code: 'CAPTURE_MISMATCH', details: { captureId: 'CAP-1', amountPence: 1250, capturedPence: 1300 } })
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'created', capture_id: 'CAP-1', problem: 'capture_mismatch' })
    // and a second call does not capture again
    const again = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(again.status).toBe(409)
    expect(paypal.capturePayPalPayment).toHaveBeenCalledTimes(1)
  })

  it('answers 404 for a hold that was never made, 409 when no order exists, 400 for a path that is not an id', async () => {
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).body.error.code).toBe('PAYMENT_NOT_FOUND')
    seedPayment({ paypal_order_id: null })
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).body.error.code).toBe('ORDER_NOT_CREATED')
    expect((await captureRoute(post('/nope/capture'), params('nope'))).status).toBe(400)
  })

  it('fails visibly when the database fails after PayPal took the money (500), never silently', async () => {
    seedPayment()
    db.failOn = { table: 'till_bill_payments', action: 'update' }
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(500)
    expect(out.body.success).toBe(false)
    // the till asks again: the order is COMPLETED at PayPal, so the status route settles it
    db.failOn = null
    paypal.getPayPalOrder.mockResolvedValue(
      paypalOrder({ status: 'COMPLETED', capture: { id: 'CAP-1', status: 'COMPLETED', amount: { value: '12.50', currency_code: 'GBP' } } }),
    )
    const settled = await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))
    expect(settled.body.data).toMatchObject({ state: 'completed', captureId: 'CAP-1' })
  })
})

describe('GET .../{id} (status)', () => {
  it('answers what is held, and asks PayPal while the capture is unsettled', async () => {
    seedPayment()
    paypal.getPayPalOrder.mockResolvedValueOnce(paypalOrder({ status: 'APPROVED' }))
    const open = await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))
    expect(open.status).toBe(200)
    expect(open.body.data).toMatchObject({ state: 'created', amountPence: 1250, paypalOrderStatus: 'APPROVED' })
    expect(open.cache).toBe('no-store')
  })

  it('does not call PayPal for a finished payment', async () => {
    seedPayment({ state: 'completed', capture_id: 'CAP-1' })
    const out = await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))
    expect(out.body.data).toMatchObject({ state: 'completed', captureId: 'CAP-1', refundedPence: 0 })
    expect(paypal.getPayPalOrder).not.toHaveBeenCalled()
  })

  it('answers 404 for an unknown hold and 502 when PayPal cannot be asked', async () => {
    expect((await statusRoute(get(`/${HOLD}`), params(HOLD))).status).toBe(404)
    seedPayment()
    paypal.getPayPalOrder.mockRejectedValueOnce(new Error('timeout'))
    expect((await statusRoute(get(`/${HOLD}`), params(HOLD))).status).toBe(502)
  })
})

describe('POST .../refund', () => {
  beforeEach(() => {
    seedPayment({ state: 'completed', capture_id: 'CAP-1' })
  })

  it('refunds through PayPal with the requestId as its request id and records the part refund', async () => {
    const out = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'req-1' }), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data).toEqual({ state: 'completed', refundId: 'REF-1', amountPence: 500, refundedPence: 500, paymentState: 'completed' })
    expect(paypal.refundPayPalPayment).toHaveBeenCalledWith('CAP-1', 5, 'req-1', 'GBP')
    expect(db.tables.till_bill_payments[0]).toMatchObject({ refunded_pence: 500, state: 'completed' })
  })

  it('is idempotent on requestId: a repeat answers the first refund and calls PayPal no more', async () => {
    await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'req-1' }), params(HOLD))
    const again = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'req-1' }), params(HOLD)))
    expect(again.body.data).toMatchObject({ refundId: 'REF-1', refundedPence: 500 })
    expect(paypal.refundPayPalPayment).toHaveBeenCalledTimes(1)
    expect(db.tables.till_bill_payment_refunds).toHaveLength(1)
  })

  it('refuses a requestId reused for another amount (409 REQUEST_ID_REUSED)', async () => {
    await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'req-1' }), params(HOLD))
    const out = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 600, requestId: 'req-1' }), params(HOLD)))
    expect(out.status).toBe(409)
    expect(out.body.error.code).toBe('REQUEST_ID_REUSED')
  })

  it('marks the payment refunded when it is all given back, and refuses more than is left', async () => {
    paypal.refundPayPalPayment.mockResolvedValueOnce({ refundId: 'REF-A', status: 'COMPLETED', amount: '7.50', currency: 'GBP' })
    await refundRoute(post(`/${HOLD}/refund`, { amountPence: 750, requestId: 'a' }), params(HOLD))
    paypal.refundPayPalPayment.mockResolvedValueOnce({ refundId: 'REF-B', status: 'COMPLETED', amount: '5.00', currency: 'GBP' })
    const full = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'b' }), params(HOLD)))
    expect(full.body.data).toMatchObject({ refundedPence: 1250, paymentState: 'refunded' })
    const over = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 1, requestId: 'c' }), params(HOLD)))
    expect(over.status).toBe(409)
    expect(over.body.error.code).toBe('REFUND_EXCEEDS_PAYMENT')
  })

  it('refuses a payment nothing was captured on (409 NOT_CAPTURED) and an unknown hold (404)', async () => {
    seedPayment({ capture_id: null })
    expect((await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'x' }), params(HOLD)))).body.error.code).toBe('NOT_CAPTURED')
    db.tables.till_bill_payments = []
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'x' }), params(HOLD))).status).toBe(404)
  })

  it('can refund a mismatched capture (capture id held, row not completed)', async () => {
    seedPayment({ state: 'created', capture_id: 'CAP-1', problem: 'capture_mismatch' })
    const out = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 1250, requestId: 'm' }), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data.paymentState).toBe('refunded')
  })

  it('fails closed when PayPal cannot refund (502), leaves the request retryable with the same id', async () => {
    paypal.refundPayPalPayment.mockRejectedValueOnce(new Error('timeout'))
    const first = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'r' }), params(HOLD)))
    expect(first.status).toBe(502)
    expect(first.body.error.code).toBe('PAYPAL_REFUND_FAILED')
    const retry = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'r' }), params(HOLD)))
    expect(retry.status).toBe(200)
    expect(paypal.refundPayPalPayment).toHaveBeenCalledTimes(2)
    expect(paypal.refundPayPalPayment.mock.calls.every((call) => call[2] === 'r')).toBe(true)
    expect(db.tables.till_bill_payment_refunds).toHaveLength(1)
  })

  it('fails visibly when the database fails (500) and refuses a bad body (400)', async () => {
    db.failOn = { table: 'till_bill_payment_refunds', action: 'insert' }
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'r' }), params(HOLD))).status).toBe(500)
    expect(paypal.refundPayPalPayment).not.toHaveBeenCalled()
    db.failOn = null
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 0, requestId: 'r' }), params(HOLD))).status).toBe(400)
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 5 }), params(HOLD))).status).toBe(400)
  })
})
