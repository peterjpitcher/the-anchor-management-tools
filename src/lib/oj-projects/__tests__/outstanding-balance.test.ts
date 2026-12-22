import { describe, expect, it } from 'vitest'
import {
  OJ_NOT_OWED_INVOICE_STATUS_FILTER,
  invoiceOutstanding,
  isInvoiceOwed,
  sumOwedInvoiceBalance,
} from '../outstanding-balance'
import { mileageLineAmounts } from '../charges'
import { isInvoiceGoneForBilling } from '../billing-run-guard'

describe('what a client owes', () => {
  it('counts sent, overdue and part-paid invoices, never drafts, paid, void or written off', () => {
    expect(['sent', 'overdue', 'partially_paid'].every(isInvoiceOwed)).toBe(true)
    expect(['draft', 'paid', 'void', 'written_off'].some(isInvoiceOwed)).toBe(false)
    expect(OJ_NOT_OWED_INVOICE_STATUS_FILTER).toBe('(paid,void,written_off,draft)')
  })

  it('sums what is left to pay, skipping drafts even when a query returned them', () => {
    expect(
      sumOwedInvoiceBalance([
        { status: 'sent', total_amount: 120, paid_amount: 0 },
        { status: 'partially_paid', total_amount: 100.1, paid_amount: 50.05 },
        { status: 'draft', total_amount: 999, paid_amount: 0 },
        { status: 'overdue', total_amount: 10, paid_amount: 20 },
      ])
    ).toBe(170.05)
  })

  it('never lets an overpaid invoice go below zero', () => {
    expect(invoiceOutstanding({ total_amount: 10, paid_amount: 25 })).toBe(0)
  })
})

describe('mileage line amounts', () => {
  it('keeps miles x rate when that bills exactly what the entries are worth', () => {
    expect(mileageLineAmounts(100, 0.45, 45)).toEqual({ quantity: 100, unit_price: 0.45 })
  })

  it('bills one unit of the exact total when the rate has three decimal places', () => {
    // 100 miles at £0.555 is £55.50; a 2dp unit price would bill £56.00.
    expect(mileageLineAmounts(100, 0.555, 55.5)).toEqual({ quantity: 1, unit_price: 55.5 })
  })

  it('bills one unit when per-entry rounding differs from the line product', () => {
    // Two 12.5-mile entries at £0.55 are £6.88 each (rounded per entry): £13.76, not £13.75.
    expect(mileageLineAmounts(25, 0.55, 13.76)).toEqual({ quantity: 1, unit_price: 13.76 })
  })
})

describe('a billing run invoice that no longer bills anything', () => {
  it('is void, soft-deleted or gone; a written-off invoice still counts', () => {
    expect(isInvoiceGoneForBilling(null)).toBe(true)
    expect(isInvoiceGoneForBilling({ status: 'void' })).toBe(true)
    expect(isInvoiceGoneForBilling({ status: 'draft', deleted_at: '2026-11-02T00:00:00Z' })).toBe(true)
    expect(isInvoiceGoneForBilling({ status: 'draft', deleted_at: null })).toBe(false)
    expect(isInvoiceGoneForBilling({ status: 'written_off' })).toBe(false)
  })
})
