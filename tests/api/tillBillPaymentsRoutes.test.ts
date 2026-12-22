import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * /api/till/bill-payments (OJ-EPOS slices L24 and A18). The real key guard runs with the key table,
 * the two bill payment tables and a fake Stripe behind them, so nothing reaches Stripe and every id,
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
        till_bill_payments: ['till_online_payment_id', 'stripe_payment_intent_id', 'stripe_charge_id'],
        till_bill_payment_refunds: ['request_id', 'stripe_refund_id'],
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

const stripe = vi.hoisted(() => ({
  createStripeTillBillPaymentIntent: vi.fn(),
  retrieveStripePaymentIntent: vi.fn(),
  captureStripePaymentIntent: vi.fn(),
  cancelStripePaymentIntent: vi.fn(),
  createStripeRefund: vi.fn(),
  retrieveStripeRefund: vi.fn(),
  isStripeConfigured: vi.fn(),
  getStripePublishableKey: vi.fn(),
}))

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => undefined }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (table: string) => chain(table) }) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('@/lib/payments/stripe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/stripe')>()),
  ...stripe,
}))

import { StripeApiError } from '@/lib/payments/stripe'
import { POST as createRoute } from '@/app/api/till/bill-payments/route'
import { GET as statusRoute } from '@/app/api/till/bill-payments/[online_payment_id]/route'
import { POST as captureRoute } from '@/app/api/till/bill-payments/[online_payment_id]/capture/route'
import { POST as cancelRoute } from '@/app/api/till/bill-payments/[online_payment_id]/cancel/route'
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

const stripeError = (status: number, code: string | null = null) => new StripeApiError('test call', status, code, 'made-up failure')

/** A PaymentIntent as Stripe sends it (lower case currency), authorised and waiting for capture by default. */
function intent(over: Row = {}): Row {
  return {
    id: 'pi_1',
    status: 'requires_capture',
    amount: 1250,
    amount_received: 0,
    amount_capturable: 1250,
    currency: 'gbp',
    client_secret: 'pi_1_secret_made_up',
    metadata: { till_online_payment_id: HOLD },
    latest_charge: null,
    ...over,
  }
}

const charge = (over: Row = {}) => ({ id: 'ch_1', amount: 1250, currency: 'gbp', fee: 43, feeCurrency: 'gbp', ...over })

/** A captured intent: succeeded, the money received, the charge and its fee attached. */
const succeeded = (over: Row = {}) =>
  intent({ status: 'succeeded', amount_received: 1250, amount_capturable: 0, latest_charge: charge(), ...over })

function seedPayment(over: Row = {}): Row {
  const row = {
    id: 'pay-1',
    till_online_payment_id: HOLD,
    stripe_payment_intent_id: 'pi_1',
    stripe_charge_id: null,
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
  stripe.isStripeConfigured.mockReturnValue(true)
  stripe.getStripePublishableKey.mockReturnValue('pk_test_made_up')
  stripe.createStripeTillBillPaymentIntent.mockResolvedValue(intent({ status: 'requires_payment_method', amount_capturable: 0 }))
  stripe.retrieveStripePaymentIntent.mockResolvedValue(intent())
  stripe.captureStripePaymentIntent.mockResolvedValue(succeeded())
  stripe.cancelStripePaymentIntent.mockResolvedValue(intent({ status: 'canceled', amount_capturable: 0 }))
  stripe.createStripeRefund.mockResolvedValue({ id: 're_1', status: 'succeeded', amount: 500, currency: 'gbp', payment_intent: 'pi_1' })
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
    expect((await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD))).status).toBe(401)
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'r1' }), params(HOLD))).status).toBe(401)
  })

  it('refuses a key holding only the wildcard (403): the scope is named, never granted by *', async () => {
    asKey(['*'])
    const res = await createRoute(post('', { onlinePaymentId: HOLD, amountPence: 1250, label: 'Order 7' }))
    expect(res.status).toBe(403)
    expect(stripe.createStripeTillBillPaymentIntent).not.toHaveBeenCalled()
    expect((await captureRoute(post(`/${HOLD}/capture`), params(HOLD))).status).toBe(403)
    expect((await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD))).status).toBe(403)
    expect(stripe.captureStripePaymentIntent).not.toHaveBeenCalled()
    expect(stripe.cancelStripePaymentIntent).not.toHaveBeenCalled()
  })

  it('refuses another till scope (403)', async () => {
    asKey(['write:till_cashup'])
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'r1' }), params(HOLD))).status).toBe(403)
    expect(stripe.createStripeRefund).not.toHaveBeenCalled()
  })
})

describe('POST /api/till/bill-payments (create)', () => {
  const body = { onlinePaymentId: HOLD, amountPence: 1250, label: 'Order 7' }

  it('creates the intent for the hold, answers paymentIntentId, clientSecret and publishableKey, and is never cached', async () => {
    const { status, body: out, cache } = await answer(await createRoute(post('', body)))
    expect(status).toBe(200)
    expect(out).toEqual({
      success: true,
      data: { paymentIntentId: 'pi_1', clientSecret: 'pi_1_secret_made_up', publishableKey: 'pk_test_made_up' },
    })
    expect(cache).toBe('no-store')
    // The stored amount and label go to Stripe: the hold id, pence and "Order 7", nothing else.
    expect(stripe.createStripeTillBillPaymentIntent).toHaveBeenCalledWith({
      onlinePaymentId: HOLD,
      amountMinor: 1250,
      description: 'Order 7',
    })
    expect(db.tables.till_bill_payments).toHaveLength(1)
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'created', amount_pence: 1250, stripe_payment_intent_id: 'pi_1', currency: 'GBP' })
    // The client secret is never stored.
    expect(JSON.stringify(db.tables.till_bill_payments)).not.toContain('secret')
  })

  it('is idempotent on onlinePaymentId: the same hold answers the same intent and makes no second one', async () => {
    await createRoute(post('', body))
    const again = await answer(await createRoute(post('', body)))
    expect(again.status).toBe(200)
    expect(again.body.data).toMatchObject({ paymentIntentId: 'pi_1', clientSecret: 'pi_1_secret_made_up' })
    expect(stripe.createStripeTillBillPaymentIntent).toHaveBeenCalledTimes(1)
    expect(stripe.retrieveStripePaymentIntent).toHaveBeenCalledWith('pi_1')
    expect(db.tables.till_bill_payments).toHaveLength(1)
  })

  it('refuses the same hold with a different amount (409 AMOUNT_MISMATCH)', async () => {
    await createRoute(post('', body))
    const out = await answer(await createRoute(post('', { ...body, amountPence: 9999 })))
    expect(out.status).toBe(409)
    expect(out.body.error.code).toBe('AMOUNT_MISMATCH')
  })

  it('refuses a hold that has already finished (409 PAYMENT_NOT_OPEN), and one whose intent is already cancelled', async () => {
    seedPayment({ state: 'completed', stripe_charge_id: 'ch_1' })
    const out = await answer(await createRoute(post('', body)))
    expect(out.status).toBe(409)
    expect(out.body.error).toMatchObject({ code: 'PAYMENT_NOT_OPEN', details: { state: 'completed' } })
    expect(stripe.createStripeTillBillPaymentIntent).not.toHaveBeenCalled()
    seedPayment()
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(intent({ status: 'canceled' }))
    expect((await answer(await createRoute(post('', body)))).body.error.code).toBe('PAYMENT_NOT_OPEN')
  })

  it('retries a row whose intent id was never saved, with the same Idempotency-Key (made inside the helper from the hold id)', async () => {
    seedPayment({ stripe_payment_intent_id: null })
    const out = await answer(await createRoute(post('', body)))
    expect(out.body.data.paymentIntentId).toBe('pi_1')
    expect(stripe.createStripeTillBillPaymentIntent).toHaveBeenCalledWith(expect.objectContaining({ onlinePaymentId: HOLD, amountMinor: 1250 }))
    expect(db.tables.till_bill_payments[0].stripe_payment_intent_id).toBe('pi_1')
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
    expect(stripe.createStripeTillBillPaymentIntent).not.toHaveBeenCalled()
  })

  it('fails closed when Stripe is down (502), refuses a Stripe 4xx (502), and when it is not configured (503)', async () => {
    stripe.createStripeTillBillPaymentIntent.mockRejectedValueOnce(stripeError(0))
    expect((await answer(await createRoute(post('', body)))).body.error.code).toBe('STRIPE_UNAVAILABLE')
    stripe.createStripeTillBillPaymentIntent.mockRejectedValueOnce(stripeError(500))
    expect((await answer(await createRoute(post('', body)))).body.error.code).toBe('STRIPE_UNAVAILABLE')
    stripe.createStripeTillBillPaymentIntent.mockRejectedValueOnce(stripeError(400, 'parameter_invalid_integer'))
    const refused = await answer(await createRoute(post('', body)))
    expect(refused.status).toBe(502)
    expect(refused.body.error.code).toBe('STRIPE_REQUEST_REFUSED')

    stripe.getStripePublishableKey.mockImplementationOnce(() => {
      throw new Error('STRIPE_PUBLISHABLE_KEY is not configured')
    })
    const out = await answer(await createRoute(post('', body)))
    expect(out.status).toBe(503)
    expect(out.body.error.code).toBe('STRIPE_NOT_CONFIGURED')
    stripe.isStripeConfigured.mockReturnValueOnce(false)
    expect((await answer(await createRoute(post('', body)))).status).toBe(503)
  })

  it('fails visibly when the database fails (500), without calling Stripe', async () => {
    db.failOn = { table: 'till_bill_payments', action: 'insert' }
    const out = await answer(await createRoute(post('', body)))
    expect(out.status).toBe(500)
    expect(out.body.success).toBe(false)
    expect(stripe.createStripeTillBillPaymentIntent).not.toHaveBeenCalled()
  })
})

describe('POST .../capture', () => {
  it('checks the intent, captures once and answers completed with the charge id and amount, recording the fee', async () => {
    seedPayment()
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data).toMatchObject({ state: 'completed', captureId: 'ch_1', amountPence: 1250 })
    expect(stripe.captureStripePaymentIntent).toHaveBeenCalledWith('pi_1', `till-bill-capture-${HOLD}`)
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'completed', stripe_charge_id: 'ch_1', fee_pence: 43 })
  })

  it('completes without a fee when Stripe has none yet, or reports one in another currency', async () => {
    seedPayment()
    stripe.captureStripePaymentIntent.mockResolvedValueOnce(succeeded({ latest_charge: charge({ fee: null, feeCurrency: null }) }))
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).body.data.state).toBe('completed')
    expect(db.tables.till_bill_payments[0].fee_pence).toBeNull()
    seedPayment()
    stripe.captureStripePaymentIntent.mockResolvedValueOnce(succeeded({ latest_charge: charge({ fee: 40, feeCurrency: 'usd' }) }))
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).body.data.state).toBe('completed')
    expect(db.tables.till_bill_payments[0].fee_pence).toBeNull()
  })

  it('is idempotent: a second call answers what the first did and captures nothing more', async () => {
    seedPayment()
    await captureRoute(post(`/${HOLD}/capture`), params(HOLD))
    const again = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(again.body.data).toMatchObject({ state: 'completed', captureId: 'ch_1', amountPence: 1250 })
    expect(stripe.captureStripePaymentIntent).toHaveBeenCalledTimes(1)
  })

  it('settles from Stripe when the intent is already captured (a lost answer), without capturing again', async () => {
    seedPayment()
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(succeeded())
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.body.data).toMatchObject({ state: 'completed', captureId: 'ch_1' })
    expect(stripe.captureStripePaymentIntent).not.toHaveBeenCalled()
  })

  it('recovers when Stripe refuses the capture because the intent just moved: reads it again and answers from that', async () => {
    seedPayment()
    stripe.captureStripePaymentIntent.mockRejectedValueOnce(stripeError(400, 'payment_intent_unexpected_state'))
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(intent()).mockResolvedValueOnce(succeeded())
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.body.data).toMatchObject({ state: 'completed', captureId: 'ch_1' })
  })

  it('answers a Stripe 4xx that changes nothing as an error (502), never declined', async () => {
    seedPayment()
    stripe.captureStripePaymentIntent.mockRejectedValueOnce(stripeError(400, 'amount_too_large'))
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(502)
    expect(out.body.error.code).toBe('STRIPE_REQUEST_REFUSED')
    expect(db.tables.till_bill_payments[0].state).toBe('created')
  })

  it.each([
    ['a different amount', () => intent({ amount: 9900, amount_capturable: 9900 })],
    ["another hold's metadata", () => intent({ metadata: { till_online_payment_id: OTHER_HOLD } })],
    ['no metadata', () => intent({ metadata: {} })],
    ['another currency', () => intent({ currency: 'usd' })],
    ['less capturable than the hold', () => intent({ amount_capturable: 1000 })],
  ])('never captures an intent with %s (409 INTENT_MISMATCH)', async (_label, makeIntent) => {
    seedPayment()
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(makeIntent())
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(409)
    expect(out.body.error.code).toBe('INTENT_MISMATCH')
    expect(stripe.captureStripePaymentIntent).not.toHaveBeenCalled()
    expect(db.tables.till_bill_payments[0].state).toBe('created')
  })

  it.each(['requires_payment_method', 'canceled'])('answers declined for an intent that is %s, and keeps it declined', async (status) => {
    seedPayment()
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(intent({ status, amount_capturable: 0 }))
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data).toMatchObject({ state: 'declined', amountPence: 1250 })
    expect(stripe.captureStripePaymentIntent).not.toHaveBeenCalled()
    const again = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(again.body.data.state).toBe('declined')
    expect(db.tables.till_bill_payments[0].state).toBe('declined')
  })

  it.each(['processing', 'requires_action', 'requires_confirmation'])('answers pending, not declined or completed, for an intent that is %s', async (status) => {
    seedPayment()
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(intent({ status, amount_capturable: 0 }))
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data).toMatchObject({ state: 'pending', stripeStatus: status })
    expect(db.tables.till_bill_payments[0].state).toBe('created')
    expect(stripe.captureStripePaymentIntent).not.toHaveBeenCalled()
  })

  it('never answers declined for an outage: Stripe down, a 5xx or a 429 is a 502 and the row stays created', async () => {
    seedPayment()
    stripe.captureStripePaymentIntent.mockRejectedValueOnce(stripeError(0))
    const first = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(first.status).toBe(502)
    expect(first.body.error.code).toBe('STRIPE_UNAVAILABLE')
    stripe.captureStripePaymentIntent.mockRejectedValueOnce(stripeError(500))
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).status).toBe(502)
    stripe.captureStripePaymentIntent.mockRejectedValueOnce(stripeError(429, 'rate_limit'))
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).body.error.code).toBe('STRIPE_UNAVAILABLE')
    stripe.retrieveStripePaymentIntent.mockRejectedValueOnce(stripeError(503))
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).status).toBe(502)
    stripe.retrieveStripePaymentIntent.mockRejectedValueOnce(new Error('socket hang up'))
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).status).toBe(502)
    expect(db.tables.till_bill_payments[0].state).toBe('created')
  })

  it('refuses a capture that took a different amount: never completed, charge kept for a refund (409 CAPTURE_MISMATCH)', async () => {
    seedPayment()
    stripe.captureStripePaymentIntent.mockResolvedValueOnce(succeeded({ amount_received: 1300, latest_charge: charge({ amount: 1300 }) }))
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(409)
    expect(out.body.error).toMatchObject({ code: 'CAPTURE_MISMATCH', details: { captureId: 'ch_1', amountPence: 1250, capturedPence: 1300 } })
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'created', stripe_charge_id: 'ch_1', problem: 'capture_mismatch' })
    // and a second call does not capture again
    const again = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(again.status).toBe(409)
    expect(stripe.captureStripePaymentIntent).toHaveBeenCalledTimes(1)
  })

  it('answers declined for a payment this app cancelled, 404 for a hold never made, 409 when no intent exists, 400 for a path that is not an id', async () => {
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).body.error.code).toBe('PAYMENT_NOT_FOUND')
    seedPayment({ stripe_payment_intent_id: null })
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).body.error.code).toBe('INTENT_NOT_CREATED')
    seedPayment({ state: 'cancelled' })
    expect((await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))).body.data.state).toBe('declined')
    expect(stripe.captureStripePaymentIntent).not.toHaveBeenCalled()
    expect((await captureRoute(post('/nope/capture'), params('nope'))).status).toBe(400)
  })

  it('fails visibly when the database fails after Stripe took the money (500), and the status route settles it afterwards', async () => {
    seedPayment()
    db.failOn = { table: 'till_bill_payments', action: 'update' }
    const out = await answer(await captureRoute(post(`/${HOLD}/capture`), params(HOLD)))
    expect(out.status).toBe(500)
    expect(out.body.success).toBe(false)
    // the till asks again: the intent is succeeded at Stripe, so the status route settles it
    db.failOn = null
    stripe.retrieveStripePaymentIntent.mockResolvedValue(succeeded())
    const settled = await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))
    expect(settled.body.data).toMatchObject({ state: 'completed', captureId: 'ch_1' })
  })
})

describe('POST .../cancel', () => {
  it('cancels an uncaptured intent at Stripe and answers cancelled', async () => {
    seedPayment()
    const out = await answer(await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data).toMatchObject({ state: 'cancelled', amountPence: 1250 })
    expect(stripe.cancelStripePaymentIntent).toHaveBeenCalledWith('pi_1', `till-bill-cancel-${HOLD}`)
    expect(db.tables.till_bill_payments[0].state).toBe('cancelled')
  })

  it('is idempotent: a second call answers cancelled and does not call Stripe again', async () => {
    seedPayment()
    await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD))
    const again = await answer(await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD)))
    expect(again.body.data.state).toBe('cancelled')
    expect(stripe.cancelStripePaymentIntent).toHaveBeenCalledTimes(1)
  })

  it('refuses once captured (409 ALREADY_CAPTURED), without calling Stripe', async () => {
    seedPayment({ state: 'completed', stripe_charge_id: 'ch_1' })
    const out = await answer(await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD)))
    expect(out.status).toBe(409)
    expect(out.body.error.code).toBe('ALREADY_CAPTURED')
    expect(stripe.cancelStripePaymentIntent).not.toHaveBeenCalled()
    expect(db.tables.till_bill_payments[0].state).toBe('completed')
  })

  it('still reaches Stripe for a declined row, because an authorisation may be live', async () => {
    seedPayment({ state: 'declined' })
    const out = await answer(await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD)))
    expect(out.body.data.state).toBe('cancelled')
    expect(stripe.cancelStripePaymentIntent).toHaveBeenCalledTimes(1)
  })

  it('treats an intent Stripe says is already cancelled as cancelled (a 4xx, then the intent decides)', async () => {
    seedPayment()
    stripe.cancelStripePaymentIntent.mockRejectedValueOnce(stripeError(400, 'payment_intent_unexpected_state'))
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(intent({ status: 'canceled', amount_capturable: 0 }))
    expect((await answer(await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD)))).body.data.state).toBe('cancelled')
  })

  it('records a lost capture and refuses the cancel when Stripe says the money was taken (409), never cancelling a taken payment', async () => {
    seedPayment()
    stripe.cancelStripePaymentIntent.mockRejectedValueOnce(stripeError(400, 'payment_intent_unexpected_state'))
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(succeeded())
    const out = await answer(await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD)))
    expect(out.status).toBe(409)
    expect(out.body.error).toMatchObject({ code: 'ALREADY_CAPTURED', details: { state: 'completed' } })
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'completed', stripe_charge_id: 'ch_1' })
  })

  it('cancels a row that never had an intent without calling Stripe', async () => {
    seedPayment({ stripe_payment_intent_id: null })
    expect((await answer(await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD)))).body.data.state).toBe('cancelled')
    expect(stripe.cancelStripePaymentIntent).not.toHaveBeenCalled()
  })

  it('fails closed on a Stripe outage (502, row unchanged) or an unexplained 4xx (502, row unchanged); 404 for a hold never made; 400 for a bad id', async () => {
    seedPayment()
    stripe.cancelStripePaymentIntent.mockRejectedValueOnce(stripeError(503))
    expect((await answer(await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD)))).body.error.code).toBe('STRIPE_UNAVAILABLE')
    stripe.cancelStripePaymentIntent.mockRejectedValueOnce(stripeError(400, 'something_else'))
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(intent())
    expect((await answer(await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD)))).body.error.code).toBe('STRIPE_REQUEST_REFUSED')
    expect(db.tables.till_bill_payments[0].state).toBe('created')
    db.tables.till_bill_payments = []
    expect((await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD))).status).toBe(404)
    expect((await cancelRoute(post('/nope/cancel'), params('nope'))).status).toBe(400)
  })

  it('fails visibly when the database fails (500)', async () => {
    seedPayment()
    db.failOn = { table: 'till_bill_payments', action: 'update' }
    expect((await cancelRoute(post(`/${HOLD}/cancel`), params(HOLD))).status).toBe(500)
  })
})

describe('GET .../{id} (status)', () => {
  it('answers created with the Stripe status read now, and records nothing for an intent still waiting for a card', async () => {
    seedPayment()
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(intent({ status: 'requires_payment_method', amount_capturable: 0 }))
    const open = await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))
    expect(open.status).toBe(200)
    expect(open.body.data).toMatchObject({ state: 'created', amountPence: 1250, stripeStatus: 'requires_payment_method' })
    expect(open.cache).toBe('no-store')
    expect(db.tables.till_bill_payments[0].state).toBe('created')
    expect(stripe.captureStripePaymentIntent).not.toHaveBeenCalled()
  })

  it('answers an authorised intent as created with stripeStatus requires_capture, and never captures it', async () => {
    seedPayment()
    const out = await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))
    expect(out.body.data).toMatchObject({ state: 'created', stripeStatus: 'requires_capture' })
    expect(stripe.captureStripePaymentIntent).not.toHaveBeenCalled()
  })

  it('settles a created row to completed when Stripe says the money was taken (the till never got the capture answer)', async () => {
    seedPayment()
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(succeeded())
    const out = await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))
    expect(out.body.data).toMatchObject({ state: 'completed', captureId: 'ch_1' })
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'completed', fee_pence: 43 })
  })

  it('fills in a missing fee on a completed payment, and does not fail if it cannot', async () => {
    seedPayment({ state: 'completed', stripe_charge_id: 'ch_1' })
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(succeeded())
    const out = await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))
    expect(out.body.data).toMatchObject({ state: 'completed', captureId: 'ch_1', refundedPence: 0, stripeStatus: 'succeeded' })
    expect(db.tables.till_bill_payments[0].fee_pence).toBe(43)
  })

  it('answers a finished payment from what is held when Stripe cannot be asked, but an open one is a 502', async () => {
    seedPayment({ state: 'completed', stripe_charge_id: 'ch_1' })
    stripe.retrieveStripePaymentIntent.mockRejectedValueOnce(stripeError(500))
    const done = await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))
    expect(done.status).toBe(200)
    expect(done.body.data).toMatchObject({ state: 'completed', stripeStatus: null })
    seedPayment()
    stripe.retrieveStripePaymentIntent.mockRejectedValueOnce(new Error('timeout'))
    expect((await statusRoute(get(`/${HOLD}`), params(HOLD))).status).toBe(502)
  })

  it('refuses an intent that is not this hold\'s (409), answers a row with no intent from what is held, 404 for an unknown hold', async () => {
    seedPayment()
    stripe.retrieveStripePaymentIntent.mockResolvedValueOnce(intent({ metadata: { till_online_payment_id: OTHER_HOLD } }))
    expect((await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))).body.error.code).toBe('INTENT_MISMATCH')
    seedPayment({ stripe_payment_intent_id: null })
    expect((await answer(await statusRoute(get(`/${HOLD}`), params(HOLD)))).body.data).toMatchObject({ state: 'created', stripeStatus: null })
    db.tables.till_bill_payments = []
    expect((await statusRoute(get(`/${HOLD}`), params(HOLD))).status).toBe(404)
  })
})

describe('POST .../refund', () => {
  beforeEach(() => {
    seedPayment({ state: 'completed', stripe_charge_id: 'ch_1' })
  })

  it('refunds through Stripe with the requestId as its Idempotency-Key and records the part refund', async () => {
    const out = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'req-1' }), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data).toEqual({ state: 'completed', refundId: 're_1', amountPence: 500, refundedPence: 500, paymentState: 'completed' })
    expect(stripe.createStripeRefund).toHaveBeenCalledWith({
      paymentIntentId: 'pi_1',
      amountMinor: 500,
      idempotencyKey: 'req-1',
      metadata: { till_online_payment_id: HOLD },
    })
    expect(db.tables.till_bill_payments[0]).toMatchObject({ refunded_pence: 500, state: 'completed' })
  })

  it('is idempotent on requestId: a repeat answers the first refund and calls Stripe no more', async () => {
    await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'req-1' }), params(HOLD))
    const again = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'req-1' }), params(HOLD)))
    expect(again.body.data).toMatchObject({ refundId: 're_1', refundedPence: 500 })
    expect(stripe.createStripeRefund).toHaveBeenCalledTimes(1)
    expect(db.tables.till_bill_payment_refunds).toHaveLength(1)
  })

  it('maps Stripe refund statuses: pending and requires_action stay pending, failed and canceled are recorded and do not count', async () => {
    stripe.createStripeRefund.mockResolvedValueOnce({ id: 're_p', status: 'pending', amount: 500, currency: 'gbp', payment_intent: 'pi_1' })
    expect((await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'p' }), params(HOLD)))).body.data).toMatchObject({ state: 'pending', refundedPence: 500 })
    stripe.createStripeRefund.mockResolvedValueOnce({ id: 're_a', status: 'requires_action', amount: 100, currency: 'gbp', payment_intent: 'pi_1' })
    expect((await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'a' }), params(HOLD)))).body.data.state).toBe('pending')
    stripe.createStripeRefund.mockResolvedValueOnce({ id: 're_f', status: 'failed', amount: 100, currency: 'gbp', payment_intent: 'pi_1' })
    expect((await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'f' }), params(HOLD)))).body.data).toMatchObject({ state: 'failed', refundedPence: 600 })
    stripe.createStripeRefund.mockResolvedValueOnce({ id: 're_c', status: 'canceled', amount: 100, currency: 'gbp', payment_intent: 'pi_1' })
    expect((await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'c' }), params(HOLD)))).body.data).toMatchObject({ state: 'cancelled', refundedPence: 600 })
  })

  describe('a repeat call for a refund still pending', () => {
    const stripeRefund = (status: string) => ({ id: 're_1', status, amount: 1250, currency: 'gbp', payment_intent: 'pi_1' })
    const ask = async () => answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 1250, requestId: 'req-1' }), params(HOLD)))

    beforeEach(async () => {
      stripe.createStripeRefund.mockResolvedValueOnce(stripeRefund('pending'))
      await ask()
    })

    it('answers completed once Stripe has succeeded, stores it, and asks Stripe no more', async () => {
      stripe.retrieveStripeRefund.mockResolvedValueOnce(stripeRefund('succeeded'))
      const expected = { state: 'completed', refundId: 're_1', amountPence: 1250, refundedPence: 1250, paymentState: 'refunded' }
      expect((await ask()).body.data).toEqual(expected)
      expect(stripe.retrieveStripeRefund).toHaveBeenCalledWith('re_1')
      expect(db.tables.till_bill_payment_refunds[0]).toMatchObject({ status: 'completed', stripe_refund_id: 're_1' })
      // Final now: answered from the store.
      expect((await ask()).body.data).toEqual(expected)
      expect(stripe.retrieveStripeRefund).toHaveBeenCalledTimes(1)
      expect(stripe.createStripeRefund).toHaveBeenCalledTimes(1)
    })

    it('answers pending while Stripe still says pending, and writes nothing', async () => {
      const refunds = structuredClone(db.tables.till_bill_payment_refunds)
      const payments = structuredClone(db.tables.till_bill_payments)
      stripe.retrieveStripeRefund.mockResolvedValueOnce(stripeRefund('pending'))
      expect((await ask()).body.data).toMatchObject({ state: 'pending', refundedPence: 1250 })
      expect(db.tables.till_bill_payment_refunds).toEqual(refunds)
      expect(db.tables.till_bill_payments).toEqual(payments)
    })

    it('answers failed, stores it, gives the amount back to the payment and never sends a second refund', async () => {
      stripe.retrieveStripeRefund.mockResolvedValueOnce(stripeRefund('failed'))
      const expected = { state: 'failed', refundId: 're_1', amountPence: 1250, refundedPence: 0, paymentState: 'completed' }
      expect((await ask()).body.data).toEqual(expected)
      expect(db.tables.till_bill_payment_refunds[0]).toMatchObject({ status: 'failed' })
      expect(db.tables.till_bill_payments[0]).toMatchObject({ refunded_pence: 0, state: 'completed' })
      expect((await ask()).body.data).toEqual(expected)
      expect(stripe.retrieveStripeRefund).toHaveBeenCalledTimes(1)
      expect(stripe.createStripeRefund).toHaveBeenCalledTimes(1)
    })

    it('answers 502 STRIPE_REFUND_FAILED when Stripe cannot be reached, and leaves the rows alone', async () => {
      const refunds = structuredClone(db.tables.till_bill_payment_refunds)
      const payments = structuredClone(db.tables.till_bill_payments)
      stripe.retrieveStripeRefund.mockRejectedValueOnce(stripeError(0))
      const out = await ask()
      expect(out.status).toBe(502)
      expect(out.body.error.code).toBe('STRIPE_REFUND_FAILED')
      expect(db.tables.till_bill_payment_refunds).toEqual(refunds)
      expect(db.tables.till_bill_payments).toEqual(payments)
      expect(stripe.createStripeRefund).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['succeeded', { state: 'completed', refundedPence: 1250, paymentState: 'refunded' }],
      ['failed', { state: 'failed', refundedPence: 0, paymentState: 'completed' }],
    ])('repairs the payment on the next call when its write failed after a refund %s', async (status, expected) => {
      stripe.retrieveStripeRefund.mockResolvedValueOnce(stripeRefund(status))
      db.failOn = { table: 'till_bill_payments', action: 'update' }
      expect((await ask()).status).toBe(500)
      db.failOn = null
      expect((await ask()).body.data).toMatchObject(expected)
      expect(db.tables.till_bill_payments[0]).toMatchObject({ refunded_pence: expected.refundedPence, state: expected.paymentState })
      expect(stripe.retrieveStripeRefund).toHaveBeenCalledTimes(1)
    })

    it.each(['till_bill_payment_refunds', 'till_bill_payments'])('fails visibly (500) when writing %s fails', async (table) => {
      stripe.retrieveStripeRefund.mockResolvedValueOnce(stripeRefund('succeeded'))
      db.failOn = { table, action: 'update' }
      const out = await ask()
      expect(out.status).toBe(500)
      expect(out.body.success).toBe(false)
    })
  })

  it('refuses a requestId reused for another amount (409 REQUEST_ID_REUSED)', async () => {
    await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'req-1' }), params(HOLD))
    const out = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 600, requestId: 'req-1' }), params(HOLD)))
    expect(out.status).toBe(409)
    expect(out.body.error.code).toBe('REQUEST_ID_REUSED')
  })

  it('marks the payment refunded when it is all given back, and refuses more than is left', async () => {
    stripe.createStripeRefund.mockResolvedValueOnce({ id: 're_A', status: 'succeeded', amount: 750, currency: 'gbp', payment_intent: 'pi_1' })
    await refundRoute(post(`/${HOLD}/refund`, { amountPence: 750, requestId: 'a' }), params(HOLD))
    stripe.createStripeRefund.mockResolvedValueOnce({ id: 're_B', status: 'succeeded', amount: 500, currency: 'gbp', payment_intent: 'pi_1' })
    const full = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'b' }), params(HOLD)))
    expect(full.body.data).toMatchObject({ refundedPence: 1250, paymentState: 'refunded' })
    const over = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 1, requestId: 'c' }), params(HOLD)))
    expect(over.status).toBe(409)
    expect(over.body.error.code).toBe('REFUND_EXCEEDS_PAYMENT')
  })

  it('refuses a payment nothing was captured on (409 NOT_CAPTURED) and an unknown hold (404)', async () => {
    seedPayment({ stripe_charge_id: null })
    expect((await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'x' }), params(HOLD)))).body.error.code).toBe('NOT_CAPTURED')
    db.tables.till_bill_payments = []
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 100, requestId: 'x' }), params(HOLD))).status).toBe(404)
  })

  it('can refund a mismatched capture (charge id held, row not completed)', async () => {
    seedPayment({ state: 'created', stripe_charge_id: 'ch_1', problem: 'capture_mismatch' })
    const out = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 1250, requestId: 'm' }), params(HOLD)))
    expect(out.status).toBe(200)
    expect(out.body.data.paymentState).toBe('refunded')
  })

  it('fails closed when Stripe cannot refund (502), leaves the request retryable with the same id', async () => {
    stripe.createStripeRefund.mockRejectedValueOnce(new Error('timeout'))
    const first = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'r' }), params(HOLD)))
    expect(first.status).toBe(502)
    expect(first.body.error.code).toBe('STRIPE_REFUND_FAILED')
    const retry = await answer(await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'r' }), params(HOLD)))
    expect(retry.status).toBe(200)
    expect(stripe.createStripeRefund).toHaveBeenCalledTimes(2)
    expect(stripe.createStripeRefund.mock.calls.every((call) => call[0].idempotencyKey === 'r')).toBe(true)
    expect(db.tables.till_bill_payment_refunds).toHaveLength(1)
  })

  it('fails visibly when the database fails (500) and refuses a bad body (400)', async () => {
    db.failOn = { table: 'till_bill_payment_refunds', action: 'insert' }
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'r' }), params(HOLD))).status).toBe(500)
    expect(stripe.createStripeRefund).not.toHaveBeenCalled()
    db.failOn = null
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 0, requestId: 'r' }), params(HOLD))).status).toBe(400)
    expect((await refundRoute(post(`/${HOLD}/refund`, { amountPence: 5 }), params(HOLD))).status).toBe(400)
  })
})

describe('online income', () => {
  it('is never touched: a whole payment (create, capture, refund, cancel) writes only the two bill payment tables', async () => {
    await createRoute(post('', { onlinePaymentId: HOLD, amountPence: 1250, label: 'Order 7' }))
    await captureRoute(post(`/${HOLD}/capture`), params(HOLD))
    await refundRoute(post(`/${HOLD}/refund`, { amountPence: 500, requestId: 'req-1' }), params(HOLD))
    await statusRoute(get(`/${HOLD}`), params(HOLD))
    expect(db.tables.till_bill_payments[0].state).toBe('completed')
    expect(Object.keys(db.tables).sort()).toEqual(['api_keys', 'api_usage', 'till_bill_payment_refunds', 'till_bill_payments'])
    expect(db.tables.payments).toBeUndefined()
    expect(db.tables.online_income_movements).toBeUndefined()
  })

  it('is never referenced by the code: the till bill payment files name neither payments nor the online income view', () => {
    const roots = ['src/app/api/till/bill-payments', 'src/lib/till']
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else if (/bill-payments.*\.ts$|route\.ts$/.test(name) && !name.endsWith('.test.ts')) files.push(path)
      }
    }
    for (const root of roots) walk(join(process.cwd(), root))
    expect(files.length).toBeGreaterThan(5)
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      expect(source, file).not.toMatch(/from\(['"]payments['"]\)|online_income_movements|paypal_capture_fees/)
    }
  })
})
