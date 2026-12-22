import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { checkUserPermission } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { updateEntry } from '@/app/actions/oj-projects/entries'
import { argsOf, createRecordingSupabase, type RecordedQuery } from '../mocks/recordingSupabase'

const ENTRY = '550e8400-e29b-41d4-a716-446655440010'
const VENDOR = '550e8400-e29b-41d4-a716-446655440000'
const OTHER_VENDOR = '550e8400-e29b-41d4-a716-446655440001'
const PROJECT = '550e8400-e29b-41d4-a716-446655440200'
const INVOICE = '550e8400-e29b-41d4-a716-446655440300'

const isUpdate = (query: RecordedQuery) => argsOf(query, 'update').length > 0

function arrange(existing: Record<string, unknown>, invoiceStatus = 'draft') {
  const db = createRecordingSupabase({
    tables: {
      oj_entries: (query) =>
        isUpdate(query)
          ? { data: { id: ENTRY, project_id: PROJECT, ...argsOf(query, 'update')[0][0] as object }, error: null }
          : { data: { id: ENTRY, entry_type: 'time', vendor_id: VENDOR, start_at: null, end_at: null, updated_at: '2026-10-10T10:00:00.000Z', ...existing }, error: null },
      oj_projects: () => ({ data: { id: PROJECT, vendor_id: VENDOR, status: 'active', is_retainer: false }, error: null }),
      oj_vendor_billing_settings: () => ({ data: { hourly_rate_ex_vat: 90, vat_rate: 0, mileage_rate: 0.6 }, error: null }),
    },
  })
  ;(createClient as unknown as Mock).mockResolvedValue({
    ...db.client,
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'u1', email: 'u@example.com' } } }) },
  })
  const admin = createRecordingSupabase({
    tables: {
      invoices: () => ({ data: { id: INVOICE, invoice_number: 'INV-1', vendor_id: VENDOR, status: invoiceStatus }, error: null }),
      invoice_payments: () => ({ count: 0, error: null }),
    },
  })
  ;(createAdminClient as unknown as Mock).mockReturnValue(admin.client)
  return db
}

function form(overrides: Record<string, string> = {}) {
  const fd = new FormData()
  const values: Record<string, string> = {
    id: ENTRY,
    entry_type: 'time',
    vendor_id: VENDOR,
    project_id: PROJECT,
    entry_date: '2026-10-10',
    duration_minutes: '60',
    billable: 'true',
    ...overrides,
  }
  for (const [key, value] of Object.entries(values)) fd.set(key, value)
  return fd
}

const updatePayload = (db: ReturnType<typeof createRecordingSupabase>) => {
  const query = db.queries.find((q) => q.table === 'oj_entries' && isUpdate(q))
  return query ? (argsOf(query, 'update')[0][0] as Record<string, unknown>) : null
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(checkUserPermission as unknown as Mock).mockResolvedValue(true)
})

const snapshots = { status: 'unbilled', hourly_rate_ex_vat_snapshot: 60, vat_rate_snapshot: 20, mileage_rate_snapshot: null, invoice_id: null }

describe('editing an OJ entry', () => {
  it('keeps the rates the entry was logged at', async () => {
    const db = arrange(snapshots)
    await updateEntry(form({ description: 'Typo fixed' }))
    expect(updatePayload(db)).toMatchObject({ hourly_rate_ex_vat_snapshot: 60, vat_rate_snapshot: 20 })
  })

  it('takes the client’s current rates when asked to reprice', async () => {
    const db = arrange(snapshots)
    await updateEntry(form({ reprice: 'true' }))
    expect(updatePayload(db)).toMatchObject({ hourly_rate_ex_vat_snapshot: 90, vat_rate_snapshot: 0 })
  })

  it('guards the write on the status and last change it read', async () => {
    const db = arrange(snapshots)
    await updateEntry(form())
    const query = db.queries.find((q) => q.table === 'oj_entries' && isUpdate(q))!
    expect(argsOf(query, 'eq')).toEqual(expect.arrayContaining([
      ['id', ENTRY],
      ['status', 'unbilled'],
      ['updated_at', '2026-10-10T10:00:00.000Z'],
    ]))
  })

  it('refuses to move an invoiced entry to another client', async () => {
    const db = arrange({ ...snapshots, status: 'billed', invoice_id: INVOICE })
    const result = await updateEntry(form({ vendor_id: OTHER_VENDOR }))
    expect(result).toEqual({ error: expect.stringContaining('cannot be moved to another client') })
    expect(updatePayload(db)).toBeNull()
  })

  it('asks for confirmation before voiding a sent invoice', async () => {
    const db = arrange({ ...snapshots, status: 'billed', invoice_id: INVOICE }, 'sent')
    const result = await updateEntry(form())
    expect(result).toMatchObject({ code: 'INVOICE_REPLACEMENT_CONFIRMATION_REQUIRED', invoiceNumber: 'INV-1' })
    expect(updatePayload(db)).toBeNull()
  })

  it('refuses more than 24 hours in one entry', async () => {
    arrange(snapshots)
    const result = await updateEntry(form({ duration_minutes: String(24 * 60 + 1) }))
    expect(result).toEqual({ error: 'Duration cannot be more than 24 hours for one entry' })
  })
})

describe('revising a draft invoice after an entry edit', () => {
  function arrangeDraft(rpcAnswer: unknown) {
    const db = arrange({ ...snapshots, status: 'billed', invoice_id: INVOICE }, 'draft')
    const invoiceRow = {
      id: INVOICE,
      invoice_number: 'INV-1',
      vendor_id: VENDOR,
      status: 'draft',
      invoice_date: '2026-11-02',
      due_date: '2026-11-09',
      reference: 'OJ Projects 2026-10',
      total_amount: 72,
      notes: '',
      internal_notes: '',
      invoice_discount_percentage: 0,
    }
    const linkedEntry = {
      id: ENTRY,
      entry_type: 'time',
      entry_date: '2026-10-10',
      project_id: PROJECT,
      duration_minutes_rounded: 60,
      miles: null,
      hourly_rate_ex_vat_snapshot: 60,
      vat_rate_snapshot: 20,
      mileage_rate_snapshot: null,
      amount_ex_vat_snapshot: null,
      billable: true,
      description: null,
      work_type_name_snapshot: null,
      project: { project_code: 'P1', project_name: 'Project' },
      work_type: null,
    }
    const admin = createRecordingSupabase({
      tables: {
        invoices: () => ({ data: invoiceRow, error: null }),
        invoice_payments: () => ({ count: 0, error: null }),
        oj_entries: (query) => (isUpdate(query) ? { data: null, error: null } : { data: [linkedEntry], error: null }),
        oj_recurring_charge_instances: () => ({ data: [], error: null }),
        oj_vendor_billing_settings: () => ({ data: { hourly_rate_ex_vat: 60, vat_rate: 20, mileage_rate: 0.55 }, error: null }),
      },
      rpc: () => rpcAnswer,
    })
    ;(createAdminClient as unknown as Mock).mockReturnValue(admin.client)
    return { db, admin }
  }

  it('does it in one transaction', async () => {
    const { admin } = arrangeDraft({ data: { id: INVOICE, invoice_number: 'INV-1', total_amount: 72 }, error: null })

    const result = await updateEntry(form({ description: 'Edited' }))

    expect(result).toMatchObject({ success: true, invoiceRevision: { mode: 'updated', invoice_number: 'INV-1' } })
    expect(admin.rpc).toHaveBeenCalledWith('revise_oj_draft_invoice_transaction', expect.objectContaining({ p_invoice_id: INVOICE }))
    expect(admin.queries.some((q) => q.table === 'invoice_line_items')).toBe(false)
  })

  it('falls back to the step-by-step writes until the function is deployed', async () => {
    const { admin } = arrangeDraft({ data: null, error: { code: 'PGRST202', message: 'not found' } })

    const result = await updateEntry(form({ description: 'Edited' }))

    expect(result).toMatchObject({ success: true, invoiceRevision: { mode: 'updated' } })
    expect(admin.queries.some((q) => q.table === 'invoice_line_items')).toBe(true)
  })
})
