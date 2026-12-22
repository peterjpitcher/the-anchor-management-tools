import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * updateQuote writes the quote and its lines through update_quote_with_line_items, one
 * transaction, instead of update / delete / insert with a hand-rolled rollback (I10).
 */

vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { checkUserPermission } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server'
import { updateQuote } from '@/app/actions/quotes'

const QUOTE_ID = 'a1f0c1de-0000-4000-8000-000000000001'
const VENDOR_ID = 'b2e1d2ef-0000-4000-8000-000000000001'

function client(rpcResult: { error: { message: string } | null }, status = 'sent') {
  const rpc = vi.fn().mockResolvedValue({ data: {}, ...rpcResult })
  const from = vi.fn((table: string) => {
    if (table !== 'quotes') throw new Error(`unexpected table ${table}`)
    const chain = {
      select: () => chain,
      eq: () => chain,
      single: () =>
        Promise.resolve({
          data: { id: QUOTE_ID, status, vendor_id: VENDOR_ID, total_amount: 10, converted_to_invoice_id: null },
          error: null,
        }),
    }
    return chain
  })
  return { rpc, from }
}

function form(): FormData {
  const data = new FormData()
  data.set('quote_id', QUOTE_ID)
  data.set('vendor_id', VENDOR_ID)
  data.set('quote_date', '2026-12-01')
  data.set('valid_until', '2026-12-31')
  data.set('quote_discount_percentage', '10')
  data.set(
    'line_items',
    JSON.stringify([
      { description: 'Room hire', quantity: 2, unit_price: 50, discount_percentage: 0, vat_rate: 20 },
      { description: 'Buffet', quantity: 1, unit_price: 100, discount_percentage: 0, vat_rate: 20 },
    ]),
  )
  return data
}

describe('updateQuote', () => {
  beforeEach(() => {
    vi.mocked(checkUserPermission).mockResolvedValue(true)
  })

  it('sends the quote, its totals and its lines in order to the one RPC', async () => {
    const supabase = client({ error: null })
    vi.mocked(createClient).mockResolvedValue(supabase as never)

    const result = await updateQuote(form())

    expect(result).toEqual({ success: true })
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
    const [name, args] = supabase.rpc.mock.calls[0]
    expect(name).toBe('update_quote_with_line_items')
    expect(args.p_quote_id).toBe(QUOTE_ID)
    expect(args.p_quote_data).toMatchObject({
      subtotal_amount: 200,
      discount_amount: 20,
      vat_amount: 36,
      total_amount: 216,
      reference: null,
    })
    expect(args.p_line_items.map((line: { description: string }) => line.description)).toEqual(['Room hire', 'Buffet'])
    // Only the quotes read goes through .from(); the lines are not written separately.
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('reports a quote that stopped being editable as changed', async () => {
    const supabase = client({ error: { message: 'quote_not_editable' } })
    vi.mocked(createClient).mockResolvedValue(supabase as never)

    expect(await updateQuote(form())).toEqual({ error: 'Quote changed before this update could be applied' })
  })

  it('refuses before writing when the quote is not editable', async () => {
    const supabase = client({ error: null }, 'accepted')
    vi.mocked(createClient).mockResolvedValue(supabase as never)

    const result = await updateQuote(form())
    expect(result.error).toMatch(/can be edited/)
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})
