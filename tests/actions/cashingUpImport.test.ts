import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  permissions: {} as Record<string, boolean>,
  upserts: [] as Array<{ status?: string; sessionDate: string }>,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
    from: () => ({
      select: () => ({
        order: async () => ({ data: [{ id: 'site-a', name: 'The Anchor' }, { id: 'site-b', name: 'Other' }], error: null }),
      }),
    }),
  })),
}))
vi.mock('@/services/permission', () => ({
  PermissionService: { checkUserPermission: vi.fn(async (_m: string, action: string) => state.permissions[action] ?? false) },
}))
vi.mock('@/services/cashing-up.service', () => ({
  CashingUpService: {
    upsertSession: vi.fn(async (_db: unknown, dto: { status?: string; sessionDate: string }) => {
      state.upserts.push(dto)
      return { id: 'session-1' }
    }),
  },
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { importCashupHistoryAction, type ImportRow } from '@/app/actions/cashing-up-import'
import { logAuditEvent } from '@/app/actions/audit'
import { revalidatePath } from 'next/cache'

const row = (patch: Partial<ImportRow> = {}): ImportRow => ({ date: '2026-03-04', cashCounted: 100, card: 50, stripe: 0, ...patch })

beforeEach(() => {
  vi.clearAllMocks()
  state.permissions = { create: true, approve: false }
  state.upserts = []
})

describe('importCashupHistoryAction', () => {
  it('imports as submitted when the caller cannot approve', async () => {
    const result = await importCashupHistoryAction([row()])
    expect(result.summary).toEqual({ total: 1, succeeded: 1, failed: 0 })
    expect(state.upserts[0]?.status).toBe('submitted')
    expect(revalidatePath).toHaveBeenCalledWith('/cashing-up')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'import', resource_type: 'cashup_session' }))
  })

  it('imports as approved when the caller can approve', async () => {
    state.permissions.approve = true
    await importCashupHistoryAction([row()])
    expect(state.upserts[0]?.status).toBe('approved')
  })

  it('reads a UK date day first and refuses a US-style one', async () => {
    const result = await importCashupHistoryAction([row({ date: '03/04/2026' }), row({ date: '12/25/2026' })])
    expect(state.upserts.map((dto) => dto.sessionDate)).toEqual(['2026-04-03'])
    expect(result.summary.failed).toBe(1)
    expect(result.errors[0]).toContain('Invalid date')
  })

  it('refuses a non-finite amount', async () => {
    const result = await importCashupHistoryAction([row({ card: Number.NaN })])
    expect(result.summary.failed).toBe(1)
    expect(state.upserts).toHaveLength(0)
  })

  it('refuses more than 100 rows in one call', async () => {
    const result = await importCashupHistoryAction(Array.from({ length: 101 }, () => row()))
    expect(result.success).toBe(false)
    expect(state.upserts).toHaveLength(0)
  })

  it('needs create permission', async () => {
    state.permissions.create = false
    const result = await importCashupHistoryAction([row()])
    expect(result).toMatchObject({ success: false, errors: ['Forbidden'] })
  })
})
