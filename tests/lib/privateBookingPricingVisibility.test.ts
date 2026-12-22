import { describe, expect, it } from 'vitest'
import {
  applyPrivateBookingPricingVisibility,
  canViewPrivateBookingPricing,
  stripPrivateBookingMoney,
} from '@/lib/private-bookings/pricing-visibility'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'
import { contractOutOfDate, contractTermsOf, type ContractTermsItem } from '@/lib/private-bookings/contract-terms'

function booking(): PrivateBookingWithDetails {
  return {
    id: 'b1',
    customer_name: 'Sam',
    event_date: '2027-01-10',
    start_time: '18:00',
    status: 'confirmed',
    contract_version: 1,
    created_at: '2026-12-01',
    updated_at: '2026-12-01',
    deposit_amount: 250,
    deposit_paid_date: '2026-12-02',
    total_amount: 1200,
    discount_amount: 50,
    refund_due_amount: 100,
    bar_tab_limit: 300,
    gross_total: 1440,
    calculated_total: 1200,
    balance_remaining: 640,
    invoice_balance_total: 640,
    applied_deposit_amount: 0,
    payments: [{ id: 'p1', booking_id: 'b1', amount: 800, method: 'cash', created_at: '2026-12-03' }],
    items: [
      {
        id: 'i1',
        booking_id: 'b1',
        item_type: 'catering',
        description: 'Buffet',
        quantity: 40,
        unit_price: 12.5,
        line_total: 500,
        discount_value: 10,
        created_at: '2026-12-01',
        package: { id: 'pk', name: 'Buffet', category: 'food', cost_per_head: 12.5, minimum_guests: 10, active: true, display_order: 1, created_at: '', updated_at: '' },
      },
    ],
    audit_trail: [
      { id: 'a1', booking_id: 'b1', action: 'field_updated', field_name: 'deposit_amount', old_value: '200', new_value: '250', performed_at: '2026-12-01' },
      { id: 'a2', booking_id: 'b1', action: 'field_updated', field_name: 'guest_count', old_value: '30', new_value: '40', performed_at: '2026-12-01' },
    ],
  }
}

describe('private hire pricing visibility', () => {
  it('lets view_pricing or manage see prices, and nobody else', () => {
    expect(canViewPrivateBookingPricing(['view', 'view_pricing'])).toBe(true)
    expect(canViewPrivateBookingPricing(new Set(['manage']))).toBe(true)
    expect(canViewPrivateBookingPricing(['view', 'edit'])).toBe(false)
  })

  it('removes every price, total, deposit amount, payment and refund figure', () => {
    const stripped = stripPrivateBookingMoney(booking())
    expect(stripped.pricing_hidden).toBe(true)
    expect(stripped.deposit_amount).toBe(0)
    expect(stripped.total_amount).toBe(0)
    expect(stripped.discount_amount).toBeUndefined()
    expect(stripped.refund_due_amount).toBeNull()
    expect(stripped.bar_tab_limit).toBeUndefined()
    expect(stripped.gross_total).toBeUndefined()
    expect(stripped.calculated_total).toBeUndefined()
    expect(stripped.balance_remaining).toBeUndefined()
    expect(stripped.invoice_balance_total).toBeUndefined()
    expect(stripped.payments).toEqual([])
    expect(stripped.items?.[0]).toMatchObject({ unit_price: 0, line_total: 0, discount_value: undefined, description: 'Buffet', quantity: 40 })
    expect(stripped.items?.[0].package?.cost_per_head).toBe(0)
    expect(JSON.stringify(stripped)).not.toMatch(/1440|640|800|12\.5/)
  })

  it('keeps what is not money, including the deposit paid date and status workflow', () => {
    const stripped = stripPrivateBookingMoney(booking())
    expect(stripped.deposit_paid_date).toBe('2026-12-02')
    expect(stripped.status).toBe('confirmed')
    expect(stripped.audit_trail?.[0]).toMatchObject({ field_name: 'deposit_amount', old_value: undefined, new_value: undefined })
    expect(stripped.audit_trail?.[1]).toMatchObject({ field_name: 'guest_count', old_value: '30', new_value: '40' })
  })

  it('leaves a list untouched for staff with pricing access and strips it otherwise', () => {
    const rows = [booking()]
    expect(applyPrivateBookingPricingVisibility(rows, true)[0].gross_total).toBe(1440)
    expect(applyPrivateBookingPricingVisibility(rows, false)[0].gross_total).toBeUndefined()
  })

  describe('a contract accepted before the prices were hidden', () => {
    function withAcceptedContract(): PrivateBookingWithDetails {
      const b = { ...booking(), guest_count: 40 }
      return {
        ...b,
        contract_sent_at: '2026-12-02T10:00:00Z',
        contract_accepted_at: '2026-12-03T10:00:00Z',
        contract_terms: contractTermsOf(b, b.items as unknown as ContractTermsItem[]),
      }
    }

    it('is not called out of date because its prices were stripped', () => {
      const original = withAcceptedContract()
      expect(contractOutOfDate(original, original.items as unknown as ContractTermsItem[])).toBeNull()

      const stripped = stripPrivateBookingMoney(original)

      // Compared with the stripped prices, the page used to read this as a price change.
      expect(contractOutOfDate({ ...stripped, contract_terms: original.contract_terms }, stripped.items as unknown as ContractTermsItem[])?.changes).toContain('price')
      expect(stripped.contract_stale).toBeNull()
      // The snapshot holds the contract's total, so it does not go to the page.
      expect(stripped.contract_terms).toBeNull()
    })

    it('is still called out of date when the booking really changed, without any amount', () => {
      const stripped = stripPrivateBookingMoney({ ...withAcceptedContract(), guest_count: 55 })

      expect(stripped.contract_stale).toMatchObject({ changes: ['guest numbers'], currentVersion: 1, nextVersion: 2, accepted: true })
    })

    it('says nothing about the contract where the items were not loaded (the list)', () => {
      const { items, ...withoutItems } = withAcceptedContract()
      expect(stripPrivateBookingMoney(withoutItems).contract_stale).toBeUndefined()
    })
  })
})
