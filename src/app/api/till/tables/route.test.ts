import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * GET /api/till/tables (OJ-EPOS, spec part 2 section 15.5). The real key guard runs with both
 * tables behind one fake admin client, so a key holding only the '*' wildcard is proved refused.
 */

type Result = { data: unknown; error: unknown; count?: number }
type KeyRow = { id: string; name: string; permissions: string[]; rate_limit: number; is_active: boolean; expires_at: string | null }

const state = vi.hoisted(() => ({
  keyRows: [] as KeyRow[],
  reads: [] as string[],
  respond: (() => ({ data: null, error: null })) as (table: string) => Result,
}))

function chain(table: string) {
  const c: Record<string, unknown> = {}
  let action = 'select'
  for (const method of ['insert', 'update', 'upsert', 'delete']) {
    c[method] = () => {
      action = method
      return c
    }
  }
  for (const method of ['select', 'eq', 'is', 'in', 'order', 'range', 'limit', 'gte', 'lt', 'filter']) {
    c[method] = () => c
  }
  const settle = () => {
    if (!['api_keys', 'api_usage'].includes(table)) state.reads.push(table)
    if (table === 'api_keys') {
      return Promise.resolve(action === 'update' ? { data: { id: 'key-1' }, error: null } : { data: state.keyRows, error: null })
    }
    if (table === 'api_usage') return Promise.resolve({ data: null, error: null, count: 0 })
    return Promise.resolve(state.respond(table))
  }
  c.single = settle
  c.maybeSingle = settle
  c.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) => settle().then(resolve, reject)
  return c
}

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => undefined }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (table: string) => chain(table) }) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { logger } from '@/lib/logger'
import { GET } from '@/app/api/till/tables/route'

const TILL_KEY: KeyRow = {
  id: 'key-1',
  name: 'Till',
  permissions: ['read:till_tables'],
  rate_limit: 5000,
  is_active: true,
  expires_at: null,
}

// Every id and name is made up.
const AREA_BAR = 'aa000000-0000-4000-8000-000000000005'
const AREA_EMPTY_NAME = 'aa000000-0000-4000-8000-000000000006'
const areas = [
  { id: AREA_BAR, name: 'Bar' },
  { id: AREA_EMPTY_NAME, name: '  ' },
]
const tableRows = [
  { id: '9d3a0000-0000-4000-8000-000000000002', table_number: '10', name: null, capacity: 2, area: 'Legacy text', area_id: null, is_active: true },
  { id: '9d3a0000-0000-4000-8000-000000000001', table_number: '2', name: 'Window', capacity: 4, area: 'Old', area_id: AREA_BAR, is_active: true },
  { id: '9d3a0000-0000-4000-8000-000000000003', table_number: '3', name: null, capacity: null, area: null, area_id: null, is_active: false },
  { id: '9d3a0000-0000-4000-8000-000000000004', table_number: '4', name: null, capacity: 6, area: 'Garden', area_id: AREA_EMPTY_NAME, is_active: null },
]

function respondWith(handlers: Partial<Record<'tables' | 'table_areas', Result>>) {
  state.respond = (table) => handlers[table as 'tables' | 'table_areas'] ?? { data: null, error: null }
}

const request = () => new NextRequest('https://management.example.com/api/till/tables', { headers: { 'x-api-key': 'secret' } })

beforeEach(() => {
  vi.clearAllMocks()
  state.keyRows = [TILL_KEY]
  state.reads = []
  respondWith({ tables: { data: tableRows, error: null }, table_areas: { data: areas, error: null } })
})

describe('the guard on GET /api/till/tables', () => {
  it('refuses a key holding only the wildcard, before any read', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['*'] }]
    const response = await GET(request())
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ success: false, error: { code: 'FORBIDDEN' } })
    expect(state.reads).toEqual([])
  })

  it('refuses a sibling till scope', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['read:till_staff', 'read:till_trading_days', 'till:foh'] }]
    expect((await GET(request())).status).toBe(403)
  })

  it('refuses a request with no valid key', async () => {
    state.keyRows = []
    expect((await GET(request())).status).toBe(401)
  })
})

describe('GET /api/till/tables', () => {
  it('returns every table in the spec 15.5 shape, uncached', async () => {
    const response = await GET(request())

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json()
    expect(body.success).toBe(true)
    expect(typeof body.data.generated_at).toBe('string')
    expect(body.data.tables).toEqual([
      { id: tableRows[1].id, table_number: '2', name: 'Window', capacity: 4, area_id: AREA_BAR, area_name: 'Bar', is_active: true },
      { id: tableRows[2].id, table_number: '3', name: null, capacity: null, area_id: null, area_name: null, is_active: false },
      { id: tableRows[3].id, table_number: '4', name: null, capacity: 6, area_id: AREA_EMPTY_NAME, area_name: 'Garden', is_active: true },
      { id: tableRows[0].id, table_number: '10', name: null, capacity: 2, area_id: null, area_name: 'Legacy text', is_active: true },
    ])
    expect(Object.keys(body.data.tables[0]).sort()).toEqual(
      ['area_id', 'area_name', 'capacity', 'id', 'is_active', 'name', 'table_number'],
    )
  })

  it('area_name comes from table_areas, then the legacy text, else null', async () => {
    const body = await (await GET(request())).json()
    const byNumber = Object.fromEntries(body.data.tables.map((t: { table_number: string; area_name: string | null }) => [t.table_number, t.area_name]))
    expect(byNumber).toEqual({ '2': 'Bar', '3': null, '4': 'Garden', '10': 'Legacy text' })
  })

  it('returns inactive tables with is_active false', async () => {
    const body = await (await GET(request())).json()
    expect(body.data.tables.find((t: { table_number: string }) => t.table_number === '3').is_active).toBe(false)
  })

  it('returns an empty list when there are no tables', async () => {
    respondWith({ tables: { data: [], error: null }, table_areas: { data: [], error: null } })
    const body = await (await GET(request())).json()
    expect(body.data.tables).toEqual([])
  })

  it.each(['tables', 'table_areas'] as const)('a failed read of %s is a 500 with no partial list', async (failing) => {
    respondWith({
      tables: failing === 'tables' ? { data: null, error: { code: '57014', message: 'timeout' } } : { data: tableRows, error: null },
      table_areas: failing === 'table_areas' ? { data: null, error: { code: '57014', message: 'timeout' } } : { data: areas, error: null },
    })
    const response = await GET(request())
    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toMatchObject({ success: false, error: { code: 'INTERNAL_ERROR' } })
    expect(body.data).toBeUndefined()
    expect(logger.error).toHaveBeenCalledTimes(1)
  })
})
