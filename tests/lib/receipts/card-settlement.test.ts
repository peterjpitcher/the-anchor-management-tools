import { describe, expect, it } from 'vitest'
import { findCardSettlementIds, isAmexSettlementLine, looksLikeBankPaymentToAmex } from '@/lib/receipts/card-settlement'

const row = (overrides: Record<string, unknown>) => ({
  id: 'x',
  source_type: 'bank',
  transaction_date: '2026-11-10',
  details: '',
  amount_in: null,
  amount_out: null,
  ...overrides,
})

describe('card settlement', () => {
  it('recognises Amex payment lines, but not refunds of a charge', () => {
    expect(isAmexSettlementLine({ source_type: 'amex', details: 'PAYMENT RECEIVED - THANK YOU' })).toBe(true)
    // A refund of a charge nets against that charge; it is not the card being paid off.
    expect(isAmexSettlementLine({ source_type: 'amex', details: 'CREDIT FOR INTEREST CHARGE' })).toBe(false)
    expect(isAmexSettlementLine({ source_type: 'amex', details: 'BOOKER LTD' })).toBe(false)
    expect(isAmexSettlementLine({ source_type: 'bank', details: 'PAYMENT RECEIVED' })).toBe(false)
  })

  it('only treats outgoing bank lines naming Amex as candidates', () => {
    expect(looksLikeBankPaymentToAmex({ source_type: 'bank', details: 'AMERICAN EXP 3773', amount_out: 10 })).toBe(true)
    expect(looksLikeBankPaymentToAmex({ source_type: 'bank', details: 'AMEX DD', amount_out: 10 })).toBe(true)
    expect(looksLikeBankPaymentToAmex({ source_type: 'bank', details: 'CAMEXTRA LTD', amount_out: 10 })).toBe(false)
    expect(looksLikeBankPaymentToAmex({ source_type: 'bank', details: 'AMEX SETTLEMENT', amount_out: null })).toBe(false)
  })

  it('pairs each Amex payment with at most one bank payment of the same amount within the window', () => {
    const ids = findCardSettlementIds([
      row({ id: 'amex-1', source_type: 'amex', transaction_date: '2026-11-12', details: 'PAYMENT RECEIVED', amount_in: 500 }),
      row({ id: 'bank-1', transaction_date: '2026-11-10', details: 'AMERICAN EXPRESS', amount_out: 500 }),
      // Same amount again, but the one Amex line is already used.
      row({ id: 'bank-2', transaction_date: '2026-11-11', details: 'AMERICAN EXPRESS', amount_out: 500 }),
      // Different amount: a fee, not a settlement.
      row({ id: 'bank-3', transaction_date: '2026-11-10', details: 'AMEX FEES', amount_out: 9.99 }),
      // Matching amount but far outside the window.
      row({ id: 'amex-2', source_type: 'amex', transaction_date: '2026-12-30', details: 'PAYMENT RECEIVED', amount_in: 75 }),
      row({ id: 'bank-4', transaction_date: '2026-11-01', details: 'AMEX', amount_out: 75 }),
    ])
    expect([...ids].sort()).toEqual(['amex-1', 'amex-2', 'bank-1'])
  })
})
