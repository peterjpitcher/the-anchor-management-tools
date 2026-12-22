import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  insertPayload: null as Record<string, unknown> | null,
  insertError: null as { message: string } | null,
  collections: [] as Array<Record<string, unknown>>,
  ranges: [] as Array<[number, number]>,
}))

function collectionsTable() {
  const builder: Record<string, unknown> = {}
  builder.select = vi.fn(() => builder)
  builder.order = vi.fn(() => builder)
  builder.gte = vi.fn(() => builder)
  builder.lte = vi.fn(() => builder)
  builder.insert = vi.fn((payload: Record<string, unknown>) => {
    state.insertPayload = payload
    return builder
  })
  builder.single = vi.fn(async () =>
    state.insertError
      ? { data: null, error: state.insertError }
      : { data: { id: 'c-1', ...state.insertPayload }, error: null },
  )
  builder.range = vi.fn(async (from: number, to: number) => {
    state.ranges.push([from, to])
    return { data: state.collections.slice(from, to + 1), error: null }
  })
  return builder
}

function returnsTable() {
  const builder: Record<string, unknown> = {}
  builder.select = vi.fn(() => builder)
  builder.eq = vi.fn(() => builder)
  builder.maybeSingle = vi.fn(async () => ({ data: null, error: null }))
  return builder
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: vi.fn((name: string) => (name === 'mgd_returns' ? returnsTable() : collectionsTable())),
  })),
}))
vi.mock('@/lib/supabase/current-user', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user: { id: 'user-1' }, error: null }),
}))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(true) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/dateUtils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/dateUtils')>()
  return { ...actual, getTodayIsoDate: () => '2026-12-19' }
})

import { createCollection, getCollections, getMgdInsights } from '@/app/actions/mgd'

const VALID = { collection_date: '2026-12-18', net_take: 120.5, vat_on_supplier: 10, notes: null }

beforeEach(() => {
  vi.clearAllMocks()
  state.insertPayload = null
  state.insertError = null
  state.collections = []
  state.ranges = []
})

describe('createCollection validation', () => {
  it('records who created the collection', async () => {
    const result = await createCollection(VALID)
    expect('success' in result && result.success).toBe(true)
    expect(state.insertPayload).toEqual(expect.objectContaining({ created_by: 'user-1', net_take: 120.5 }))
  })

  it('shows plain wording when the database refuses a write to a submitted or paid return', async () => {
    state.insertError = {
      message: 'MGD_RETURN_LOCKED: the MGD return for 2026-11-01 to 2027-01-31 is submitted; reopen it before changing its collections.',
    }
    const result = await createCollection(VALID)
    expect(result).toEqual({
      error: 'That MGD return has been submitted or paid, so its collections cannot be changed. Reopen the return first.',
    })
  })

  it('passes any other database error through unchanged', async () => {
    state.insertError = { message: 'connection reset' }
    expect(await createCollection(VALID)).toEqual({ error: 'connection reset' })
  })

  it('refuses a collection dated in the future', async () => {
    const result = await createCollection({ ...VALID, collection_date: '2026-12-20' })
    expect(result).toEqual({ error: 'Collection date cannot be in the future' })
    expect(state.insertPayload).toBeNull()
  })

  it('refuses a date that does not exist', async () => {
    const result = await createCollection({ ...VALID, collection_date: '2026-02-30' })
    expect('error' in result && result.error).toContain('not a real date')
  })

  it('refuses a missing net take rather than saving £0', async () => {
    const result = await createCollection({ ...VALID, net_take: undefined as unknown as number })
    expect(result).toEqual({ error: 'Net take is required' })
    expect(state.insertPayload).toBeNull()
  })

  it('refuses more than two decimal places and over-long notes', async () => {
    expect(await createCollection({ ...VALID, net_take: 1.005 })).toEqual({
      error: 'Net take can have at most 2 decimal places',
    })
    const longNotes = await createCollection({ ...VALID, notes: 'x'.repeat(2001) })
    expect('error' in longNotes && longNotes.error).toContain('Notes can be at most 2000 characters')
  })
})

describe('MGD reads', () => {
  function rows(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      id: `c-${String(index).padStart(5, '0')}`,
      collection_date: index % 2 === 0 ? '2026-01-15' : '2026-03-10',
      net_take: 10,
      mgd_amount: 2,
      vat_on_supplier: 1,
    }))
  }

  it('reads every collection, past the 1,000-row page', async () => {
    state.collections = rows(1001)
    const result = await getCollections()
    expect('success' in result && result.data).toHaveLength(1001)
    expect(state.ranges).toEqual([[0, 999], [1000, 1999]])
  })

  it('gives the bars for every granularity from one read', async () => {
    state.collections = rows(4)
    const result = await getMgdInsights('quarterly')
    if (!('success' in result) || !result.data) throw new Error('expected data')

    // 15 January belongs to the Nov 2025 to Jan 2026 MGD quarter; 10 March to Feb to Apr 2026.
    expect(result.data.barsByGranularity.quarterly.map((bar) => bar.periodStart)).toEqual(['2025-11-01', '2026-02-01'])
    expect(result.data.barsByGranularity.annually).toEqual([
      expect.objectContaining({ periodStart: '2026-01-01', netTake: 40, mgdAmount: 8 }),
    ])
    expect(result.data.barsByGranularity.all).toEqual(result.data.barsByGranularity.quarterly)
    expect(result.data.totals).toEqual({ totalNetTake: 40, totalMgd: 8, totalVatOnSupplier: 4 })
    expect(state.ranges).toHaveLength(1)
  })
})
