import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import {
  createSlipSupabase,
  keyState,
  type FakeAnswer,
  type FakeCall,
  type FakeRpcCall,
} from '../helpers/slipSupabase'

/**
 * A19: the till collecting print requests (take) and reporting how they went (result). The real key
 * guard and tillFoh wrapper run; the database is a recording stand-in. The stand-in keeps a small table
 * of requests and applies each update's filters the way the database would, so a second take proves it
 * is handed nothing the first one claimed.
 */

const FOH_LOGIN = '11111111-2222-4333-8444-555555555555'
const TILL_KEY = { id: 'key-1', name: 'Till', permissions: ['till:foh'], rate_limit: 100000, is_active: true, expires_at: null }

type RequestRow = { id: string; kind: string; voucher_id: string; asked_at: string; state: string; taken_at: string | null; finished_at: string | null; reason: string | null }

const world = vi.hoisted(() => ({
  calls: [] as FakeCall[],
  rpcCalls: [] as FakeRpcCall[],
  respond: (_call: FakeCall): FakeAnswer => ({ data: null, error: null }),
}))

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => undefined }) }))
vi.mock('@/lib/supabase/admin', async () => {
  const helpers = await import('../helpers/slipSupabase')
  return { createAdminClient: () => helpers.keyOnlyAdminClient() }
})
vi.mock('@/lib/mcp/acting-session', () => ({ createActingClient: vi.fn(async (userId: string) => ({ actingAs: userId })) }))
vi.mock('@/lib/foh/api-auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/foh/api-auth')>()
  const helpers = await import('../helpers/slipSupabase')
  return {
    ...original,
    requireFohVoucherPermission: vi.fn(async () => ({
      ok: true,
      userId: FOH_LOGIN,
      supabase: helpers.createSlipSupabase({
        calls: world.calls,
        rpcCalls: world.rpcCalls,
        respond: (call) => world.respond(call),
        rpc: () => ({ data: null, error: null }),
      }),
    })),
  }
})

let ip = 0
const post = (path: string, body: unknown) =>
  new NextRequest(`https://management.example.com${path}`, {
    method: 'POST',
    headers: { 'x-api-key': 'secret-key', 'content-type': 'application/json', 'x-forwarded-for': `10.2.0.${++ip}` },
    body: JSON.stringify(body),
  })

const NOW = new Date('2026-12-15T12:00:00.000Z')
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString()

const voucher = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  voucher_number: 'AN-2612-0002',
  qr_code: '0123456789abcdef0123456789abcdef',
  type_id: 'food-10',
  status: 'issued',
  expiry_date: '2099-01-14',
  terms_version: 'v2.1',
  customer_id: 'customer-1',
  customer: { first_name: 'Fixture', last_name: 'Guest' },
  voucher_type: { id: 'food-10', copy: { prize: '&pound;10 towards food' }, slip_text: '£10 towards food from our menu.', alcohol: false, requires_booking: false },
  ...overrides,
})

let requests: RequestRow[]
let vouchers: Record<string, Record<string, unknown>>

/** Applies the recorded filters to the request table, and an update's values to what they match. */
function respondLikeADatabase(call: FakeCall): FakeAnswer {
  if (call.table === 'vouchers') {
    const ids = (call.filters.find(([name]) => name === 'in')?.[2] as string[]) ?? []
    return { data: ids.map((id) => vouchers[id]).filter(Boolean), error: null }
  }
  if (call.table !== 'voucher_print_requests') return { data: null, error: null }
  const matches = requests.filter((row) =>
    call.filters.every(([name, column, value]) => {
      const field = (row as Record<string, unknown>)[String(column)]
      if (name === 'eq') return field === value
      if (name === 'in') return (value as unknown[]).includes(field)
      if (name === 'lt') return String(field) < String(value)
      if (name === 'gte') return String(field) >= String(value)
      return true
    })
  )
  if (call.op === 'update') {
    for (const row of matches) Object.assign(row, call.values as object)
    return { data: matches.map((row) => ({ id: row.id })), error: null }
  }
  const sorted = [...matches].sort((a, b) => a.asked_at.localeCompare(b.asked_at))
  return { data: call.limit ? sorted.slice(0, call.limit) : sorted, error: null }
}

const requestRow = (id: string, minutes: number, overrides: Partial<RequestRow> = {}): RequestRow => ({
  id, kind: 'first', voucher_id: `voucher-${id}`, asked_at: minutesAgo(minutes), state: 'waiting', taken_at: null, finished_at: null, reason: null, ...overrides,
})
const state = (id: string) => requests.find((row) => row.id === id)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  keyState.rows = [TILL_KEY]
  world.calls = []
  world.rpcCalls = []
  requests = []
  vouchers = {}
  world.respond = respondLikeADatabase
  vi.stubEnv('TILL_FOH_USER_ID', FOH_LOGIN)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('POST /api/till/foh/vouchers/print-requests/take', () => {
  it('hands the till each waiting request with its SlipVoucher, and marks it taken', async () => {
    requests = [requestRow('r1', 1), requestRow('r2', 2, { kind: 'reprint' })]
    vouchers = { 'voucher-r1': voucher('voucher-r1'), 'voucher-r2': voucher('voucher-r2') }
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    const response = await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})
    const answer = await response.json()

    expect(response.status).toBe(200)
    expect(answer.success).toBe(true)
    // Oldest first.
    expect(answer.data.map((item: { requestId: string; kind: string }) => [item.requestId, item.kind])).toEqual([['r2', 'reprint'], ['r1', 'first']])
    expect(answer.data[0].voucher).toEqual({
      number: 'AN-2612-0002',
      qrCode: 'ANV1-0123456789abcdef0123456789abcdef',
      typeId: 'food-10',
      prize: '£10 towards food',
      slipText: '£10 towards food from our menu.',
      alcohol: false,
      requiresBooking: false,
      customerName: 'Fixture Guest',
      expiryDate: '2099-01-14',
      termsVersion: 'v2.1',
    })
    expect(state('r1')).toMatchObject({ state: 'taken', taken_at: NOW.toISOString() })
    expect(state('r2')).toMatchObject({ state: 'taken' })
  })

  it('answers an empty list when nothing is waiting', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    expect(await (await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})).json()).toEqual({ success: true, data: [] })
  })

  it('never gives the till a request asked more than 10 minutes ago: it marks it not printed with the reason', async () => {
    requests = [requestRow('late', 11), requestRow('edge', 10.5), requestRow('ok', 9)]
    vouchers = { 'voucher-late': voucher('voucher-late'), 'voucher-edge': voucher('voucher-edge'), 'voucher-ok': voucher('voucher-ok') }
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    const answer = await (await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})).json()

    expect(answer.data.map((item: { requestId: string }) => item.requestId)).toEqual(['ok'])
    for (const id of ['late', 'edge']) {
      expect(state(id)).toMatchObject({ state: 'not_printed', reason: 'The till did not collect it in time', finished_at: NOW.toISOString(), taken_at: null })
    }
    expect(state('ok')?.state).toBe('taken')
  })

  it('does not read the voucher of a request that was too late', async () => {
    requests = [requestRow('late', 30)]
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})
    expect(world.calls.filter((call) => call.table === 'vouchers')).toHaveLength(0)
  })

  it.each([
    ['a voucher that is not issued', { status: 'cancelled' }],
    ['a redeemed voucher', { status: 'redeemed' }],
    ['a voucher past its use by date', { expiry_date: '2020-01-01' }],
    ['a voucher with no customer', { customer: null, customer_id: null }],
    ['a type with no short line', { voucher_type: { id: 'food-10', copy: { prize: 'x' }, slip_text: null, alcohol: false, requires_booking: false } }],
  ])('marks a request for %s not printed and does not hand it out, while the next one still goes', async (_label, change) => {
    requests = [requestRow('bad', 3), requestRow('good', 2)]
    vouchers = { 'voucher-bad': voucher('voucher-bad', change), 'voucher-good': voucher('voucher-good') }
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    const answer = await (await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})).json()

    expect(answer.data.map((item: { requestId: string }) => item.requestId)).toEqual(['good'])
    expect(state('bad')).toMatchObject({ state: 'not_printed', reason: 'The voucher can no longer be printed' })
    expect(state('good')?.state).toBe('taken')
  })

  it('marks a request whose voucher has gone missing not printed', async () => {
    requests = [requestRow('gone', 1)]
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    expect((await (await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})).json()).data).toEqual([])
    expect(state('gone')?.state).toBe('not_printed')
  })

  it('never hands the same request to two takes', async () => {
    requests = [requestRow('r1', 1)]
    vouchers = { 'voucher-r1': voucher('voucher-r1') }
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    const first = await (await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})).json()
    const second = await (await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})).json()
    expect(first.data).toHaveLength(1)
    expect(second.data).toEqual([])
  })

  it('claims with one update that only touches rows still waiting and still in time', async () => {
    requests = [requestRow('r1', 1)]
    vouchers = { 'voucher-r1': voucher('voucher-r1') }
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})
    const claim = world.calls.find((call) => call.op === 'update' && (call.values as { state: string }).state === 'taken')
    expect(claim?.filters).toEqual([
      ['in', 'id', ['r1']],
      ['eq', 'state', 'waiting'],
      ['gte', 'asked_at', minutesAgo(10)],
    ])
  })

  it('hands out only the rows its claim returned, when another taker won some', async () => {
    requests = [requestRow('r1', 2), requestRow('r2', 1)]
    vouchers = { 'voucher-r1': voucher('voucher-r1'), 'voucher-r2': voucher('voucher-r2') }
    world.respond = (call) =>
      call.op === 'update' && (call.values as { state: string }).state === 'taken'
        ? { data: [{ id: 'r2' }], error: null }
        : respondLikeADatabase(call)
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    const answer = await (await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})).json()
    expect(answer.data.map((item: { requestId: string }) => item.requestId)).toEqual(['r2'])
  })

  it('fails closed with a 500 when the database fails at any step', async () => {
    requests = [requestRow('r1', 1)]
    vouchers = { 'voucher-r1': voucher('voucher-r1') }
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    for (const failing of [0, 1, 2, 3]) {
      let step = 0
      world.respond = (call) => (step++ === failing ? { data: null, error: { message: 'boom' } } : respondLikeADatabase(call))
      const response = await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})
      expect(response.status, `step ${failing}`).toBe(500)
      expect((await response.json()).success).toBe(false)
      requests = [requestRow('r1', 1)]
    }
  })

  it('refuses a key that does not hold till:foh by name', async () => {
    keyState.rows = [{ ...TILL_KEY, permissions: ['*'] }]
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/take/route')
    expect((await POST(post('/api/till/foh/vouchers/print-requests/take', {}), {})).status).toBe(403)
    expect(world.calls).toHaveLength(0)
  })
})

describe('POST /api/till/foh/vouchers/print-requests/result', () => {
  const REQUEST_ID = '88888888-8888-4888-8888-888888888888'
  const send = async (body: unknown) => {
    const { POST } = await import('@/app/api/till/foh/vouchers/print-requests/result/route')
    return POST(post('/api/till/foh/vouchers/print-requests/result', body), {})
  }
  const taken = () => {
    requests = [requestRow(REQUEST_ID, 2, { state: 'taken', taken_at: minutesAgo(1) })]
  }

  it('finishes a taken request as printed', async () => {
    taken()
    const response = await send({ requestId: REQUEST_ID, state: 'printed', reason: null })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(state(REQUEST_ID)).toMatchObject({ state: 'printed', finished_at: NOW.toISOString(), reason: null })
  })

  it('finishes a taken request as not printed, with the reason', async () => {
    taken()
    expect((await send({ requestId: REQUEST_ID, state: 'not_printed', reason: ' The printer was off ' })).status).toBe(200)
    expect(state(REQUEST_ID)).toMatchObject({ state: 'not_printed', reason: 'The printer was off' })
  })

  it('keeps no reason for a request that printed', async () => {
    taken()
    await send({ requestId: REQUEST_ID, state: 'printed', reason: 'ignored' })
    expect(state(REQUEST_ID)?.reason).toBeNull()
  })

  it('answers success and changes nothing when the same final state is sent again', async () => {
    requests = [requestRow(REQUEST_ID, 2, { state: 'printed', taken_at: minutesAgo(1), finished_at: minutesAgo(0.5) })]
    const before = { ...requests[0] }
    const response = await send({ requestId: REQUEST_ID, state: 'printed', reason: null })
    expect(await response.json()).toEqual({ success: true })
    expect(requests[0]).toEqual(before)
    expect(world.calls.filter((call) => call.op === 'update')).toHaveLength(0)
  })

  it('refuses a different final state once one is set, and a request not yet taken', async () => {
    requests = [requestRow(REQUEST_ID, 2, { state: 'printed', finished_at: minutesAgo(0.5) })]
    const changed = await send({ requestId: REQUEST_ID, state: 'not_printed', reason: 'x' })
    expect(changed.status).toBe(409)
    expect(await changed.json()).toMatchObject({ success: false, message: 'That print request is already finished' })
    expect(state(REQUEST_ID)?.state).toBe('printed')

    requests = [requestRow(REQUEST_ID, 2)]
    const waiting = await send({ requestId: REQUEST_ID, state: 'printed', reason: null })
    expect(waiting.status).toBe(409)
    expect(await waiting.json()).toMatchObject({ success: false, message: 'That print request has not been taken yet' })
    expect(state(REQUEST_ID)?.state).toBe('waiting')
  })

  it('answers NOT_FOUND (404) for a request that does not exist', async () => {
    const response = await send({ requestId: REQUEST_ID, state: 'printed', reason: null })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ success: false, errorCode: 'NOT_FOUND', message: 'No print request found with that id' })
  })

  it('treats a result that lost a race to the same state as success, and to another state as a conflict', async () => {
    taken()
    // The first read sees "taken", the update then matches nothing and the re-read sees the winner.
    let reads = 0
    world.respond = (call) => {
      if (call.op === 'select') return reads++ === 0 ? { data: [{ id: REQUEST_ID, state: 'taken' }], error: null } : { data: [{ state: 'printed' }], error: null }
      return { data: [], error: null }
    }
    expect((await send({ requestId: REQUEST_ID, state: 'printed', reason: null })).status).toBe(200)

    reads = 0
    const conflicting = await send({ requestId: REQUEST_ID, state: 'not_printed', reason: 'x' })
    expect(conflicting.status).toBe(409)
  })

  it('finishes with an update that only touches a request still taken', async () => {
    taken()
    await send({ requestId: REQUEST_ID, state: 'printed', reason: null })
    const update = world.calls.find((call) => call.op === 'update')
    expect(update?.filters).toEqual([['eq', 'id', REQUEST_ID], ['eq', 'state', 'taken']])
  })

  it.each([
    ['an id that is not a uuid', { requestId: 'nope', state: 'printed' }],
    ['a state that is not final', { requestId: REQUEST_ID, state: 'taken' }],
    ['no state', { requestId: REQUEST_ID }],
    ['a reason of 201 characters', { requestId: REQUEST_ID, state: 'not_printed', reason: 'x'.repeat(201) }],
  ])('answers 400 for %s', async (_label, body) => {
    taken()
    const response = await send(body)
    expect(response.status).toBe(400)
    expect(world.calls).toHaveLength(0)
  })

  it('fails closed with a 500 when the database fails', async () => {
    taken()
    world.respond = () => ({ data: null, error: { message: 'boom' } })
    expect((await send({ requestId: REQUEST_ID, state: 'printed', reason: null })).status).toBe(500)

    taken()
    let step = 0
    world.respond = (call) => (step++ === 1 ? { data: null, error: { message: 'boom' } } : respondLikeADatabase(call))
    const response = await send({ requestId: REQUEST_ID, state: 'printed', reason: null })
    expect(response.status).toBe(500)
    expect((await response.json()).success).toBe(false)
  })
})
