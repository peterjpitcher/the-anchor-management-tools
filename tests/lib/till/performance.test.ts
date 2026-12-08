// The till's performance feed (OJ-EPOS) behind Cashing Up, Performance. Every way the feed can
// fail must come back as an error result, never as a view of zeros that reads as a quiet day.
// Figures are made up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const { logError } = vi.hoisted(() => ({ logError: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: logError, warn: vi.fn(), info: vi.fn() } }))

import { getTillPerformance, type TillPerformanceView } from '@/lib/till/performance'

const KEY = 'made-up-test-key-123'

function view(): TillPerformanceView {
  return {
    today: '2026-07-14',
    hours: { opens: '12:00', closes: '22:00' },
    todayFigures: { takings: 45_050, target: 120_000, toGo: 74_950, percent: 38, daysWithoutTarget: 0 },
    byHour: [
      { label: '12:00', value: 12_000 },
      { label: '13:00', value: 33_050 },
    ],
    past7: { total: 610_000, points: [{ label: '8 Jul', value: 90_000 }] },
    weekToDate: { takings: 160_000, target: 300_000, toGo: 140_000, percent: 53, daysWithoutTarget: 1, points: [{ label: 'Mon', value: 115_000 }] },
    past30: { total: 2_400_000, points: [{ label: 'WC 15 Jun', value: 580_000 }] },
    monthToDate: { takings: 900_000, target: null, toGo: null, percent: null, daysWithoutTarget: 0, points: [] },
    targetsSyncedAt: '2026-07-14T08:30:00Z',
    targetsHandLoaded: false,
    practiceTargets: true,
    rehearsal: true,
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubEnv('TILL_BASE_URL', 'https://till.example.test/')
  vi.stubEnv('TILL_PERFORMANCE_KEY', KEY)
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  logError.mockReset()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function expectLoggedWithoutKey(reason: string, status?: number) {
  expect(logError).toHaveBeenCalledTimes(1)
  const [, context] = logError.mock.calls[0]
  expect(context.metadata.reason).toBe(reason)
  if (status !== undefined) expect(context.metadata.status).toBe(status)
  expect(JSON.stringify(logError.mock.calls)).not.toContain(KEY)
}

describe('getTillPerformance', () => {
  it('reads the view with the bearer key, uncached, and returns it whole', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: view() }))

    const result = await getTillPerformance()

    expect(result).toEqual({ ok: true, view: view() })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://till.example.test/api/feed/performance')
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`)
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(logError).not.toHaveBeenCalled()
  })

  it('accepts the closed and unknown hours shapes and extra fields', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: { ...view(), hours: { closed: true }, newField: 1 } }))
    const closed = await getTillPerformance()
    expect(closed.ok && closed.view.hours).toEqual({ closed: true })

    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: { ...view(), hours: { unknown: true } } }))
    const unknown = await getTillPerformance()
    expect(unknown.ok && unknown.view.hours).toEqual({ unknown: true })
  })

  it('reads the Tabology dates, null, or a till that does not send them, and refuses a bad date', async () => {
    const tabology = { from: '2026-11-09', to: '2026-11-28' }
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: { ...view(), tabology } }))
    const withDates = await getTillPerformance()
    expect(withDates.ok && withDates.view.tabology).toEqual(tabology)

    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: { ...view(), tabology: null } }))
    const none = await getTillPerformance()
    expect(none.ok && none.view.tabology).toBeNull()

    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: view() }))
    expect((await getTillPerformance()).ok).toBe(true)

    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: { ...view(), tabology: { from: '9 Nov', to: '2026-11-28' } } }))
    expect(await getTillPerformance()).toEqual({ ok: false, reason: 'malformed', status: 200 })
  })

  it('gives an error result on 401, and logs the status but never the key', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { success: false, error: 'Not allowed', code: 'not_allowed' }))
    expect(await getTillPerformance()).toEqual({ ok: false, reason: 'bad_status', status: 401 })
    expectLoggedWithoutKey('bad_status', 401)
  })

  it('gives an error result on 503', async () => {
    fetchMock.mockResolvedValue(jsonResponse(503, { success: false, error: 'Could not read', code: 'unavailable' }))
    expect(await getTillPerformance()).toEqual({ ok: false, reason: 'bad_status', status: 503 })
    expectLoggedWithoutKey('bad_status', 503)
  })

  it('gives an error result on a timeout', async () => {
    fetchMock.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))
    expect(await getTillPerformance()).toEqual({ ok: false, reason: 'timeout' })
    expectLoggedWithoutKey('timeout')
  })

  it('gives an error result when the till cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))
    expect(await getTillPerformance()).toEqual({ ok: false, reason: 'unreachable' })
    expectLoggedWithoutKey('unreachable')
  })

  it.each([
    ['address missing', 'TILL_BASE_URL', ''],
    ['key missing', 'TILL_PERFORMANCE_KEY', ''],
    ['address not a URL', 'TILL_BASE_URL', 'not a url'],
    ['address on plain http', 'TILL_BASE_URL', 'http://till.example.test'],
  ])('gives an error result and calls nothing when the %s', async (_name, variable, value) => {
    vi.stubEnv(variable, value)
    expect(await getTillPerformance()).toEqual({ ok: false, reason: 'not_configured' })
    expect(fetchMock).not.toHaveBeenCalled()
    expectLoggedWithoutKey('not_configured')
  })

  it.each([
    ['a body that is not JSON', () => new Response('<html>oops</html>', { status: 200 })],
    ['success false on a 200', () => jsonResponse(200, { success: false, error: 'x', code: 'unavailable' })],
    ['no data', () => jsonResponse(200, { success: true })],
    ['money in pounds, not whole pence', () => jsonResponse(200, { success: true, data: { ...view(), todayFigures: { ...view().todayFigures, takings: 450.5 } } })],
    ['a missing figure', () => {
      const { past30: _dropped, ...rest } = view()
      return jsonResponse(200, { success: true, data: rest })
    }],
    ['an hours shape it does not know', () => jsonResponse(200, { success: true, data: { ...view(), hours: { opens: '12:00' } } })],
  ])('gives an error result, not zeros, for %s', async (_name, make) => {
    fetchMock.mockResolvedValue(make())
    expect(await getTillPerformance()).toEqual({ ok: false, reason: 'malformed', status: 200 })
    expectLoggedWithoutKey('malformed', 200)
  })
})
