import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { YearlyComparison } from '@/types/cashing-up'

const state = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  cashupView: true,
  mgdView: true,
  mgdResult: null as unknown,
  comparison: null as unknown,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ order: () => ({ limit: () => ({ maybeSingle: async () => ({ data: { id: 'site-1', name: 'The Anchor' }, error: null }) }) }) }) }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: async () => ({ user: state.user }) }))
vi.mock('@/services/permission', () => ({
  PermissionService: { checkUserPermission: vi.fn(async () => state.cashupView) },
}))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn(async () => state.mgdView) }))
vi.mock('@/app/actions/mgd', () => ({ getMgdYearlyTotals: vi.fn(async () => state.mgdResult) }))
vi.mock('@/services/cashing-up.service', () => ({
  CashingUpService: { getYearlyComparison: vi.fn(async () => state.comparison) },
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/services/audit', () => ({ AuditService: {} }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { getYearOnYearAction } from '@/app/actions/cashing-up'
import { getMgdYearlyTotals } from '@/app/actions/mgd'

const window = (takings: number) => ({
  takings, drinks: 0, food: 0, other: 0, unsplit: takings, sessionDays: 1, avgDaily: takings,
  periodStart: '2026-01-01', periodEnd: '2026-12-31',
})

beforeEach(() => {
  state.user = { id: 'user-1' }
  state.cashupView = true
  state.mgdView = true
  state.comparison = {
    years: [{ year: 2026, fullYear: window(100), sameDates: window(100) }],
    lastSessionDate: '2026-03-02',
    currentYear: 2026,
  } satisfies YearlyComparison
  state.mgdResult = {
    success: true,
    visible: true,
    data: [{ year: 2026, fullYear: { netTake: 40, duty: 8 }, sameDates: { netTake: 30, duty: 6 } }],
  }
  vi.mocked(getMgdYearlyTotals).mockClear()
})

describe('getYearOnYearAction', () => {
  it('leaves machine figures out entirely without mgd view, and never reads them', async () => {
    state.mgdView = false

    const result = await getYearOnYearAction()

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.mgdVisible).toBe(false)
    expect(JSON.stringify(result.data)).not.toMatch(/"mgd"|netTake|duty/)
    expect(result.data.years[0]).not.toHaveProperty('mgd')
    expect(getMgdYearlyTotals).not.toHaveBeenCalled()
  })

  it('adds machine net take and duty per year, same cut-off date, with mgd view', async () => {
    const result = await getYearOnYearAction()

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.mgdVisible).toBe(true)
    expect(result.data.years[0].mgd).toEqual({
      fullYear: { netTake: 40, duty: 8 },
      sameDates: { netTake: 30, duty: 6 },
    })
    expect(getMgdYearlyTotals).toHaveBeenCalledWith('03-02')
  })

  it('treats a year with no collections as zero machine take', async () => {
    state.mgdResult = { success: true, visible: true, data: [] }

    const result = await getYearOnYearAction()

    expect(result.success && result.data.years[0].mgd?.fullYear).toEqual({ netTake: 0, duty: 0 })
  })

  it('hides machine figures when the machine read reports no access', async () => {
    state.mgdResult = { success: true, visible: false }

    const result = await getYearOnYearAction()

    expect(result.success && result.data.mgdVisible).toBe(false)
    expect(result.success && result.data.years[0]).not.toHaveProperty('mgd')
  })

  it('fails visibly when the machine read fails, rather than hiding it', async () => {
    state.mgdResult = { error: 'Failed to fetch MGD collections' }

    expect(await getYearOnYearAction()).toEqual({ success: false, error: 'Failed to load year on year data' })
  })

  it('refuses without cash-up view or when signed out', async () => {
    state.cashupView = false
    expect(await getYearOnYearAction()).toEqual({ success: false, error: 'Forbidden' })

    state.user = null
    expect(await getYearOnYearAction()).toEqual({ success: false, error: 'Unauthorized' })
  })
})
