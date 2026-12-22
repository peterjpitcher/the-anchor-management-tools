import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

// A phone bill payment (A18) refunded in the Stripe dashboard reaches the till ledger through the
// Stripe webhook's charge.refunded (cross-app review, 19 December 2026). Made-up ids throughout.

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/payments/stripe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/payments/stripe')>()
  return { ...actual, listStripeRefundsForPaymentIntent: vi.fn() }
})

import { listStripeRefundsForPaymentIntent } from '@/lib/payments/stripe'
import { dashboardRefundRequestId, syncTillBillPaymentRefundsFromStripe } from '@/lib/till/bill-payments-service'

const HOLD = '11111111-1111-4111-8111-111111111111'

function seed(refunds: Record<string, unknown>[] = []): FakeDb {
  return createFakeDb({
    till_bill_payments: [
      {
        id: 'bp-1',
        till_online_payment_id: HOLD,
        label: 'Order 12',
        stripe_payment_intent_id: 'pi_1',
        stripe_charge_id: 'ch_1',
        amount_pence: 2000,
        currency: 'GBP',
        state: 'completed',
        refunded_pence: 0,
        fee_pence: 30,
        problem: null,
      },
    ],
    till_bill_payment_refunds: refunds,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('syncTillBillPaymentRefundsFromStripe', () => {
  it('records a dashboard refund once and moves the payment to refunded when it is all of it', async () => {
    const db = seed()
    const refunds = { data: [{ id: 're_dash', status: 'succeeded', amount: 2000, metadata: {} }] }

    await expect(syncTillBillPaymentRefundsFromStripe(db.client as never, 'pi_1', refunds)).resolves.toBe(true)
    await syncTillBillPaymentRefundsFromStripe(db.client as never, 'pi_1', refunds)

    const rows = db.rows('till_bill_payment_refunds')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ request_id: dashboardRefundRequestId('re_dash'), stripe_refund_id: 're_dash', amount_pence: 2000, status: 'completed' })
    expect(db.rows('till_bill_payments')[0]).toMatchObject({ state: 'refunded', refunded_pence: 2000 })
  })

  it('leaves a refund this app made (it carries the hold id) to the refund route', async () => {
    const db = seed()
    const refunds = { data: [{ id: 're_app', status: 'succeeded', amount: 500, metadata: { till_online_payment_id: HOLD } }] }
    await syncTillBillPaymentRefundsFromStripe(db.client as never, 'pi_1', refunds)
    expect(db.rows('till_bill_payment_refunds')).toHaveLength(0)
  })

  it('lists the refunds from Stripe when the event does not carry them, and keeps a part refund completed', async () => {
    const db = seed()
    vi.mocked(listStripeRefundsForPaymentIntent).mockResolvedValue([{ id: 're_part', status: 'succeeded', amount: 500, metadata: {} }])
    await syncTillBillPaymentRefundsFromStripe(db.client as never, 'pi_1', undefined)
    expect(listStripeRefundsForPaymentIntent).toHaveBeenCalledWith('pi_1')
    expect(db.rows('till_bill_payments')[0]).toMatchObject({ state: 'completed', refunded_pence: 500 })
  })

  it('answers false, touching nothing, for an intent that is not a till bill payment', async () => {
    const db = seed()
    await expect(syncTillBillPaymentRefundsFromStripe(db.client as never, 'pi_other', { data: [] })).resolves.toBe(false)
    expect(db.writes).toEqual([])
  })

  it('takes a later failure of a refund the till made, so it stops counting and the payment is completed again', async () => {
    const db = seed([
      { id: 'r-1', bill_payment_id: 'bp-1', request_id: 'req-1', amount_pence: 2000, stripe_refund_id: 're_app', status: 'pending' },
    ])
    await syncTillBillPaymentRefundsFromStripe(db.client as never, 'pi_1', { data: [{ id: 're_app', status: 'succeeded', amount: 2000, metadata: { till_online_payment_id: HOLD } }] })
    expect(db.rows('till_bill_payments')[0]).toMatchObject({ state: 'refunded', refunded_pence: 2000 })

    await syncTillBillPaymentRefundsFromStripe(db.client as never, 'pi_1', { data: [{ id: 're_app', status: 'failed', amount: 2000, metadata: { till_online_payment_id: HOLD } }] })
    expect(db.rows('till_bill_payment_refunds')[0]).toMatchObject({ status: 'failed' })
    expect(db.rows('till_bill_payments')[0]).toMatchObject({ state: 'completed', refunded_pence: 0 })
  })

  it('takes a cancelled dashboard refund off the payment', async () => {
    const db = seed()
    await syncTillBillPaymentRefundsFromStripe(db.client as never, 'pi_1', { data: [{ id: 're_dash', status: 'pending', amount: 2000, metadata: {} }] })
    expect(db.rows('till_bill_payments')[0]).toMatchObject({ state: 'refunded' })
    await syncTillBillPaymentRefundsFromStripe(db.client as never, 'pi_1', { data: [{ id: 're_dash', status: 'canceled', amount: 2000, metadata: {} }] })
    expect(db.rows('till_bill_payments')[0]).toMatchObject({ state: 'completed', refunded_pence: 0 })
  })
})
