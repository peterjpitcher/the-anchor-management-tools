import { beforeEach, describe, expect, it, vi } from 'vitest'

// updateExpense must not report success when nothing was saved, money must fit numeric(10,2) to
// the penny, and a receipt's row goes before its stored file.

const state = vi.hoisted(() => ({
  calls: [] as string[],
  updateResult: { data: { id: 'x' } as { id: string } | null, error: null as { message: string } | null },
  fileRow: { id: 'f', storage_path: 'exp/f.jpg', expense_id: 'exp' } as Record<string, string> | null,
  insertPayload: null as Record<string, unknown> | null,
}))

function table(name: string) {
  const builder: Record<string, unknown> = {}
  builder.select = vi.fn(() => builder)
  builder.eq = vi.fn(() => builder)
  builder.update = vi.fn(() => {
    state.calls.push(`update:${name}`)
    return builder
  })
  builder.insert = vi.fn((payload: Record<string, unknown>) => {
    state.insertPayload = payload
    return builder
  })
  builder.delete = vi.fn(() => {
    state.calls.push(`delete:${name}`)
    return { eq: vi.fn(async () => ({ error: null })) }
  })
  builder.maybeSingle = vi.fn(async () => state.updateResult)
  builder.single = vi.fn(async () =>
    name === 'expense_files' ? { data: state.fileRow, error: null } : { data: { id: 'new-id' }, error: null }
  )
  return builder
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: vi.fn((name: string) => table(name)),
    storage: {
      from: vi.fn(() => ({
        remove: vi.fn(async () => {
          state.calls.push('storage:remove')
          return { error: null }
        }),
      })),
    },
  })),
}))
vi.mock('@/lib/supabase/current-user', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user: { id: 'user-1', email: 'a@example.com' }, error: null }),
}))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(true) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { createExpense, deleteExpenseFile, updateExpense } from '@/app/actions/expenses'

const ID = '33333333-3333-4333-8333-333333333333'
const BASE = {
  expense_date: '2026-12-01',
  company_ref: 'Costco',
  justification: 'Stock',
  amount: 12.5,
  vat_applicable: true,
  vat_amount: 2.08,
  notes: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  state.calls = []
  state.updateResult = { data: { id: ID }, error: null }
  state.fileRow = { id: ID, storage_path: `exp/${ID}.jpg`, expense_id: 'exp' }
  state.insertPayload = null
})

describe('updateExpense', () => {
  it('refuses an id that is not a UUID before touching the database', async () => {
    const result = await updateExpense({ ...BASE, id: 'not-a-uuid' })
    expect(result).toEqual({ error: 'Invalid expense ID' })
    expect(state.calls).toEqual([])
  })

  it('reports a missing expense instead of success when no row was updated', async () => {
    state.updateResult = { data: null, error: null }
    const result = await updateExpense({ ...BASE, id: ID })
    expect(result).toEqual({ error: 'Expense not found' })
  })

  it('succeeds when the row was updated', async () => {
    const result = await updateExpense({ ...BASE, id: ID })
    expect(result).toEqual({ success: true })
  })
})

describe('expense amounts', () => {
  it('refuses more than two decimal places', async () => {
    const result = await createExpense({ ...BASE, amount: 12.505 })
    expect(result.error).toBe('Amount can have at most 2 decimal places')
  })

  it('refuses an amount too large for numeric(10,2)', async () => {
    const result = await createExpense({ ...BASE, amount: 100_000_000 })
    expect(result.error).toBe('Amount is too large')
  })

  it('accepts pennies that float arithmetic cannot represent exactly', async () => {
    const result = await createExpense({ ...BASE, amount: 0.1 + 0.2, vat_amount: 0.07 })
    expect(result.success).toBe(true)
    expect(state.insertPayload).toEqual(expect.objectContaining({ vat_amount: 0.07 }))
  })
})

describe('deleteExpenseFile', () => {
  it('deletes the row before the stored file', async () => {
    const result = await deleteExpenseFile(ID)
    expect(result).toEqual({ success: true })
    expect(state.calls).toEqual(['delete:expense_files', 'storage:remove'])
  })

  it('refuses an id that is not a UUID', async () => {
    expect(await deleteExpenseFile('../etc')).toEqual({ error: 'Invalid file ID' })
    expect(state.calls).toEqual([])
  })
})
