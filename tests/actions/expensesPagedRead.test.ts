import { beforeEach, describe, expect, it, vi } from 'vitest'

// The expense list reads one page at a time on the server, with the filters applied there and
// the receipt count done by the database.

type Row = Record<string, unknown>

const state = vi.hoisted(() => ({
  rows: [] as Row[],
  failOnPage: null as number | null,
  ranges: [] as Array<[number, number]>,
  orders: [] as Array<[string, unknown]>,
  filters: [] as Array<[string, string, string]>,
  selects: [] as Array<[string, unknown]>,
}))

function expensesTable() {
  const builder: Record<string, unknown> = {}
  builder.select = vi.fn((columns: string, options: unknown) => {
    state.selects.push([columns, options])
    return builder
  })
  builder.order = vi.fn((column: string, options: unknown) => {
    state.orders.push([column, options])
    return builder
  })
  builder.gte = vi.fn((column: string, value: string) => {
    state.filters.push(['gte', column, value])
    return builder
  })
  builder.lte = vi.fn((column: string, value: string) => {
    state.filters.push(['lte', column, value])
    return builder
  })
  builder.ilike = vi.fn((column: string, value: string) => {
    state.filters.push(['ilike', column, value])
    return builder
  })
  builder.range = vi.fn(async (from: number, to: number) => {
    state.ranges.push([from, to])
    if (state.failOnPage !== null && state.ranges.length === state.failOnPage) {
      return { data: null, error: { message: 'statement timeout' }, count: null }
    }
    return { data: state.rows.slice(from, to + 1), error: null, count: state.rows.length }
  })
  return builder
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ from: vi.fn(() => expensesTable()) })),
}))
vi.mock('@/lib/supabase/current-user', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user: { id: 'user-1', email: 'a@example.com' }, error: null }),
}))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(true) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { getExpenses } from '@/app/actions/expenses'
import { checkUserPermission } from '@/app/actions/rbac'
import { getCurrentUser } from '@/lib/supabase/current-user'

function makeRows(count: number): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `exp-${String(index).padStart(5, '0')}`,
    expense_date: '2026-09-01',
    company_ref: 'Booker',
    justification: 'Stock',
    amount: '10.00',
    vat_applicable: false,
    vat_amount: '0',
    notes: null,
    created_by: null,
    created_at: '2026-09-01T10:00:00Z',
    updated_at: '2026-09-01T10:00:00Z',
    expense_files: [{ count: index % 2 === 0 ? 2 : 0 }],
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  state.rows = []
  state.failOnPage = null
  state.ranges = []
  state.orders = []
  state.filters = []
  state.selects = []
})

describe('getExpenses', () => {
  it('reads one page with explicit columns, a database file count and the matching total', async () => {
    state.rows = makeRows(2345)

    const result = await getExpenses()

    expect(result.success).toBe(true)
    expect(result.data).toHaveLength(50)
    expect(result.total).toBe(2345)
    expect(result.page).toBe(1)
    expect(result.pageSize).toBe(50)
    expect(result.data?.[0].file_count).toBe(2)
    expect(result.data?.[1].file_count).toBe(0)
    expect(state.ranges).toEqual([[0, 49]])
    expect(state.selects).toHaveLength(1)
    expect(state.selects[0][0]).not.toContain('*')
    expect(state.selects[0][0]).toContain('expense_files(count)')
    expect(state.selects[0][1]).toEqual({ count: 'exact' })
  })

  it('reads the requested page and caps the page size', async () => {
    state.rows = makeRows(500)

    const result = await getExpenses({ page: 3, pageSize: 1000 })

    expect(state.ranges).toEqual([[400, 599]])
    expect(result.data).toHaveLength(100)
    expect(result.pageSize).toBe(200)
  })

  it('orders newest first and then by id, so pages neither overlap nor skip', async () => {
    state.rows = makeRows(10)

    await getExpenses()

    expect(state.orders).toEqual([
      ['expense_date', { ascending: false }],
      ['id', { ascending: false }],
    ])
  })

  it('applies the date and company filters on the server, escaping LIKE wildcards', async () => {
    state.rows = makeRows(10)

    await getExpenses({ dateFrom: '2026-07-01', dateTo: '2026-09-30', companySearch: ' 50%_off ' })

    expect(state.filters).toEqual([
      ['gte', 'expense_date', '2026-07-01'],
      ['lte', 'expense_date', '2026-09-30'],
      ['ilike', 'company_ref', '%50\\%\\_off%'],
    ])
  })

  it('fails with the usual message when the read fails', async () => {
    state.rows = makeRows(10)
    state.failOnPage = 1

    const result = await getExpenses()

    expect(result).toEqual({ success: false, error: 'Failed to fetch expenses' })
  })

  it('looks the user up once and passes the id to the permission check', async () => {
    await getExpenses()

    expect(vi.mocked(getCurrentUser)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(checkUserPermission)).toHaveBeenCalledWith('expenses', 'view', 'user-1')
  })

  it('refuses a signed-out caller as before, without reading', async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce({ user: null, error: null })

    const result = await getExpenses()

    expect(result).toEqual({ success: false, error: 'Insufficient permissions' })
    expect(state.ranges).toEqual([])
  })
})
