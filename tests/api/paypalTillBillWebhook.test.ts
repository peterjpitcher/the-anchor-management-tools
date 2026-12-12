import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

/**
 * A18: PayPal's webhook and the till bill payments table. A capture whose custom_id starts
 * `till_bill:` is routed to till_bill_payments (never `unrouted`), its fee goes to
 * paypal_capture_fees like every other capture, and its refunds are found by capture id. The
 * handlers are safe to run before or after the capture route settled the payment.
 */

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_APP_URL = 'https://management.orangejelly.co.uk'
})

type Row = Record<string, any> // a fake table row

const db = vi.hoisted(() => ({ tables: {} as Record<string, Row[]>, nextId: 1, upserts: [] as Row[], logs: [] as Row[] }))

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
  c.contains = () => c
  c.limit = (value: number) => {
    limit = value
    return c
  }
  const run = () => {
    if (table === 'webhook_logs') {
      db.logs.push(payload)
      return { data: null, error: null }
    }
    const rows = (db.tables[table] ??= [])
    if (action === 'insert') {
      const row: Row = { id: `id-${db.nextId++}`, ...payload }
      if (table === 'till_bill_payment_refunds' && rows.some((other) => other.request_id === row.request_id)) {
        return { data: null, error: { code: '23505', message: 'duplicate' } }
      }
      rows.push(row)
      return { data: [row], error: null }
    }
    const matched = rows.filter((row) => filters.every((test) => test(row))).slice(0, limit)
    if (action === 'update') for (const row of matched) Object.assign(row, payload)
    return { data: matched.map((row) => ({ ...row })), error: null }
  }
  const one = () => {
    const result = run()
    return { ...result, data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data }
  }
  c.maybeSingle = () => Promise.resolve(one())
  c.upsert = async (row: Row) => {
    db.upserts.push(row)
    return { error: null }
  }
  c.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject)
  return c
}

vi.mock('@/lib/paypal', () => ({ resolvePayPalWebhookId: vi.fn(), verifyPayPalWebhookDetailed: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/api/idempotency', () => ({
  claimIdempotencyKey: vi.fn(),
  computeIdempotencyRequestHash: vi.fn(),
  persistIdempotencyResponse: vi.fn(),
  releaseIdempotencyClaim: vi.fn(),
}))
vi.mock('@/lib/paypal-money-alerts', () => ({ alertStaffToPayPalMoneyEvent: vi.fn(async () => undefined) }))

import { resolvePayPalWebhookId, verifyPayPalWebhookDetailed } from '@/lib/paypal'
import { createAdminClient } from '@/lib/supabase/admin'
import { claimIdempotencyKey, computeIdempotencyRequestHash, persistIdempotencyResponse, releaseIdempotencyClaim } from '@/lib/api/idempotency'
import { alertStaffToPayPalMoneyEvent } from '@/lib/paypal-money-alerts'
import { routePayPalEvent } from '@/lib/paypal-webhook-router'
import { POST } from '@/app/api/webhooks/paypal/route'

const HOLD = '11111111-1111-4111-8111-111111111111'

function request(event: Record<string, unknown>): never {
  const built = new Request('https://management.orangejelly.co.uk/api/webhooks/paypal', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(event),
  })
  return Object.assign(built, { nextUrl: new URL(built.url) }) as never
}

const capture = (over: Row = {}) => ({
  id: 'WH-1',
  event_type: 'PAYMENT.CAPTURE.COMPLETED',
  resource: {
    id: 'CAP-1',
    custom_id: `till_bill:${HOLD}`,
    amount: { value: '12.50', currency_code: 'GBP' },
    seller_receivable_breakdown: {
      gross_amount: { value: '12.50', currency_code: 'GBP' },
      paypal_fee: { value: '0.31', currency_code: 'GBP' },
      net_amount: { value: '12.19', currency_code: 'GBP' },
    },
    ...over,
  },
})

const refundEvent = (over: Row = {}, type = 'PAYMENT.CAPTURE.REFUNDED') => ({
  id: 'WH-R1',
  event_type: type,
  resource: {
    id: 'REF-9',
    status: 'COMPLETED',
    amount: { value: '5.00', currency_code: 'GBP' },
    links: [{ rel: 'up', href: 'https://api-m.paypal.com/v2/payments/captures/CAP-1' }],
    ...over,
  },
})

function seed(over: Row = {}): Row {
  const row = {
    id: 'pay-1',
    till_online_payment_id: HOLD,
    paypal_order_id: 'ORDER-1',
    capture_id: null,
    amount_pence: 1250,
    currency: 'GBP',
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
  db.tables = { till_bill_payments: [], till_bill_payment_refunds: [] }
  db.upserts = []
  db.logs = []
  db.nextId = 1
  vi.mocked(resolvePayPalWebhookId).mockResolvedValue({
    webhookId: 'REGISTERED-ID',
    source: 'resolved',
    lookupState: 'matched',
    lookupMessage: null,
    url: 'https://management.orangejelly.co.uk/api/webhooks/paypal',
  } as never)
  vi.mocked(verifyPayPalWebhookDetailed).mockResolvedValue({ outcome: 'verified', verificationStatus: 'SUCCESS', transmissionAgeSeconds: 12 })
  ;(claimIdempotencyKey as unknown as Mock).mockResolvedValue({ state: 'claimed' })
  ;(computeIdempotencyRequestHash as unknown as Mock).mockReturnValue('hash-1')
  ;(persistIdempotencyResponse as unknown as Mock).mockResolvedValue(undefined)
  ;(releaseIdempotencyClaim as unknown as Mock).mockResolvedValue(undefined)
  vi.mocked(createAdminClient).mockReturnValue({ from: (table: string) => chain(table) } as never)
})

describe('routing', () => {
  it('routes a till_bill: capture to till_bill_payments by its custom_id, never unrouted', async () => {
    const decision = await routePayPalEvent({ from: (table: string) => chain(table) } as never, capture())
    expect(decision).toEqual({ domain: 'till_bill_payments', key: HOLD, via: 'custom_id_prefix' })
  })

  it('an empty till_bill: custom_id is unrouted, not guessed', async () => {
    const decision = await routePayPalEvent({ from: (table: string) => chain(table) } as never, capture({ custom_id: 'till_bill:' }))
    expect(decision.domain).toBeNull()
  })

  it('routes a refund of a till bill capture by the capture id, to the payment row', async () => {
    seed({ capture_id: 'CAP-1', state: 'completed' })
    const decision = await routePayPalEvent({ from: (table: string) => chain(table) } as never, refundEvent())
    expect(decision).toEqual({ domain: 'till_bill_payments', key: 'pay-1', via: 'refund_lookup' })
  })

  it('routes a refund this app sent by PayPal\'s refund id, before it looks at captures', async () => {
    seed({ capture_id: 'CAP-1', state: 'completed' })
    db.tables.till_bill_payment_refunds = [{ id: 'r1', bill_payment_id: 'pay-1', paypal_refund_id: 'REF-9' }]
    const decision = await routePayPalEvent({ from: (table: string) => chain(table) } as never, refundEvent())
    expect(decision).toMatchObject({ domain: 'till_bill_payments', key: 'pay-1' })
  })
})

describe('a completed capture', () => {
  it('completes the payment, stores the fee in pence, and records the fee with every other capture', async () => {
    seed()
    const response = await POST(request(capture()))
    expect(response.status).toBe(200)
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'completed', capture_id: 'CAP-1', fee_pence: 31, problem: null })
    expect(db.upserts).toEqual([
      expect.objectContaining({ capture_id: 'CAP-1', fee_amount: 0.31, source: 'webhook:till_bill_payments' }),
    ])
    // The delivery is logged against the till domain, not as unrouted.
    expect(db.logs.some((log) => log.status === 'unrouted')).toBe(false)
    expect(db.logs.some((log) => log.params?.source === 'till_bill_payments')).toBe(true)
  })

  it('arriving after the capture route settled it only adds the fee, and moves nothing backwards', async () => {
    seed({ state: 'completed', capture_id: 'CAP-1' })
    await POST(request(capture()))
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'completed', fee_pence: 31 })
  })

  it('does not undo a refunded payment', async () => {
    seed({ state: 'refunded', capture_id: 'CAP-1', refunded_pence: 1250 })
    await POST(request(capture()))
    expect(db.tables.till_bill_payments[0].state).toBe('refunded')
  })

  it('a capture of a different amount never completes the payment: kept with a problem, 202 for a person', async () => {
    seed()
    const response = await POST(request(capture({ amount: { value: '13.00', currency_code: 'GBP' } })))
    expect(response.status).toBe(202)
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'created', capture_id: 'CAP-1', problem: 'capture_mismatch' })
  })

  it('money taken after the till was told it was declined is kept for a refund and sent to a person', async () => {
    seed({ state: 'declined' })
    const response = await POST(request(capture()))
    expect(response.status).toBe(202)
    expect(db.tables.till_bill_payments[0]).toMatchObject({ state: 'declined', capture_id: 'CAP-1', problem: 'completed_after_decline' })
  })

  it('a capture for a hold this app never made is acknowledged and logged, not retried', async () => {
    const response = await POST(request(capture()))
    expect(response.status).toBe(200)
    expect(db.upserts).toHaveLength(1)
  })
})

describe('a denied capture', () => {
  it('declines a created payment and leaves a finished one alone', async () => {
    seed()
    await POST(request({ ...capture(), event_type: 'PAYMENT.CAPTURE.DENIED' }))
    expect(db.tables.till_bill_payments[0].state).toBe('declined')
    seed({ state: 'completed', capture_id: 'CAP-1' })
    await POST(request({ ...capture(), id: 'WH-2', event_type: 'PAYMENT.CAPTURE.DENIED' }))
    expect(db.tables.till_bill_payments[0].state).toBe('completed')
  })
})

describe('refunds and reversals', () => {
  it('records a refund made in the PayPal dashboard and keeps the payment completed on a part refund', async () => {
    seed({ state: 'completed', capture_id: 'CAP-1' })
    const response = await POST(request(refundEvent()))
    expect(response.status).toBe(200)
    expect(db.tables.till_bill_payment_refunds).toEqual([
      expect.objectContaining({ bill_payment_id: 'pay-1', request_id: 'paypal:REF-9', amount_pence: 500, status: 'completed' }),
    ])
    expect(db.tables.till_bill_payments[0]).toMatchObject({ refunded_pence: 500, state: 'completed' })
  })

  it('marks the payment refunded when the whole amount is refunded', async () => {
    seed({ state: 'completed', capture_id: 'CAP-1' })
    await POST(request(refundEvent({ amount: { value: '12.50', currency_code: 'GBP' } })))
    expect(db.tables.till_bill_payments[0]).toMatchObject({ refunded_pence: 1250, state: 'refunded' })
  })

  it('settles the refund this app sent instead of recording it twice', async () => {
    seed({ state: 'completed', capture_id: 'CAP-1', refunded_pence: 500 })
    db.tables.till_bill_payment_refunds = [
      { id: 'r1', bill_payment_id: 'pay-1', request_id: 'till-req', amount_pence: 500, paypal_refund_id: null, status: 'pending' },
    ]
    await POST(request(refundEvent()))
    expect(db.tables.till_bill_payment_refunds).toHaveLength(1)
    expect(db.tables.till_bill_payment_refunds[0]).toMatchObject({ paypal_refund_id: 'REF-9', status: 'completed' })
  })

  it('a refund that later fails takes its amount off and puts a refunded payment back to completed', async () => {
    seed({ state: 'refunded', capture_id: 'CAP-1', refunded_pence: 1250 })
    db.tables.till_bill_payment_refunds = [
      { id: 'r1', bill_payment_id: 'pay-1', request_id: 'q', amount_pence: 1250, paypal_refund_id: 'REF-9', status: 'completed' },
    ]
    await POST(request(refundEvent({ status: 'FAILED', amount: { value: '12.50', currency_code: 'GBP' } }, 'PAYMENT.REFUND.FAILED')))
    expect(db.tables.till_bill_payments[0]).toMatchObject({ refunded_pence: 0, state: 'completed' })
  })

  it('a reversal is recorded and always alerts a person', async () => {
    seed({ state: 'completed', capture_id: 'CAP-1' })
    await POST(request(refundEvent({}, 'PAYMENT.CAPTURE.REVERSED')))
    expect(db.tables.till_bill_payment_refunds).toHaveLength(1)
    expect(alertStaffToPayPalMoneyEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'reversal', domain: 'till_bill_payments' }))
  })

  it('a refund it cannot read exactly goes to a person and records nothing', async () => {
    seed({ state: 'completed', capture_id: 'CAP-1' })
    const response = await POST(request(refundEvent({ amount: { value: 'abc', currency_code: 'GBP' } })))
    expect(response.status).toBe(202)
    expect(db.tables.till_bill_payment_refunds).toHaveLength(0)
    expect(alertStaffToPayPalMoneyEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'refund_review', reason: 'unreadable_amount' }))
  })
})
