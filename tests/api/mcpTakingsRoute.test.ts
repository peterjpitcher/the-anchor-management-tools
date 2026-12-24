import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The takings-only MCP server end to end: the real route, key guard, MCP server and transport, and
 * the real feed reader. Only the key lookup and the till behind fetch are replaced. Figures are made up.
 */

type KeyRow = { id: string; name: string; permissions: string[]; rate_limit: number; is_active: boolean; expires_at: string | null }

const state = vi.hoisted(() => ({
  keyRows: [] as KeyRow[],
  keyLookupError: null as { message: string } | null,
  usage: [] as Array<{ endpoint: string; status_code: number }>,
}))

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => undefined }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'api_keys') {
        const lookup: Record<string, unknown> = {}
        lookup.select = () => lookup
        lookup.eq = () => lookup
        lookup.then = (resolve: (value: unknown) => unknown) =>
          resolve({ data: state.keyLookupError ? null : state.keyRows, error: state.keyLookupError })
        const touch: Record<string, unknown> = {}
        touch.eq = () => touch
        touch.select = () => touch
        touch.maybeSingle = async () => ({ data: { id: 'key-1' }, error: null })
        return { select: () => lookup, update: () => touch }
      }
      if (table === 'api_usage') {
        const count: Record<string, unknown> = {}
        count.eq = () => count
        count.gte = () => count
        count.then = (resolve: (value: unknown) => unknown) => resolve({ count: 0, error: null })
        return {
          select: () => count,
          insert: async (row: { endpoint: string; status_code: number }) => {
            state.usage.push(row)
            return { error: null }
          },
        }
      }
      throw new Error(`Unexpected table in test: ${table}`)
    },
  }),
}))

const KEY: KeyRow = { id: 'key-1', name: 'takings widget', permissions: ['read:takings'], rate_limit: 100, is_active: true, expires_at: null }

const FEED = {
  today: '2026-07-14',
  hours: { opens: '12:00', closes: '22:00' },
  todayFigures: { takings: 45_050, target: 120_000, toGo: 74_950, percent: 37, daysWithoutTarget: 0 },
  byHour: [{ label: '12:00', value: 45_050 }],
  past7: { total: 610_000, points: [{ label: '8 Jul', value: 90_000 }, { label: '14 Jul', value: 45_050 }] },
  weekToDate: { takings: 160_000, target: 300_000, toGo: 140_000, percent: 53, daysWithoutTarget: 1, points: [] },
  past30: { total: 2_400_000, points: [{ label: 'WC 15 Jun', value: 580_000 }] },
  monthToDate: { takings: 900_000, target: null, toGo: null, percent: null, daysWithoutTarget: 14, points: [] },
  targetsSyncedAt: '2026-07-14T08:30:00Z',
  targetsHandLoaded: false,
  practiceTargets: true,
  rehearsal: true,
  tabology: { from: '2026-06-15', to: '2026-07-10' },
}

const fetchMock = vi.fn()

function rpc(method: string, params: Record<string, unknown> = {}): Request {
  return new Request('https://management.example.com/api/mcp/takings', {
    method: 'POST',
    headers: { 'x-api-key': 'made-up-key', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
}

async function post(request: Request): Promise<Response> {
  const { POST } = await import('@/app/api/mcp/takings/route')
  return POST(request)
}

async function getTakings(): Promise<{ isError?: boolean; content: Array<{ text: string }> }> {
  const response = await post(rpc('tools/call', { name: 'get_takings', arguments: {} }))
  expect(response.status).toBe(200)
  return (await response.json()).result
}

beforeEach(() => {
  // No acting account: this route must never need one.
  vi.stubEnv('MCP_ACTING_USER_ID', '')
  vi.stubEnv('TILL_BASE_URL', 'https://till.example.com')
  vi.stubEnv('TILL_PERFORMANCE_KEY', 'made-up-feed-key')
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => Response.json({ success: true, data: FEED }))
  state.keyRows = [KEY]
  state.keyLookupError = null
  state.usage = []
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('/api/mcp/takings key guard', () => {
  it('refuses a request whose key is unknown', async () => {
    state.keyRows = []
    expect((await post(rpc('tools/list'))).status).toBe(401)
  })

  it.each([['the wildcard', ['*']], ['full agent access', ['mcp:full']], ['a website key', ['read:events']]])(
    'refuses %s: the scope must be held by name',
    async (_name, permissions) => {
      state.keyRows = [{ ...KEY, permissions }]
      expect((await post(rpc('tools/call', { name: 'get_takings', arguments: {} }))).status).toBe(403)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('answers 503, not 401, when the key cannot be checked', async () => {
    state.keyLookupError = { message: 'connection refused' }
    expect((await post(rpc('tools/list'))).status).toBe(503)
  })

  it('does not open the full agent bridge', async () => {
    vi.stubEnv('MCP_ACTING_USER_ID', '11111111-2222-4333-8444-555555555555')
    const { POST } = await import('@/app/api/mcp/route')
    expect((await POST(rpc('tools/list'))).status).toBe(403)
  })

  it('answers 405 to GET and 400 to a body that is not JSON', async () => {
    const { GET } = await import('@/app/api/mcp/takings/route')
    expect(GET().status).toBe(405)
    const bad = new Request('https://management.example.com/api/mcp/takings', { method: 'POST', body: 'not json' })
    expect((await post(bad)).status).toBe(400)
  })
})

describe('/api/mcp/takings', () => {
  it('offers one tool, marked read only', async () => {
    const tools = (await (await post(rpc('tools/list'))).json()).result.tools
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(['get_takings'])
    expect(tools[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false })
  })

  it("gives the till's own figures, in pence, with no target shown as null", async () => {
    const result = await getTakings()
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0].text)).toEqual({
      tradingDate: '2026-07-14',
      today: { takingsPence: 45_050, targetPence: 120_000, toGoPence: 74_950, percentOfTarget: 37, daysWithoutTarget: 0 },
      weekToDate: { takingsPence: 160_000, targetPence: 300_000, toGoPence: 140_000, percentOfTarget: 53, daysWithoutTarget: 1 },
      monthToDate: { takingsPence: 900_000, targetPence: null, toGoPence: null, percentOfTarget: null, daysWithoutTarget: 14 },
      last30Days: { takingsPence: 2_400_000 },
      last7Days: [{ label: '8 Jul', takingsPence: 90_000 }, { label: '14 Jul', takingsPence: 45_050 }],
      todayByHour: [{ label: '12:00', takingsPence: 45_050 }],
      openingHours: { opens: '12:00', closes: '22:00' },
      rehearsal: true,
      practiceTargets: true,
      oldTillHistory: { from: '2026-06-15', to: '2026-07-10' },
    })
    expect(state.usage.at(-1)).toMatchObject({ endpoint: '/api/mcp/takings/get_takings', status_code: 200 })
  })

  it.each([
    ['the till cannot be reached', async () => { throw new TypeError('fetch failed') }],
    ['the till answers 503', async () => Response.json({ success: false }, { status: 503 })],
    ['the answer has another shape', async () => Response.json({ success: true, data: { today: '2026-07-14' } })],
  ])('is an error, never zeros, when %s', async (_name, answer) => {
    fetchMock.mockImplementation(answer)
    const result = await getTakings()
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0].text)).toEqual({ error: 'The till takings could not be read' })
  })
})
