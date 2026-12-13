import { describe, expect, it } from 'vitest'
import {
  captureMatchesHold,
  createBillPaymentBodySchema,
  intentMatchesHold,
  paymentAnswer,
  readIntentFacts,
  refundBillPaymentBodySchema,
  refundStatusOf,
  refundedPenceOf,
  type BillPaymentRow,
} from '@/lib/till/bill-payments'

const HOLD = '11111111-1111-4111-8111-111111111111'

describe('the request bodies', () => {
  it('accepts the create body and trims the label', () => {
    const parsed = createBillPaymentBodySchema.parse({ onlinePaymentId: HOLD, amountPence: 1250, label: ' Order 123 ' })
    expect(parsed.label).toBe('Order 123')
  })

  it('refuses fractional, zero, negative and absurd amounts and a missing label or request id', () => {
    for (const amountPence of [12.5, 0, -1, 1_000_001]) {
      expect(createBillPaymentBodySchema.safeParse({ onlinePaymentId: HOLD, amountPence, label: 'Order 1' }).success).toBe(false)
      expect(refundBillPaymentBodySchema.safeParse({ amountPence, requestId: 'r' }).success).toBe(false)
    }
    expect(createBillPaymentBodySchema.safeParse({ onlinePaymentId: HOLD, amountPence: 100, label: '' }).success).toBe(false)
    expect(refundBillPaymentBodySchema.safeParse({ amountPence: 100, requestId: ' ' }).success).toBe(false)
  })
})

describe('reading a PaymentIntent', () => {
  const intent = {
    status: 'succeeded',
    amount: 1250,
    amount_received: 1250,
    amount_capturable: 0,
    currency: 'gbp',
    metadata: { till_online_payment_id: HOLD },
    latest_charge: { id: 'ch_1', amount: 1250, currency: 'gbp', fee: 43, feeCurrency: 'gbp' },
  }
  const hold = { till_online_payment_id: HOLD, amount_pence: 1250, currency: 'GBP' }

  it('reads the facts the routes check (Stripe sends gbp, the row holds GBP) and matches the hold on metadata, amount and currency', () => {
    const facts = readIntentFacts(intent)
    expect(facts).toMatchObject({
      status: 'succeeded',
      onlinePaymentId: HOLD,
      amountPence: 1250,
      currency: 'GBP',
      amountReceivedPence: 1250,
      chargeId: 'ch_1',
      chargeCurrency: 'GBP',
      feePence: 43,
    })
    expect(intentMatchesHold(facts, hold)).toBe(true)
    expect(captureMatchesHold(facts, hold)).toBe(true)
    expect(intentMatchesHold(facts, { ...hold, amount_pence: 1251 })).toBe(false)
    expect(intentMatchesHold(facts, { ...hold, till_online_payment_id: 'other' })).toBe(false)
    expect(captureMatchesHold(facts, { ...hold, amount_pence: 1000 })).toBe(false)
  })

  it('does not match a capture that took a different amount than the charge says, or in another currency', () => {
    expect(captureMatchesHold(readIntentFacts({ ...intent, amount_received: 1300 }), hold)).toBe(false)
    expect(captureMatchesHold(readIntentFacts({ ...intent, latest_charge: { ...intent.latest_charge, currency: 'usd' } }), hold)).toBe(false)
    expect(intentMatchesHold(readIntentFacts({ ...intent, currency: 'usd' }), hold)).toBe(false)
  })

  it('records a fee only when it is in pounds and not negative', () => {
    expect(readIntentFacts({ ...intent, latest_charge: { ...intent.latest_charge, feeCurrency: 'usd' } }).feePence).toBeNull()
    expect(readIntentFacts({ ...intent, latest_charge: { ...intent.latest_charge, fee: null } }).feePence).toBeNull()
    expect(readIntentFacts({ ...intent, latest_charge: { ...intent.latest_charge, fee: -1 } }).feePence).toBeNull()
    expect(readIntentFacts({ ...intent, latest_charge: null }).feePence).toBeNull()
  })

  it('never throws on a shape it does not know', () => {
    const facts = readIntentFacts({ status: null, amount: null, amount_received: null, amount_capturable: null, currency: null, metadata: {}, latest_charge: null })
    expect(facts.amountPence).toBeNull()
    expect(facts.chargeId).toBeNull()
    expect(intentMatchesHold(facts, hold)).toBe(false)
  })
})

describe('the answer', () => {
  it('names the Stripe charge id as captureId, with the amounts in pence', () => {
    const row = {
      id: 'r', till_online_payment_id: HOLD, label: 'Order 1', stripe_payment_intent_id: 'pi_1', stripe_charge_id: 'ch_1',
      amount_pence: 1250, currency: 'GBP', state: 'completed', refunded_pence: 0, fee_pence: null, problem: null,
    } satisfies BillPaymentRow
    expect(paymentAnswer(row)).toEqual({ state: 'completed', captureId: 'ch_1', amountPence: 1250, refundedPence: 0 })
    expect(paymentAnswer(row, { state: 'pending' }).state).toBe('pending')
  })
})

describe('refund bookkeeping', () => {
  it('maps Stripe refund statuses and counts only pending and completed refunds', () => {
    expect(refundStatusOf('succeeded')).toBe('completed')
    expect(refundStatusOf('pending')).toBe('pending')
    expect(refundStatusOf('requires_action')).toBe('pending')
    expect(refundStatusOf('failed')).toBe('failed')
    expect(refundStatusOf('canceled')).toBe('cancelled')
    expect(refundStatusOf('weird')).toBeNull()
    expect(
      refundedPenceOf([
        { amount_pence: 100, status: 'completed' },
        { amount_pence: 200, status: 'pending' },
        { amount_pence: 400, status: 'failed' },
        { amount_pence: 800, status: 'cancelled' },
      ]),
    ).toBe(300)
  })
})
