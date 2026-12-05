import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * The key guard on GET /api/till/trading-days, run for real over a fake admin client. The route's
 * own behaviour is covered in route.test.ts with the guard stubbed; this file proves what the
 * guard refuses: a key holding only the '*' wildcard, a key holding another till scope, and no
 * key at all, each before any hours or targets are read (owner decision, 5 December 2026).
 */

type Result = { data: unknown; error: unknown; count?: number }
type KeyRow = {
  id: string
  name: string
  permissions: string[]
  rate_limit: number
  is_active: boolean
  expires_at: string | null
}

const state = vi.hoisted(() => ({
  keyRows: [] as KeyRow[],
  reads: [] as string[],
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
  for (const method of ['select', 'eq', 'is', 'in', 'order', 'range', 'limit', 'gte', 'lte', 'lt', 'filter']) {
    c[method] = () => c
  }
  const settle = (): Promise<Result> => {
    if (!['api_keys', 'api_usage'].includes(table)) state.reads.push(table)
    if (table === 'api_keys') {
      return Promise.resolve(
        action === 'update' ? { data: { id: 'key-1' }, error: null } : { data: state.keyRows, error: null },
      )
    }
    if (table === 'api_usage') return Promise.resolve({ data: null, error: null, count: 0 })
    return Promise.resolve({ data: null, error: null })
  }
  c.single = settle
  c.maybeSingle = settle
  c.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) =>
    settle().then(resolve, reject)
  return c
}

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ getAll: () => [], set: () => undefined }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: (table: string) => chain(table) }),
}))
vi.mock('@/lib/business-hours/day-hours', () => ({
  loadDayHours: vi.fn(async () => {
    state.reads.push('day-hours')
    return new Map()
  }),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { GET } from '@/app/api/till/trading-days/route'

// Every id and name is made up.
const TILL_KEY: KeyRow = {
  id: 'key-1',
  name: 'Till',
  permissions: ['read:till_trading_days'],
  rate_limit: 5000,
  is_active: true,
  expires_at: null,
}

const request = () =>
  new NextRequest('https://management.example.com/api/till/trading-days?from=2026-12-01&to=2026-12-01', {
    headers: { 'x-api-key': 'secret' },
  })

beforeEach(() => {
  vi.clearAllMocks()
  state.keyRows = [TILL_KEY]
  state.reads = []
})

describe('the guard on GET /api/till/trading-days', () => {
  it('refuses a key holding only the wildcard, before any read', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['*'] }]
    const response = await GET(request())
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ success: false, error: { code: 'FORBIDDEN' } })
    expect(state.reads).toEqual([])
  })

  it('refuses a sibling till scope, before any read', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['read:till_staff', 'read:till_tables', 'till:foh'] }]
    expect((await GET(request())).status).toBe(403)
    expect(state.reads).toEqual([])
  })

  it('refuses a request with no valid key', async () => {
    state.keyRows = []
    expect((await GET(request())).status).toBe(401)
    expect(state.reads).toEqual([])
  })

  it('lets a key holding the scope by name through to the reads', async () => {
    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(state.reads).toContain('day-hours')
  })
})
