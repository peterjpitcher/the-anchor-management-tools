import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * updateQuote and updateReviewFeedbackStatus now hand their multi-step writes to one
 * Postgres function each (update_quote_transaction, update_review_feedback_status), so a
 * failure part-way cannot leave a half-edited quote and two note saves cannot overwrite each
 * other. These tests pin what the actions send and how they read the answer. The SQL itself
 * is exercised in scripts/testing/db-review-fixes-postgres.py.
 */

vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { updateQuote } from '@/app/actions/quotes'
import { updateReviewFeedbackStatus } from '@/app/actions/feedback'

const QUOTE_ID = 'a1f0c1de-0000-4000-8000-000000000001'
const VENDOR_ID = 'b2e1d2ef-0000-4000-8000-000000000001'
const FEEDBACK_ID = 'c3f2e3a0-0000-4000-8000-000000000001'
const USER_ID = 'd4a3f4b1-0000-4000-8000-000000000001'

function quoteForm(overrides: Record<string, string> = {}): FormData {
  const form = new FormData()
  const values: Record<string, string> = {
    quote_id: QUOTE_ID,
    vendor_id: VENDOR_ID,
    quote_date: '2026-12-19',
    valid_until: '2027-01-31',
    quote_discount_percentage: '0',
    line_items: JSON.stringify([
      { description: 'Room hire', quantity: 1, unit_price: 100, discount_percentage: 0, vat_rate: 20 },
    ]),
    ...overrides,
  }
  for (const [key, value] of Object.entries(values)) form.set(key, value)
  return form
}

function mockQuoteClient(options: { status?: string; rpcResult?: { data: unknown; error: unknown } } = {}) {
  const rpc = vi.fn().mockResolvedValue(options.rpcResult ?? { data: { id: QUOTE_ID }, error: null })
  const from = vi.fn(() => {
    const chain: Record<string, unknown> = {}
    chain.select = vi.fn(() => chain)
    chain.eq = vi.fn(() => chain)
    chain.single = vi.fn().mockResolvedValue({
      data: {
        id: QUOTE_ID,
        status: options.status ?? 'draft',
        vendor_id: VENDOR_ID,
        total_amount: 50,
        converted_to_invoice_id: null,
      },
      error: null,
    })
    chain.update = vi.fn(() => {
      throw new Error('updateQuote must not write quotes directly any more')
    })
    chain.delete = vi.fn(() => {
      throw new Error('updateQuote must not delete line items directly any more')
    })
    chain.insert = vi.fn(() => {
      throw new Error('updateQuote must not insert line items directly any more')
    })
    return chain
  })
  vi.mocked(createClient).mockResolvedValue({ from, rpc } as never)
  return { rpc, from }
}

describe('updateQuote', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(checkUserPermission).mockResolvedValue(true)
  })

  it('sends the header and the line items to update_quote_transaction in one call', async () => {
    const { rpc } = mockQuoteClient()

    const result = await updateQuote(quoteForm({ reference: 'PO-7' }))

    expect(result).toEqual({ success: true })
    expect(rpc).toHaveBeenCalledTimes(1)
    const [name, args] = rpc.mock.calls[0]
    expect(name).toBe('update_quote_transaction')
    expect(args.p_quote_id).toBe(QUOTE_ID)
    expect(args.p_quote_data).toMatchObject({
      vendor_id: VENDOR_ID,
      valid_until: '2027-01-31',
      reference: 'PO-7',
      subtotal_amount: 100,
      vat_amount: 20,
      total_amount: 120,
    })
    expect(args.p_line_items).toEqual([
      { catalog_item_id: null, description: 'Room hire', quantity: 1, unit_price: 100, discount_percentage: 0, vat_rate: 20 },
    ])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ resource_type: 'quote', resource_id: QUOTE_ID }))
  })

  it('leaves an empty reference out of the payload, so the function keeps the stored value as before', async () => {
    const { rpc } = mockQuoteClient()

    await updateQuote(quoteForm())

    const payload = JSON.parse(JSON.stringify(rpc.mock.calls[0][1].p_quote_data))
    expect(payload).not.toHaveProperty('reference')
    expect(payload).not.toHaveProperty('notes')
  })

  it('reports a concurrent change when the function returns null', async () => {
    mockQuoteClient({ rpcResult: { data: null, error: null } })

    const result = await updateQuote(quoteForm())

    expect(result).toEqual({ error: 'Quote changed before this update could be applied' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('reports a failed update when the function errors, with nothing to roll back by hand', async () => {
    mockQuoteClient({ rpcResult: { data: null, error: { code: '42501', message: 'permission_denied: invoices.edit' } } })

    const result = await updateQuote(quoteForm())

    expect(result).toEqual({ error: 'Failed to update quote' })
  })

  it('does not call the function for a quote that cannot be edited', async () => {
    const { rpc } = mockQuoteClient({ status: 'accepted' })

    const result = await updateQuote(quoteForm())

    expect(result).toEqual({ error: 'Only draft, sent, or expired unconverted quotes can be edited' })
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('updateReviewFeedbackStatus', () => {
  function mockFeedback(rpcResult: { data: unknown; error: unknown }, email = 'peter.pitcher@example.com') {
    vi.mocked(createClient).mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: USER_ID, email } } }) },
    } as never)
    const rpc = vi.fn().mockResolvedValue(rpcResult)
    const from = vi.fn(() => {
      throw new Error('the feedback update must go through the function, not a read-then-write')
    })
    vi.mocked(createAdminClient).mockReturnValue({ rpc, from } as never)
    return rpc
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(checkUserPermission).mockResolvedValue(true)
  })

  it('sends one attributed note line and returns the notes the database now holds', async () => {
    const rpc = mockFeedback({
      data: { status: 'in_progress', staff_notes: 'earlier line\n19 Dec, PP: Called back' },
      error: null,
    })

    const result = await updateReviewFeedbackStatus({ id: FEEDBACK_ID, status: 'in_progress', staffNotes: '  Called back ' })

    expect(rpc).toHaveBeenCalledTimes(1)
    const [name, args] = rpc.mock.calls[0]
    expect(name).toBe('update_review_feedback_status')
    expect(args).toMatchObject({ p_feedback_id: FEEDBACK_ID, p_status: 'in_progress', p_handled_by: USER_ID })
    expect(args.p_note_line).toMatch(/^\d{2} [A-Z][a-z]{2}, PP: Called back$/)
    expect(result).toEqual({
      success: true,
      data: { status: 'in_progress', staffNotes: 'earlier line\n19 Dec, PP: Called back' },
    })
  })

  it('sends no note line for a status-only save', async () => {
    const rpc = mockFeedback({ data: { status: 'resolved', staff_notes: null }, error: null })

    await updateReviewFeedbackStatus({ id: FEEDBACK_ID, status: 'resolved', staffNotes: '   ' })

    expect(rpc.mock.calls[0][1].p_note_line).toBeUndefined()
  })

  it('reports a missing item when the function returns null', async () => {
    mockFeedback({ data: null, error: null })

    const result = await updateReviewFeedbackStatus({ id: FEEDBACK_ID, status: 'resolved' })

    expect(result).toEqual({ error: 'Feedback not found' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
