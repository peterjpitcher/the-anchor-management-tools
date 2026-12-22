import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

/**
 * A till bill payment (OJ-EPOS phone payment, A18) is a Stripe PaymentIntent carrying
 * metadata.till_online_payment_id. It is not a table deposit and not an event payment, so the Stripe
 * webhook must acknowledge its events (200, so Stripe never retries), change nothing, and never log
 * an error for them. Every id here is made up.
 */

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/api/idempotency', () => ({
  claimIdempotencyKey: vi.fn(),
  computeIdempotencyRequestHash: vi.fn(),
  persistIdempotencyResponse: vi.fn(),
  releaseIdempotencyClaim: vi.fn(),
}))
vi.mock('@/lib/payments/stripe', () => ({ createStripeRefund: vi.fn(), verifyStripeWebhookSignature: vi.fn() }))
vi.mock('@/lib/analytics/events', () => ({ recordAnalyticsEvent: vi.fn() }))
vi.mock('@/lib/events/event-payments', () => ({
  sendEventBookingSeatUpdateSms: vi.fn(),
  sendEventPaymentConfirmationSms: vi.fn(),
  sendEventPaymentRetrySms: vi.fn(),
}))
vi.mock('@/lib/table-bookings/bookings', () => ({ sendTableBookingConfirmedAfterDepositSmsIfAllowed: vi.fn() }))

import { createAdminClient } from '@/lib/supabase/admin'
import { claimIdempotencyKey, computeIdempotencyRequestHash, persistIdempotencyResponse } from '@/lib/api/idempotency'
import { verifyStripeWebhookSignature } from '@/lib/payments/stripe'
import { logger } from '@/lib/logger'
import { POST } from '@/app/api/stripe/webhook/route'

const HOLD = '11111111-1111-4111-8111-111111111111'

/** An admin client that records every table touched and every write, and answers every read with no rows. */
function recordingClient() {
  const touched: string[] = []
  const writes: Array<{ table: string; action: string }> = []
  const client = {
    from: vi.fn((table: string) => {
      touched.push(table)
      const result = { data: [], error: null }
      const chain: Record<string, unknown> = {}
      const self = () => chain
      chain.select = self
      chain.eq = self
      chain.not = self
      chain.in = self
      chain.limit = self
      chain.order = self
      chain.maybeSingle = () => Promise.resolve({ data: null, error: null })
      chain.single = () => Promise.resolve({ data: null, error: null })
      chain.insert = (value: unknown) => {
        writes.push({ table, action: 'insert' })
        return Promise.resolve({ error: null, value })
      }
      chain.update = () => {
        writes.push({ table, action: 'update' })
        return chain
      }
      chain.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve)
      return chain
    }),
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
  }
  return { client, touched, writes }
}

function deliver(type: string, object: Record<string, unknown>, id: string): Promise<Response> {
  const request = new Request('https://example.com/api/stripe/webhook', {
    method: 'POST',
    body: JSON.stringify({ id, type, data: { object } }),
    headers: { 'content-type': 'application/json', 'stripe-signature': 'valid' },
  })
  return POST(request as never)
}

describe('Stripe webhook and till bill payment intents', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret'
    ;(verifyStripeWebhookSignature as unknown as Mock).mockReturnValue(true)
    ;(computeIdempotencyRequestHash as unknown as Mock).mockReturnValue('hash-till')
    ;(claimIdempotencyKey as unknown as Mock).mockResolvedValue({ state: 'claimed' })
    ;(persistIdempotencyResponse as unknown as Mock).mockResolvedValue(undefined)
  })

  it.each([
    'payment_intent.created',
    'payment_intent.amount_capturable_updated',
    'payment_intent.succeeded',
    'payment_intent.payment_failed',
    'payment_intent.canceled',
  ])('acknowledges %s for a till intent with 200, changes nothing and logs no error', async (type) => {
    const { client, touched, writes } = recordingClient()
    ;(createAdminClient as unknown as Mock).mockReturnValue(client)

    const res = await deliver(
      type,
      { id: 'pi_till_1', amount: 1250, currency: 'gbp', metadata: { till_online_payment_id: HOLD } },
      `evt_${type}`,
    )

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ received: true })
    // Only the webhook's own log is written: no payments, bookings, analytics or RPC.
    expect(writes.every((write) => write.table === 'webhook_logs')).toBe(true)
    expect(touched.every((table) => table === 'webhook_logs')).toBe(true)
    expect(client.rpc).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('acknowledges charge.refunded for a till charge with 200: no payment row matches it, nothing is updated, no error is logged', async () => {
    const { client, writes } = recordingClient()
    ;(createAdminClient as unknown as Mock).mockReturnValue(client)

    const res = await deliver(
      'charge.refunded',
      { id: 'ch_till_1', payment_intent: 'pi_till_1', refunded: false, metadata: { till_online_payment_id: HOLD } },
      'evt_till_refund',
    )

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ received: true })
    expect(writes.filter((write) => write.table !== 'webhook_logs')).toEqual([])
    expect(client.rpc).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it.each(['refund.updated', 'refund.failed'])('passes %s to the till bill payment ledger and acknowledges it', async (type) => {
    const { client, touched, writes } = recordingClient()
    ;(createAdminClient as unknown as Mock).mockReturnValue(client)

    const res = await deliver(
      type,
      { id: 're_till_1', payment_intent: 'pi_till_1', status: 'failed', amount: 500, metadata: { till_online_payment_id: HOLD } },
      `evt_${type}`,
    )

    expect(res.status).toBe(200)
    expect(touched).toContain('till_bill_payments')
    // No bill payment matches in this client, so nothing is written beyond the webhook's own log.
    expect(writes.filter((write) => write.table !== 'webhook_logs')).toEqual([])
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('acknowledges a checkout.session.expired that carries a till hold id without error and without a table booking', async () => {
    const { client, writes } = recordingClient()
    ;(createAdminClient as unknown as Mock).mockReturnValue(client)

    const res = await deliver('checkout.session.expired', { id: 'cs_till_1', metadata: { till_online_payment_id: HOLD } }, 'evt_till_cs')

    expect(res.status).toBe(200)
    expect(writes.filter((write) => write.table !== 'webhook_logs')).toEqual([])
    expect(logger.error).not.toHaveBeenCalled()
  })
})
