// The till's product list (OJ-EPOS) behind the voucher type rules form. Every way the feed can fail
// must come back as an error result, never an empty list. Products and prices are made up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const { logError } = vi.hoisted(() => ({ logError: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: logError, warn: vi.fn(), info: vi.fn() } }))

import { getTillCatalogue } from '@/lib/till/catalogue'

const KEY = 'made-up-test-key-123'
const ADDRESS = 'till.example.test'

const catalogue = () => ({
  generated_at: '2026-12-05T10:00:00Z',
  categories: [
    { code: 'mains', name: 'Mains' },
    { code: 'starters', name: 'Starters' },
  ],
  products: [
    { id: '11111111-1111-4111-8111-111111111111', name: 'Made-up Pie', category_code: 'mains', is_present: true },
    { id: '22222222-2222-4222-8222-222222222222', name: 'Made-up Soup', category_code: null, is_present: false },
  ],
})

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubEnv('TILL_BASE_URL', `https://${ADDRESS}/`)
  vi.stubEnv('TILL_PERFORMANCE_KEY', KEY)
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  logError.mockReset()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function expectLoggedSafely(reason: string, status?: number) {
  expect(logError).toHaveBeenCalledTimes(1)
  const [, context] = logError.mock.calls[0]
  expect(context.metadata.reason).toBe(reason)
  if (status !== undefined) expect(context.metadata.status).toBe(status)
  const logged = JSON.stringify(logError.mock.calls)
  expect(logged).not.toContain(KEY)
  expect(logged).not.toContain(ADDRESS)
}

describe('getTillCatalogue', () => {
  it('reads the list with the bearer key, uncached, and returns it whole', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: catalogue() }))

    const result = await getTillCatalogue()

    expect(result).toEqual({ ok: true, catalogue: catalogue() })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`https://${ADDRESS}/api/feed/catalogue`)
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`)
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(logError).not.toHaveBeenCalled()
  })

  it('accepts an empty list and extra fields', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: { ...catalogue(), products: [], extra: 1 } }))
    const result = await getTillCatalogue()
    expect(result.ok && result.catalogue.products).toEqual([])
  })

  it('gives an error result on 401 and on 503, logging the status only', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { success: false }))
    expect(await getTillCatalogue()).toEqual({ ok: false, reason: 'bad_status', status: 401 })
    expectLoggedSafely('bad_status', 401)

    logError.mockReset()
    fetchMock.mockResolvedValue(jsonResponse(503, { success: false }))
    expect(await getTillCatalogue()).toEqual({ ok: false, reason: 'bad_status', status: 503 })
    expectLoggedSafely('bad_status', 503)
  })

  it('gives an error result on a timeout', async () => {
    fetchMock.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))
    expect(await getTillCatalogue()).toEqual({ ok: false, reason: 'timeout' })
    expectLoggedSafely('timeout')
  })

  it('gives an error result when the till cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError(`fetch failed for ${ADDRESS} with ${KEY}`))
    expect(await getTillCatalogue()).toEqual({ ok: false, reason: 'unreachable' })
    expectLoggedSafely('unreachable')
  })

  it.each([
    ['address missing', 'TILL_BASE_URL', ''],
    ['key missing', 'TILL_PERFORMANCE_KEY', ''],
    ['address not a URL', 'TILL_BASE_URL', 'not a url'],
    ['address on plain http', 'TILL_BASE_URL', 'http://till.example.test'],
  ])('gives not_configured and calls nothing when the %s', async (_name, variable, value) => {
    vi.stubEnv(variable, value)
    expect(await getTillCatalogue()).toEqual({ ok: false, reason: 'not_configured' })
    expect(fetchMock).not.toHaveBeenCalled()
    expectLoggedSafely('not_configured')
  })

  it('allows plain http for a till on this machine', async () => {
    vi.stubEnv('TILL_BASE_URL', 'http://localhost:3000')
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: catalogue() }))
    expect((await getTillCatalogue()).ok).toBe(true)
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:3000/api/feed/catalogue')
  })

  it.each([
    ['a body that is not JSON', new Response('<html>', { status: 200 })],
    ['success false', jsonResponse(200, { success: false, data: catalogue() })],
    ['no data', jsonResponse(200, { success: true })],
    ['a product id that is not a uuid', jsonResponse(200, { success: true, data: { ...catalogue(), products: [{ id: 'pie', name: 'Pie', category_code: null, is_present: true }] } })],
    ['a missing is_present', jsonResponse(200, { success: true, data: { ...catalogue(), products: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Pie', category_code: null }] } })],
    ['categories as an object', jsonResponse(200, { success: true, data: { ...catalogue(), categories: {} } })],
  ])('gives malformed for %s', async (_name, response) => {
    fetchMock.mockResolvedValue(response)
    const result = await getTillCatalogue()
    expect(result).toMatchObject({ ok: false, reason: 'malformed', status: 200 })
    expectLoggedSafely('malformed', 200)
  })
})
