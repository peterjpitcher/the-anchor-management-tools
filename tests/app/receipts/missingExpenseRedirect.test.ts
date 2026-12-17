import { describe, expect, it, vi } from 'vitest'

const redirect = vi.hoisted(() => vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`)
}))

vi.mock('next/navigation', () => ({ redirect }))

import ReceiptsMissingExpensePage from '@/app/(authenticated)/receipts/missing-expense/page'

describe('the retired Expense Gaps page', () => {
  it('redirects to the Needs expense filter on Transactions, outstanding or not', () => {
    expect(() => ReceiptsMissingExpensePage()).toThrow('NEXT_REDIRECT:/receipts?needsExpense=1&outstanding=0')
    expect(redirect).toHaveBeenCalledWith('/receipts?needsExpense=1&outstanding=0')
  })
})
