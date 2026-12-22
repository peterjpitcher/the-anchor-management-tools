import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/openai', () => ({ classifyReceiptTransaction: vi.fn(), summarizeReceiptVendorCostReview: vi.fn() }))
vi.mock('@/lib/receipts/ai-classification', () => ({ recordAIUsage: vi.fn() }))

import { createAdminClient } from '@/lib/supabase/admin'
import { queryReceiptBankBalanceHistory } from '@/services/receipts/receiptQueries'

const TOTAL = 2500

function rows() {
  return Array.from({ length: TOTAL }, (_, index) => ({
    id: `r-${String(index).padStart(5, '0')}`,
    transaction_date: `2026-01-${String((index % 28) + 1).padStart(2, '0')}`,
    amount_in: 1,
    amount_out: null,
    balance: index + 1,
  }))
}

describe('bank balance history', () => {
  beforeEach(() => vi.clearAllMocks())

  it('reads every page, using the count to read the rest side by side', async () => {
    const all = rows()
    const ranges: Array<[number, number]> = []
    let inFlight = 0
    let maxInFlight = 0
    const chain: any = {}
    for (const method of ['select', 'eq', 'not', 'order']) chain[method] = () => chain
    chain.range = async (from: number, to: number) => {
      ranges.push([from, to])
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return { data: all.slice(from, to + 1), error: null, count: TOTAL }
    }
    ;(createAdminClient as unknown as Mock).mockReturnValue({ from: () => chain })

    const history = await queryReceiptBankBalanceHistory()

    expect(history.sourceRowCount).toBe(TOTAL)
    expect(ranges.map(([from]) => from).sort((a, b) => a - b)).toEqual([0, 1000, 2000])
    expect(maxInFlight).toBe(2)
  })
})
