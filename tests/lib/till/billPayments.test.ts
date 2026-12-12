import { describe, expect, it } from 'vitest'
import { buildTillBillCardOrderPayload } from '@/lib/paypal'
import {
  captureMatchesHold,
  createBillPaymentBodySchema,
  customIdFor,
  onlinePaymentIdFromCustomId,
  orderMatchesHold,
  penceToPayPalValue,
  poundsTextToPence,
  readOrderFacts,
  refundBillPaymentBodySchema,
  refundStatusOf,
  refundedPenceOf,
} from '@/lib/till/bill-payments'

const HOLD = '11111111-1111-4111-8111-111111111111'

describe('money conversions are exact', () => {
  it.each([
    ['12.50', 1250],
    ['12.5', 1250],
    ['12', 1200],
    ['0.01', 1],
    ['0.10', 10],
    ['1000.00', 100000],
  ])('%s is %d pence', (text, pence) => expect(poundsTextToPence(text)).toBe(pence))

  it.each(['', 'abc', '-1.00', '1.005', '1,00', null, undefined, {}])('%j is not an exact amount', (value) =>
    expect(poundsTextToPence(value)).toBeNull(),
  )

  it.each([
    [1250, '12.50'],
    [1, '0.01'],
    [5, '0.05'],
    [100, '1.00'],
    [1999, '19.99'],
  ])('%d pence is %s', (pence, text) => expect(penceToPayPalValue(pence)).toBe(text))
})

describe('the custom_id', () => {
  it('is till_bill:{id} and reads back', () => {
    expect(customIdFor(HOLD)).toBe(`till_bill:${HOLD}`)
    expect(onlinePaymentIdFromCustomId(`till_bill:${HOLD}`)).toBe(HOLD)
    expect(onlinePaymentIdFromCustomId('pb-deposit-1')).toBeNull()
    expect(onlinePaymentIdFromCustomId('till_bill:')).toBeNull()
    expect(onlinePaymentIdFromCustomId(null)).toBeNull()
  })
})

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

describe('the PayPal order for card fields', () => {
  it('is a CAPTURE order in GBP with custom_id and reference_id till_bill:{id}, no redirect URLs, no payer details', () => {
    const payload = buildTillBillCardOrderPayload({ customId: customIdFor(HOLD), description: 'Order 123', amountPence: 1250 })
    expect(payload).toEqual({
      intent: 'CAPTURE',
      purchase_units: [
        {
          reference_id: `till_bill:${HOLD}`,
          custom_id: `till_bill:${HOLD}`,
          description: 'Order 123',
          amount: { currency_code: 'GBP', value: '12.50' },
        },
      ],
      payment_source: { card: { attributes: { verification: { method: 'SCA_WHEN_REQUIRED' } } } },
    })
    const text = JSON.stringify(payload)
    expect(text).not.toMatch(/return_url|cancel_url|payer|email|phone/)
  })

  it('refuses an amount that is not whole positive pence', () => {
    for (const amountPence of [0, -5, 12.5, Number.NaN]) {
      expect(() => buildTillBillCardOrderPayload({ customId: 'x', description: 'x', amountPence })).toThrow()
    }
  })
})

describe('reading an order', () => {
  const order = {
    status: 'completed',
    purchase_units: [
      {
        custom_id: `till_bill:${HOLD}`,
        amount: { currency_code: 'gbp', value: '12.50' },
        payments: { captures: [{ id: 'CAP-1', status: 'completed', amount: { value: '12.50', currency_code: 'GBP' } }] },
      },
    ],
  }
  const hold = { till_online_payment_id: HOLD, amount_pence: 1250, currency: 'GBP' }

  it('reads the facts the routes check, and matches the hold on custom_id, amount and currency', () => {
    const facts = readOrderFacts(order)
    expect(facts).toMatchObject({ status: 'COMPLETED', captureId: 'CAP-1', captureStatus: 'COMPLETED', amountPence: 1250, currency: 'GBP' })
    expect(orderMatchesHold(facts, hold)).toBe(true)
    expect(captureMatchesHold(facts, hold)).toBe(true)
    expect(orderMatchesHold(facts, { ...hold, amount_pence: 1251 })).toBe(false)
    expect(orderMatchesHold(facts, { ...hold, till_online_payment_id: 'other' })).toBe(false)
    expect(captureMatchesHold(facts, { ...hold, amount_pence: 1000 })).toBe(false)
  })

  it('never throws on a shape it does not know', () => {
    expect(readOrderFacts(null).amountPence).toBeNull()
    expect(readOrderFacts({ purchase_units: 'x' }).captureId).toBeNull()
    expect(orderMatchesHold(readOrderFacts({}), hold)).toBe(false)
  })
})

describe('refund bookkeeping', () => {
  it('maps PayPal statuses and counts only pending and completed refunds', () => {
    expect(refundStatusOf('completed')).toBe('completed')
    expect(refundStatusOf('PENDING')).toBe('pending')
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
