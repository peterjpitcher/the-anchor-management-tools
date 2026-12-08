// Cashing Up, Performance: live takings from the new till (OJ-EPOS). The page shows the figures,
// the rehearsal and practice banners, and a plain error when the till cannot be read, never a
// row of zeros. Figures are made up.
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TillPerformanceResult, TillPerformanceView } from '@/lib/till/performance'

const state = vi.hoisted(() => ({ granted: true }))
const { getTillPerformance, refresh } = vi.hoisted(() => ({
  getTillPerformance: vi.fn<() => Promise<TillPerformanceResult>>(),
  refresh: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`NEXT_REDIRECT ${path}`)
  }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh }),
  usePathname: () => '/cashing-up/performance',
}))
vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(async () => state.granted),
  getUserPermissions: vi.fn(async () => ({ success: true, data: [] })),
}))
vi.mock('@/lib/till/performance', () => ({ getTillPerformance }))

import CashingUpPerformancePage from '@/app/(authenticated)/cashing-up/performance/page'
import { PERFORMANCE_REFRESH_MS, PerformanceRefresher } from '@/app/(authenticated)/cashing-up/performance/_components/PerformanceRefresher'
import { TILL_UNREACHABLE_MESSAGE } from '@/app/(authenticated)/cashing-up/performance/_components/PerformanceView'

function view(overrides: Partial<TillPerformanceView> = {}): TillPerformanceView {
  return {
    today: '2026-07-14',
    hours: { opens: '12:00', closes: '22:00' },
    todayFigures: { takings: 45_050, target: 120_000, toGo: 74_950, percent: 38, daysWithoutTarget: 0 },
    byHour: [{ label: '12:00', value: 45_050 }],
    past7: { total: 610_000, points: [{ label: '8 Jul', value: 90_000 }] },
    weekToDate: { takings: 160_000, target: 300_000, toGo: 140_000, percent: 53, daysWithoutTarget: 1, points: [{ label: 'Mon', value: 115_000 }] },
    past30: { total: 2_400_000, points: [{ label: 'WC 15 Jun', value: 580_000 }] },
    monthToDate: { takings: 900_000, target: null, toGo: null, percent: null, daysWithoutTarget: 0, points: [] },
    targetsSyncedAt: '2026-07-14T21:05:00Z',
    targetsHandLoaded: false,
    practiceTargets: false,
    rehearsal: false,
    ...overrides,
  }
}

beforeEach(() => {
  state.granted = true
  getTillPerformance.mockReset()
  refresh.mockReset()
})

describe('CashingUpPerformancePage', () => {
  it('sends a user without cashing_up view away before reading the till', async () => {
    state.granted = false
    await expect(CashingUpPerformancePage()).rejects.toThrow('NEXT_REDIRECT /unauthorized')
    expect(getTillPerformance).not.toHaveBeenCalled()
  })

  it('shows each card with its takings and target words', async () => {
    getTillPerformance.mockResolvedValue({ ok: true, view: view() })
    render(await CashingUpPerformancePage())

    expect(screen.getByText("Today's takings")).toBeTruthy()
    expect(screen.getByText('Tuesday 14 July')).toBeTruthy()
    expect(screen.getByText('£450.50')).toBeTruthy()
    expect(screen.getByText('£749.50 to go to the £1,200.00 target')).toBeTruthy()
    expect(screen.getByText('Open 12:00 to 22:00')).toBeTruthy()
    expect(screen.getByText('38%')).toBeTruthy()

    expect(screen.getByText('Week to date')).toBeTruthy()
    expect(screen.getByText('£1,600.00')).toBeTruthy()
    expect(screen.getByText('£1,400.00 to go to the £3,000.00 target (1 day has no target)')).toBeTruthy()

    expect(screen.getByText('Month to date')).toBeTruthy()
    expect(screen.getByText('£9,000.00')).toBeTruthy()
    expect(screen.getByText('No target set')).toBeTruthy()

    expect(screen.getByText('Past 7 days')).toBeTruthy()
    expect(screen.getByText('£6,100.00')).toBeTruthy()
    expect(screen.getByText('Past 30 days')).toBeTruthy()
    expect(screen.getByText('£24,000.00')).toBeTruthy()

    // Two progress bars: today and the week. The month has no target, so no bar.
    expect(screen.getAllByRole('progressbar')).toHaveLength(2)
    expect(screen.getByText(/Opening hours and targets last copied 14 Jul 2026, 22:05/)).toBeTruthy()
    expect(screen.queryByText(/not real sales/)).toBeNull()
    expect(screen.queryByText(TILL_UNREACHABLE_MESSAGE, { exact: false })).toBeNull()
  })

  it('warns when the figures are rehearsal ones and the targets are practice ones', async () => {
    getTillPerformance.mockResolvedValue({ ok: true, view: view({ rehearsal: true, practiceTargets: true, hours: { closed: true } }) })
    render(await CashingUpPerformancePage())

    expect(screen.getByText('Rehearsal figures from the new till: not real sales.')).toBeTruthy()
    expect(screen.getByText('Practice opening hours and targets.')).toBeTruthy()
    expect(screen.getByText('Closed today')).toBeTruthy()
  })

  it('names the dates whose takings came from Tabology, and says nothing when none did', async () => {
    getTillPerformance.mockResolvedValue({ ok: true, view: view({ tabology: { from: '2026-11-09', to: '2026-11-28' } }) })
    const { unmount } = render(await CashingUpPerformancePage())
    expect(
      screen.getByText('Includes takings imported from Tabology, Monday 9 November to Saturday 28 November.'),
    ).toBeTruthy()
    unmount()

    getTillPerformance.mockResolvedValue({ ok: true, view: view({ tabology: null }) })
    render(await CashingUpPerformancePage())
    expect(screen.queryByText(/Tabology/)).toBeNull()
  })

  it.each([
    ['not configured', { ok: false, reason: 'not_configured' }],
    ['refused', { ok: false, reason: 'bad_status', status: 401 }],
    ['unavailable', { ok: false, reason: 'bad_status', status: 503 }],
    ['timed out', { ok: false, reason: 'timeout' }],
  ] as Array<[string, TillPerformanceResult]>)('shows the error and no figures when the till is %s', async (_name, result) => {
    getTillPerformance.mockResolvedValue(result)
    render(await CashingUpPerformancePage())

    expect(screen.getByText(TILL_UNREACHABLE_MESSAGE, { exact: false })).toBeTruthy()
    expect(screen.queryByText("Today's takings")).toBeNull()
    expect(screen.queryByText(/£0\.00/)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })
})

describe('PerformanceRefresher', () => {
  let visibility: DocumentVisibilityState = 'visible'

  beforeEach(() => {
    vi.useFakeTimers()
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function setVisibility(next: DocumentVisibilityState) {
    visibility = next
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
  }

  it('refreshes each minute while visible, stops while hidden, and refreshes on return', () => {
    const { unmount } = render(<PerformanceRefresher />)

    act(() => {
      vi.advanceTimersByTime(PERFORMANCE_REFRESH_MS)
    })
    expect(refresh).toHaveBeenCalledTimes(1)

    setVisibility('hidden')
    act(() => {
      vi.advanceTimersByTime(PERFORMANCE_REFRESH_MS * 3)
    })
    expect(refresh).toHaveBeenCalledTimes(1)

    setVisibility('visible')
    expect(refresh).toHaveBeenCalledTimes(2)
    act(() => {
      vi.advanceTimersByTime(PERFORMANCE_REFRESH_MS)
    })
    expect(refresh).toHaveBeenCalledTimes(3)

    unmount()
    act(() => {
      vi.advanceTimersByTime(PERFORMANCE_REFRESH_MS * 2)
    })
    expect(refresh).toHaveBeenCalledTimes(3)
  })
})
