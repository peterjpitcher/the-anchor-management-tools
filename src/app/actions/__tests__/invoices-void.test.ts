import { describe, expect, it, vi, beforeEach } from 'vitest'

// Mock all external dependencies
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(),
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/microsoft-graph', () => ({
  isGraphConfigured: vi.fn().mockReturnValue(false),
  sendInvoiceEmail: vi.fn(),
}))

vi.mock('@/services/invoices', () => ({
  InvoiceService: {
    getInvoiceById: vi.fn(),
    recordPayment: vi.fn(),
  },
  CreateInvoiceSchema: { parse: vi.fn() },
}))

vi.mock('@/lib/errors', () => ({
  getErrorMessage: vi.fn((e: unknown) => (e as Error)?.message || String(e)),
}))

// Billing-run holds are covered in src/lib/oj-projects/__tests__/void-release.test.ts.
vi.mock('@/lib/oj-projects/void-release', () => ({
  countOjRowsHeldByRunsForInvoice: vi.fn().mockResolvedValue({ count: 0 }),
  releaseOjRowsHeldByRunsForVoidedInvoice: vi.fn().mockResolvedValue({ success: true }),
}))

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}))

import { voidInvoice } from '@/app/actions/invoices'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'

type TableResults = {
  invoice?: Record<string, unknown> | null
  paymentCount?: number
  entryCount?: number
  recurringCount?: number
  voidedRow?: Record<string, unknown> | null
}

/**
 * The admin client as voidInvoice uses it: one invoices read, three counts, the conditional
 * void update and the OJ reversal updates. Records every update and every filter on it.
 */
function mockAdmin(results: TableResults) {
  const updates: Array<{ table: string; values: unknown; filters: Array<[string, unknown]> }> = []
  const from = vi.fn((table: string) => {
    let mode: 'select' | 'count' | 'update' = 'select'
    let current: { table: string; values: unknown; filters: Array<[string, unknown]> } | null = null
    const chain: any = {
      select: vi.fn((_cols?: string, opts?: { count?: string }) => {
        if (opts?.count) mode = 'count'
        return chain
      }),
      update: vi.fn((values: unknown) => {
        mode = 'update'
        current = { table, values, filters: [] }
        updates.push(current)
        return chain
      }),
      eq: vi.fn((col: string, val: unknown) => {
        current?.filters.push([col, val])
        return chain
      }),
      is: vi.fn(() => chain),
      maybeSingle: vi.fn(() => {
        if (mode === 'update') {
          return Promise.resolve({ data: results.voidedRow === undefined ? { id: 'inv-1' } : results.voidedRow, error: null })
        }
        return Promise.resolve({ data: results.invoice ?? null, error: null })
      }),
      then: (resolve: (v: unknown) => void) => {
        if (mode === 'count') {
          const count = table === 'invoice_payments'
            ? results.paymentCount ?? 0
            : table === 'oj_entries'
              ? results.entryCount ?? 0
              : results.recurringCount ?? 0
          return resolve({ count, error: null })
        }
        return resolve({ data: null, error: null })
      },
    }
    return chain
  })
  const admin = { from }
  vi.mocked(createAdminClient).mockReturnValue(admin as any)
  return { admin, updates }
}

function mockSession() {
  vi.mocked(createClient).mockResolvedValue({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1', email: 'admin@test.com' } } }),
    },
  } as any)
}

const SENT_INVOICE = { id: 'inv-1', invoice_number: 'INV-001', status: 'sent', paid_amount: 0, internal_notes: null }

beforeEach(() => {
  vi.clearAllMocks()
  mockSession()
})

describe('voidInvoice', () => {
  it('refuses without invoices delete permission', async () => {
    vi.mocked(checkUserPermission).mockResolvedValueOnce(false)
    mockAdmin({ invoice: SENT_INVOICE })
    expect((await voidInvoice('inv-1', 'Test void')).error).toBe('You do not have permission to void invoices')
  })

  it('requires a reason', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(true)
    mockAdmin({ invoice: SENT_INVOICE })
    expect((await voidInvoice('inv-1', '   ')).error).toBe('Invoice ID and void reason are required')
  })

  it('refuses when paid_amount is above zero', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(true)
    const { updates } = mockAdmin({ invoice: { ...SENT_INVOICE, paid_amount: 50 } })
    const result = await voidInvoice('inv-1', 'Test void')
    expect(result.error).toBe('Cannot void an invoice with payments. Issue a credit note instead.')
    expect(updates).toHaveLength(0)
  })

  it('refuses when an invoice_payments row exists even if paid_amount is zero', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(true)
    const { updates } = mockAdmin({ invoice: SENT_INVOICE, paymentCount: 1 })
    const result = await voidInvoice('inv-1', 'Test void')
    expect(result.error).toBe('Cannot void an invoice with payments. Issue a credit note instead.')
    expect(updates).toHaveLength(0)
  })

  it('refuses a status that cannot move to void', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(true)
    mockAdmin({ invoice: { ...SENT_INVOICE, status: 'written_off' } })
    expect((await voidInvoice('inv-1', 'Test void')).error).toMatch(/cannot be voided/)
  })

  it('voids an unpaid invoice with a conditional update on its status', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(true)
    const { updates } = mockAdmin({ invoice: SENT_INVOICE })
    const result = await voidInvoice('inv-1', 'Duplicate invoice')
    expect(result).toEqual({ success: true })
    const invoiceUpdate = updates.find((u) => u.table === 'invoices')
    expect(invoiceUpdate?.values).toMatchObject({ status: 'void', internal_notes: expect.stringContaining('Reason: Duplicate invoice') })
    expect(invoiceUpdate?.filters).toContainEqual(['status', 'sent'])
  })

  it('reports a concurrent change instead of overwriting it', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(true)
    mockAdmin({ invoice: SENT_INVOICE, voidedRow: null })
    expect((await voidInvoice('inv-1', 'Test void')).error).toMatch(/changed while it was being voided/)
  })

  it('does not need oj_projects manage when nothing is linked', async () => {
    vi.mocked(checkUserPermission).mockImplementation(async (module: string) => module === 'invoices')
    mockAdmin({ invoice: SENT_INVOICE })
    expect((await voidInvoice('inv-1', 'Test void')).success).toBe(true)
  })

  it('needs oj_projects manage when OJ items are linked', async () => {
    vi.mocked(checkUserPermission).mockImplementation(async (module: string) => module === 'invoices')
    mockAdmin({ invoice: SENT_INVOICE, entryCount: 2 })
    expect((await voidInvoice('inv-1', 'Test void')).error).toBe(
      'You do not have permission to manage OJ Projects entries (required for voiding)'
    )
  })

  it('asks for confirmation before unbilling linked OJ items, then reverses them', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(true)
    mockAdmin({ invoice: SENT_INVOICE, entryCount: 1, recurringCount: 1 })
    const first = await voidInvoice('inv-1', 'Wrong vendor')
    expect(first.code).toBe('OJ_LINKED_ITEMS')

    const { updates } = mockAdmin({ invoice: SENT_INVOICE, entryCount: 1, recurringCount: 1 })
    const second = await voidInvoice('inv-1', 'Wrong vendor', { force: true })
    expect(second.success).toBe(true)
    expect(updates.find((u) => u.table === 'oj_entries')?.values).toMatchObject({ status: 'unbilled', invoice_id: null })
    expect(updates.find((u) => u.table === 'oj_recurring_charge_instances')?.values).toMatchObject({ status: 'unbilled', invoice_id: null })
  })
})
