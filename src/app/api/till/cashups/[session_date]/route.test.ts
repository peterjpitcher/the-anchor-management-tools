// GET and PUT /api/till/cashups/{session_date} (OJ-EPOS, spec part 2 sections 15.6 and 15.7). The
// real key guard and the real idempotency helpers run behind one fake admin client; the audit
// writer and the logger are stand-ins. Nothing here reaches a database.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { z } from 'zod'
import { SYSTEM_USER_ID } from '@/lib/system-user'
import { FIXTURE_SESSION_ID, FIXTURE_SITE_ID, tillCashupBody } from '../../../../../../tests/fixtures/tillCashup'

const TILL_KEY = 'anch_test_till_key'
const READ_ONLY_KEY = 'anch_test_read_key'
const WRITE_ONLY_KEY = 'anch_test_write_key'
const WILDCARD_KEY = 'anch_test_wildcard_key'

type KeyRow = { id: string; name: string; permissions: string[]; rate_limit: number; is_active: boolean; expires_at: null }
type IdemRow = { key: string; request_hash: string; response: unknown; expires_at: string }
type SessionRow = { id: string; status: string; source: string | null; voided_at: string | null; till_reference: string | null; till_taken_over_at?: string | null; updated_at: string }
type Outcome = { data: unknown; error: unknown }

const state = vi.hoisted(() => ({
  headers: new Headers(),
  keysByHash: new Map<string, unknown>(),
  idem: new Map<string, unknown>(),
  deletes: [] as string[],
  persistError: null as unknown,
  sessionReads: [] as Array<unknown>,
  sessionReadCount: 0,
  siteError: null as unknown,
  site: { id: 'ff000000-0000-4000-8000-000000000008' } as unknown,
  employeeError: null as unknown,
  employee: { employee_id: '5c1e0000-0000-4000-8000-000000000003' } as unknown,
  rpcResults: [] as Outcome[],
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  audit: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidateTag: state.revalidateTag, revalidatePath: state.revalidatePath }))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => state.headers) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: state.audit }))
vi.mock('@/lib/logger', () => ({ logger: { error: state.logError, warn: state.logWarn, info: vi.fn() } }))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    rpc: (name: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ name, args })
      const next = state.rpcResults.shift()
      return Promise.resolve(next ?? { data: 'ee000000-0000-4000-8000-000000000007', error: null })
    },
    from: (table: string) => {
      if (table === 'api_keys') {
        return {
          select: () => ({
            eq: (_column: string, keyHash: string) => ({
              eq: async () => {
                const row = state.keysByHash.get(keyHash)
                return { data: row ? [row] : [], error: null }
              },
            }),
          }),
          update: () => ({
            eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: { id: 'key' }, error: null }) }) }),
          }),
        }
      }
      if (table === 'api_usage') {
        return {
          select: () => ({ eq: () => ({ gte: async () => ({ count: 0, error: null }) }) }),
          insert: async () => ({ error: null }),
        }
      }
      if (table === 'idempotency_keys') {
        return {
          insert: async (row: IdemRow) => {
            if (state.idem.has(row.key)) return { error: { code: '23505' } }
            state.idem.set(row.key, row)
            return { error: null }
          },
          select: () => ({
            eq: (_column: string, key: string) => ({ maybeSingle: async () => ({ data: state.idem.get(key) ?? null, error: null }) }),
          }),
          upsert: async (row: IdemRow) => {
            if (state.persistError) return { error: state.persistError }
            state.idem.set(row.key, row)
            return { error: null }
          },
          delete: () => ({
            eq: (_c1: string, key: string) => ({
              eq: async () => {
                state.deletes.push(key)
                state.idem.delete(key)
                return { error: null }
              },
            }),
          }),
        }
      }
      if (table === 'sites') {
        const chain = {
          select: () => chain,
          order: () => chain,
          limit: () => chain,
          maybeSingle: async () => (state.siteError ? { data: null, error: state.siteError } : { data: state.site, error: null }),
        }
        return chain
      }
      if (table === 'employees') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () =>
            state.employeeError ? { data: null, error: state.employeeError } : { data: state.employee, error: null },
        }
        return chain
      }
      if (table === 'cashup_sessions') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => {
            const index = Math.min(state.sessionReadCount, Math.max(state.sessionReads.length - 1, 0))
            state.sessionReadCount += 1
            const next = state.sessionReads[index] ?? null
            if (next && typeof next === 'object' && 'readError' in (next as object)) {
              return { data: null, error: (next as { readError: unknown }).readError }
            }
            return { data: next, error: null }
          },
        }
        return chain
      }
      throw new Error(`Unexpected table in test: ${table}`)
    },
  })),
}))

import { GET, PUT } from './route'
import { hashApiKey } from '@/lib/api/auth'

function keyRow(id: string, permissions: string[]): KeyRow {
  return { id, name: id, permissions, rate_limit: 1000, is_active: true, expires_at: null }
}

const params = (date: string) => ({ params: Promise.resolve({ session_date: date }) })

let keyCounter = 0

function putRequest(
  body: unknown,
  options: { key?: string | null; idempotencyKey?: string | null; date?: string } = {},
): NextRequest {
  const key = options.key === undefined ? TILL_KEY : options.key
  const idempotencyKey = options.idempotencyKey === undefined ? `cashup-key-${++keyCounter}` : options.idempotencyKey
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) headers['X-API-Key'] = key
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  state.headers = new Headers(headers)
  return new NextRequest(`http://localhost/api/till/cashups/${options.date ?? '2026-11-28'}`, {
    method: 'PUT',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function getRequest(options: { key?: string | null; date?: string } = {}): NextRequest {
  const key = options.key === undefined ? TILL_KEY : options.key
  const headers: Record<string, string> = {}
  if (key) headers['X-API-Key'] = key
  state.headers = new Headers(headers)
  return new NextRequest(`http://localhost/api/till/cashups/${options.date ?? '2026-11-28'}`, { method: 'GET', headers })
}

const put = (body: unknown = tillCashupBody(), options: Parameters<typeof putRequest>[1] = {}) =>
  PUT(putRequest(body, options), params(options.date ?? '2026-11-28'))

const row = (over: Partial<SessionRow> = {}): SessionRow => ({
  id: FIXTURE_SESSION_ID,
  status: 'submitted',
  source: 'oj_epos',
  voided_at: null,
  till_reference: 'c0de0000-0000-4000-8000-000000000006',
  updated_at: '2026-11-29T01:30:00+00:00',
  ...over,
})

const RACE = { code: 'P0001', message: 'A session for this site and date already exists.' }

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-29T12:00:00.000Z'))

  state.keysByHash.clear()
  state.keysByHash.set(await hashApiKey(TILL_KEY), keyRow('till', ['read:till_cashup', 'write:till_cashup']))
  state.keysByHash.set(await hashApiKey(READ_ONLY_KEY), keyRow('read-only', ['read:till_cashup']))
  state.keysByHash.set(await hashApiKey(WRITE_ONLY_KEY), keyRow('write-only', ['write:till_cashup']))
  state.keysByHash.set(await hashApiKey(WILDCARD_KEY), keyRow('wildcard', ['*']))
  state.idem.clear()
  state.deletes = []
  state.persistError = null
  state.sessionReads = [null]
  state.sessionReadCount = 0
  state.siteError = null
  state.site = { id: FIXTURE_SITE_ID }
  state.employeeError = null
  state.employee = { employee_id: '5c1e0000-0000-4000-8000-000000000003' }
  state.rpcResults = []
  state.rpcCalls = []
  state.audit.mockReset()
  state.audit.mockResolvedValue(undefined)
  state.logError.mockReset()
  state.logWarn.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('who may call it', () => {
  it('refuses a key holding only the wildcard on both methods', async () => {
    const write = await PUT(putRequest(tillCashupBody(), { key: WILDCARD_KEY }), params('2026-11-28'))
    expect(write.status).toBe(403)
    expect((await write.json()).error.code).toBe('FORBIDDEN')
    const read = await GET(getRequest({ key: WILDCARD_KEY }), params('2026-11-28'))
    expect(read.status).toBe(403)
    expect(state.rpcCalls).toHaveLength(0)
    expect(state.idem.size).toBe(0)
  })

  it('refuses read:till_cashup alone on PUT and write:till_cashup alone on GET', async () => {
    expect((await PUT(putRequest(tillCashupBody(), { key: READ_ONLY_KEY }), params('2026-11-28'))).status).toBe(403)
    expect((await GET(getRequest({ key: WRITE_ONLY_KEY }), params('2026-11-28'))).status).toBe(403)
    expect(state.rpcCalls).toHaveLength(0)
  })

  it('answers 401 to a request with no key', async () => {
    expect((await PUT(putRequest(tillCashupBody(), { key: null }), params('2026-11-28'))).status).toBe(401)
    expect((await GET(getRequest({ key: null }), params('2026-11-28'))).status).toBe(401)
  })
})

describe('PUT create and replace', () => {
  it('creates a cash-up: one RPC with a null existing id and the till arguments, an audit entry, a stored answer', async () => {
    const res = await put()
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toEqual({
      success: true,
      data: {
        session_id: FIXTURE_SESSION_ID,
        site_id: FIXTURE_SITE_ID,
        session_date: '2026-11-28',
        status: 'submitted',
        source: 'oj_epos',
        replaced: false,
      },
    })
    expect(state.rpcCalls).toHaveLength(1)
    const call = state.rpcCalls[0]
    expect(call.name).toBe('till_upsert_cashup_session')
    expect(call.args).toMatchObject({
      p_existing_id: null,
      p_site_id: FIXTURE_SITE_ID,
      p_session_date: '2026-11-28',
      p_status: 'submitted',
      p_notes: 'Fixture note',
      p_user_id: SYSTEM_USER_ID,
      p_till_reference: 'c0de0000-0000-4000-8000-000000000006',
      p_till_close_no: 1,
      p_till_closed_by_employee_id: '5c1e0000-0000-4000-8000-000000000003',
      p_till_float_amount: '100.00',
      p_till_service_charge_amount: '0.00',
    })
    expect(state.audit).toHaveBeenCalledTimes(1)
    expect(state.audit).toHaveBeenCalledWith({
      user_id: SYSTEM_USER_ID,
      operation_type: 'create',
      resource_type: 'cashup_session',
      resource_id: FIXTURE_SESSION_ID,
      operation_status: 'success',
      additional_info: {
        source: 'oj_epos',
        till_reference: 'c0de0000-0000-4000-8000-000000000006',
        close_no: 1,
        closed_by_employee_id: '5c1e0000-0000-4000-8000-000000000003',
      },
    })
    // The full envelope is stored for a replay.
    const stored = [...state.idem.values()][0] as IdemRow
    expect((stored.response as { success: boolean }).success).toBe(true)
     // The staff dashboard's cached cashing-up card is refreshed, as after a hand-entered save.
    expect(state.revalidateTag).toHaveBeenCalledWith('dashboard', { expire: 0 })
  })

  it('replaces a till-sent submitted day: replaced true, the existing id passed to the RPC', async () => {
    state.sessionReads = [row({ status: 'submitted' })]
    const res = await put()
    expect(res.status).toBe(200)
    expect((await res.json()).data.replaced).toBe(true)
    expect(state.rpcCalls).toHaveLength(1)
    expect(state.rpcCalls[0].args.p_existing_id).toBe(FIXTURE_SESSION_ID)
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'update' }))
  })

  it('replaces a till-sent draft day too', async () => {
    state.sessionReads = [row({ status: 'draft' })]
    expect((await put()).status).toBe(200)
    expect(state.rpcCalls[0].args.p_existing_id).toBe(FIXTURE_SESSION_ID)
  })

  it('sends a service charge in pounds when the till sends one, and 0.00 when it does not', async () => {
    await put({ ...tillCashupBody(), service_charge_pence: 4505 })
    expect(state.rpcCalls[0].args.p_till_service_charge_amount).toBe('45.05')
  })

  it('still answers 200 when the audit entry cannot be written, and says so in the log', async () => {
    state.audit.mockRejectedValue(new Error('audit down'))
    const res = await put()
    expect(res.status).toBe(200)
    expect(state.logError).toHaveBeenCalled()
  })
})

describe('PUT refusals: nothing is written', () => {
  it.each([
    ['manual_session', row({ source: 'manual' }), 'submitted', 'manual'],
    ['approved', row({ status: 'approved' }), 'approved', 'oj_epos'],
    ['locked', row({ status: 'locked' }), 'locked', 'oj_epos'],
    ['voided', row({ voided_at: '2026-11-29T09:00:00+00:00' }), 'submitted', 'oj_epos'],
  ])('refuses a %s day with 409 and the details, and never calls the RPC', async (reason, existing, status, source) => {
    state.sessionReads = [existing]
    const res = await put()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CASHUP_NOT_WRITABLE')
    expect(body.error.details).toEqual({ reason, status, source, session_id: FIXTURE_SESSION_ID })
    expect(state.rpcCalls).toHaveLength(0)
    expect(state.audit).not.toHaveBeenCalled()
    // The claim is given back, so the same message is judged afresh next time.
    expect(state.idem.size).toBe(0)
  })
})

describe('PUT for a day a manager took over by hand (A16)', () => {
  it('answers 409 manual_session, never calls the RPC and logs a warning naming the day', async () => {
    state.sessionReads = [row({ source: 'manual', status: 'draft', till_taken_over_at: '2026-11-29T10:00:00+00:00' })]
    const res = await put()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CASHUP_NOT_WRITABLE')
    expect(body.error.details.reason).toBe('manual_session')
    expect(state.rpcCalls).toHaveLength(0)
    expect(state.logWarn).toHaveBeenCalledWith(
      'The till sent a cash-up day that was taken over by hand',
      { metadata: { session_date: '2026-11-28', session_id: FIXTURE_SESSION_ID } },
    )
  })

  it('answers the same 409 with no warning for a plain hand-entered day', async () => {
    state.sessionReads = [row({ source: 'manual', till_taken_over_at: null })]
    const res = await put()
    expect(res.status).toBe(409)
    expect((await res.json()).error.details.reason).toBe('manual_session')
    expect(state.logWarn).not.toHaveBeenCalled()
  })

  it('warns too when the takeover is found on the re-read after a refused write', async () => {
    state.sessionReads = [null, row({ source: 'manual', status: 'draft', till_taken_over_at: '2026-11-29T10:00:00+00:00' })]
    state.rpcResults = [{ data: null, error: RACE }]
    const res = await put()
    expect(res.status).toBe(409)
    expect(state.logWarn).toHaveBeenCalledTimes(1)
  })
})

describe('PUT race', () => {
  it('answers 409 manual_session, not 500, when a hand entry appears between the read and the insert', async () => {
    state.sessionReads = [null, row({ source: 'manual' })]
    state.rpcResults = [{ data: null, error: RACE }]
    const res = await put()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CASHUP_NOT_WRITABLE')
    expect(body.error.details.reason).toBe('manual_session')
    expect(state.rpcCalls).toHaveLength(1)
  })

  it('answers 409 voided when the row that won the race is voided', async () => {
    state.sessionReads = [null, row({ voided_at: '2026-11-29T09:00:00+00:00' })]
    state.rpcResults = [{ data: null, error: RACE }]
    const res = await put()
    expect(res.status).toBe(409)
    expect((await res.json()).error.details.reason).toBe('voided')
  })

  it('calls the RPC once more as a replace when another till write won the race', async () => {
    state.sessionReads = [null, row({ status: 'submitted' })]
    state.rpcResults = [{ data: null, error: RACE }]
    const res = await put()
    expect(res.status).toBe(200)
    expect((await res.json()).data.replaced).toBe(true)
    expect(state.rpcCalls).toHaveLength(2)
    expect(state.rpcCalls[0].args.p_existing_id).toBeNull()
    expect(state.rpcCalls[1].args.p_existing_id).toBe(FIXTURE_SESSION_ID)
  })

  it('answers 500 when the second try fails as well, and gives the claim back', async () => {
    state.sessionReads = [null, row({ status: 'submitted' })]
    state.rpcResults = [
      { data: null, error: RACE },
      { data: null, error: { message: 'connection reset' } },
    ]
    const res = await put({ ...tillCashupBody() }, { idempotencyKey: 'race-second-fails' })
    expect(res.status).toBe(500)
    expect(state.rpcCalls).toHaveLength(2)
    expect(state.deletes).toEqual(['race-second-fails'])
    expect(state.idem.size).toBe(0)
  })

  it('answers 409 approved when the wrapper itself refuses because a manager approved the day in between', async () => {
    state.sessionReads = [row({ status: 'submitted' }), row({ status: 'approved' })]
    state.rpcResults = [{ data: null, error: { message: 'TILL_CASHUP_NOT_WRITABLE:approved' } }]
    const res = await put()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.details).toEqual({ reason: 'approved', status: 'approved', source: 'oj_epos', session_id: FIXTURE_SESSION_ID })
    expect(state.rpcCalls).toHaveLength(1)
  })

  it('answers 500 when the row that stopped the write has gone again', async () => {
    state.sessionReads = [null, null]
    state.rpcResults = [{ data: null, error: RACE }]
    const res = await put()
    expect(res.status).toBe(500)
    expect(state.idem.size).toBe(0)
  })
})

describe('PUT failing dependencies', () => {
  it('answers 500 for any other RPC error and releases the idempotency claim', async () => {
    state.rpcResults = [{ data: null, error: { message: 'connection reset', code: '08006' } }]
    const res = await put(tillCashupBody(), { idempotencyKey: 'rpc-fails' })
    expect(res.status).toBe(500)
    expect((await res.json()).error.code).toBe('INTERNAL_ERROR')
    expect(state.deletes).toEqual(['rpc-fails'])
    expect(state.idem.size).toBe(0)
    expect(state.audit).not.toHaveBeenCalled()
    expect(state.logError).toHaveBeenCalled()
  })

  it('answers 500 when the RPC returns no session id', async () => {
    state.rpcResults = [{ data: null, error: null }]
    const res = await put()
    expect(res.status).toBe(500)
    expect(state.idem.size).toBe(0)
  })

  it('answers 500, writes nothing and releases the claim when the site cannot be read', async () => {
    state.siteError = { message: 'sites down' }
    const res = await put()
    expect(res.status).toBe(500)
    expect(state.rpcCalls).toHaveLength(0)
    expect(state.idem.size).toBe(0)
  })

  it('answers 500, writes nothing and releases the claim when the cash-up row cannot be read', async () => {
    state.sessionReads = [{ readError: { message: 'read failed' } }]
    const res = await put()
    expect(res.status).toBe(500)
    expect(state.rpcCalls).toHaveLength(0)
    expect(state.idem.size).toBe(0)
  })

  it('answers 500 when the employee check cannot be read', async () => {
    state.employeeError = { message: 'employees down' }
    const res = await put()
    expect(res.status).toBe(500)
    expect(state.rpcCalls).toHaveLength(0)
  })

  it('still answers 200 when the answer cannot be stored for replay, and says so in the log', async () => {
    state.persistError = { message: 'idempotency store down' }
    const res = await put()
    expect(res.status).toBe(200)
    expect(state.logError).toHaveBeenCalled()
  })
})

describe('PUT validation', () => {
  it('answers 400 with no Idempotency-Key and for a body that is not JSON', async () => {
    const noKey = await put(tillCashupBody(), { idempotencyKey: null })
    expect(noKey.status).toBe(400)
    expect((await noKey.json()).error.code).toBe('IDEMPOTENCY_KEY_REQUIRED')
    const notJson = await put('{not json')
    expect(notJson.status).toBe(400)
    expect((await notJson.json()).error.code).toBe('VALIDATION_ERROR')
    expect(state.rpcCalls).toHaveLength(0)
  })

  async function fieldsRefused(mutate: (body: Record<string, any>) => void, options: Parameters<typeof putRequest>[1] = {}) {
    const body = tillCashupBody() as Record<string, any>
    mutate(body)
    const res = await put(body, options)
    expect(res.status).toBe(422)
    const json = await res.json()
    expect(json.error.code).toBe('VALIDATION_ERROR')
    expect(state.rpcCalls).toHaveLength(0)
    expect(state.idem.size).toBe(0)
    return json.error.details as Array<{ field: string; message: string }>
  }

  it('names the field of each broken rule', async () => {
    expect((await fieldsRefused((body) => (body.close_no = 0))).map((d) => d.field)).toContain('close_no')
    expect((await fieldsRefused((body) => (body.status = 'approved'))).map((d) => d.field)).toContain('status')
    expect((await fieldsRefused((body) => body.payment_breakdowns.pop())).map((d) => d.field)).toContain('payment_breakdowns')
    expect((await fieldsRefused((body) => (body.sales_breakdowns[0].sales_category = 'food_sales'))).map((d) => d.field)).toContain('sales_breakdowns')
    expect((await fieldsRefused((body) => (body.cash_counts[1].denomination_pence = 25))).map((d) => d.field)).toContain('cash_counts.1.denomination_pence')
    expect((await fieldsRefused((body) => (body.cash_counts[1].quantity = -1))).map((d) => d.field)).toContain('cash_counts.1.quantity')
    expect((await fieldsRefused((body) => (body.service_charge_pence = -5))).map((d) => d.field)).toContain('service_charge_pence')
  })

  it('accepts a negative sales amount (a day of net refunds) and writes it as pounds (LA18, A2)', async () => {
    const body = tillCashupBody() as { sales_breakdowns: Array<{ sales_category: string; amount_pence: number }> }
    body.sales_breakdowns[2].amount_pence = -500
    const res = await put(body)
    expect(res.status).toBe(200)
    expect(state.rpcCalls).toHaveLength(1)
    const args = state.rpcCalls[0].args as { p_sales_breakdowns: Array<{ sales_category: string; amount: string }> }
    expect(args.p_sales_breakdowns[2]).toEqual({ sales_category: body.sales_breakdowns[2].sales_category, amount: '-5.00' })
  })

  it('refuses a count that is a penny out against the CASH counted amount', async () => {
    const details = await fieldsRefused((body) => (body.payment_breakdowns[0].counted_amount_pence = 50001))
    expect(details.map((d) => d.field)).toEqual(['cash_counts'])
  })

  it('refuses an employee that does not exist', async () => {
    state.employee = null
    const res = await put()
    expect(res.status).toBe(422)
    expect((await res.json()).error.details).toEqual([{ field: 'closed_by_employee_id', message: 'no such employee' }])
    expect(state.rpcCalls).toHaveLength(0)
  })

  it('refuses a date that is not real and a date in the future', async () => {
    const notReal = await put(tillCashupBody(), { date: '2026-02-30' })
    expect(notReal.status).toBe(422)
    expect((await notReal.json()).error.details).toContainEqual({ field: 'session_date', message: 'not a real date' })
    const future = await put(tillCashupBody(), { date: '2026-11-30' })
    expect(future.status).toBe(422)
    expect((await future.json()).error.details).toContainEqual({ field: 'session_date', message: 'is in the future' })
  })

  it('never echoes a value the till sent', async () => {
    const res = await put({ ...tillCashupBody(), closed_by_employee_id: 'do-not-echo-this' })
    expect(res.status).toBe(422)
    expect(JSON.stringify(await res.json())).not.toContain('do-not-echo-this')
  })

  it('ignores an unknown top-level key', async () => {
    const res = await put({ ...tillCashupBody(), report_figures: { later: true } })
    expect(res.status).toBe(200)
  })

  // 23:30 UTC on 15 February 2027 is still the 15th in London; 23:30 UTC on 15 June 2027 is already
  // the 16th (British Summer Time). The rule follows London's date in either zone.
  it('accepts today in London and refuses tomorrow, in winter time', async () => {
    vi.setSystemTime(new Date('2027-02-15T23:30:00.000Z'))
    expect((await put(tillCashupBody(), { date: '2027-02-15' })).status).toBe(200)
    expect((await put(tillCashupBody(), { date: '2027-02-16' })).status).toBe(422)
  })

  it('accepts today in London and refuses tomorrow, in summer time', async () => {
    vi.setSystemTime(new Date('2027-06-15T23:30:00.000Z'))
    expect((await put(tillCashupBody(), { date: '2027-06-16' })).status).toBe(200)
    expect((await put(tillCashupBody(), { date: '2027-06-17' })).status).toBe(422)
  })
})

describe('PUT idempotency', () => {
  it('replays the stored answer with no second RPC call', async () => {
    const first = await put(tillCashupBody(), { idempotencyKey: 'same-message' })
    const firstBody = await first.json()
    const second = await put(tillCashupBody(), { idempotencyKey: 'same-message' })
    expect(second.status).toBe(200)
    expect(await second.json()).toEqual(firstBody)
    expect(state.rpcCalls).toHaveLength(1)
    expect(state.audit).toHaveBeenCalledTimes(1)
  })

  it('answers 409 IDEMPOTENCY_KEY_CONFLICT for the same key with another body', async () => {
    await put(tillCashupBody(), { idempotencyKey: 'reused-key' })
    const res = await put({ ...tillCashupBody(), notes: 'A different note' }, { idempotencyKey: 'reused-key' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('IDEMPOTENCY_KEY_CONFLICT')
    expect(state.rpcCalls).toHaveLength(1)
  })

  it('answers 409 IDEMPOTENCY_KEY_IN_PROGRESS while the same message is being handled', async () => {
    // A claim another request still holds: the same key and hash, state processing, claimed now.
    const first = await put(tillCashupBody(), { idempotencyKey: 'in-flight' })
    expect(first.status).toBe(200)
    const [key, held] = [...state.idem.entries()][0] as [string, IdemRow]
    state.idem.set(key, { ...held, response: { state: 'processing', claimed_at: new Date().toISOString() } })
    const res = await put(tillCashupBody(), { idempotencyKey: 'in-flight' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS')
    expect(state.rpcCalls).toHaveLength(1)
  })
})

describe('GET', () => {
  it('answers exists false with 200 when there is no row', async () => {
    const res = await GET(getRequest(), params('2026-11-28'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, data: { exists: false, session_date: '2026-11-28' } })
  })

  it('answers the row, with the update time as a UTC instant', async () => {
    state.sessionReads = [row()]
    const res = await GET(getRequest(), params('2026-11-28'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toEqual({
      success: true,
      data: {
        exists: true,
        session_id: FIXTURE_SESSION_ID,
        session_date: '2026-11-28',
        status: 'submitted',
        source: 'oj_epos',
        voided: false,
        till_reference: 'c0de0000-0000-4000-8000-000000000006',
        updated_at: '2026-11-29T01:30:00.000Z',
      },
    })
  })

  it('says voided: true for a voided row', async () => {
    state.sessionReads = [row({ voided_at: '2026-11-29T09:00:00+00:00' })]
    const body = await (await GET(getRequest(), params('2026-11-28'))).json()
    expect(body.data.exists).toBe(true)
    expect(body.data.voided).toBe(true)
  })

  it('reads a hand entry as source manual with a null till reference', async () => {
    state.sessionReads = [row({ source: 'manual', till_reference: null })]
    const body = await (await GET(getRequest(), params('2026-11-28'))).json()
    expect(body.data.source).toBe('manual')
    expect(body.data.till_reference).toBeNull()
  })

  it('answers 422 for a date that is not real', async () => {
    const res = await GET(getRequest(), params('2026-02-30'))
    expect(res.status).toBe(422)
    expect((await res.json()).error.details).toEqual([{ field: 'session_date', message: 'not a real date' }])
  })

  it('answers 500 when the read fails, and logs it', async () => {
    state.sessionReads = [{ readError: { message: 'read failed', code: 'XX000' } }]
    const res = await GET(getRequest(), params('2026-11-28'))
    expect(res.status).toBe(500)
    expect((await res.json()).error.code).toBe('INTERNAL_ERROR')
    expect(state.logError).toHaveBeenCalled()
  })

  it('answers 500 when the site cannot be read', async () => {
    state.siteError = { message: 'sites down' }
    expect((await GET(getRequest(), params('2026-11-28'))).status).toBe(500)
  })
})

// The till reads these answers with its own schemas (OJ-EPOS src/lib/ams/cashup-schemas.ts). The
// fields are copied here, field for field, so a change to the route that the till could not read
// fails this test.
describe("the till's own schemas read every answer", () => {
  const statuses = z.enum(['draft', 'submitted', 'approved', 'locked'])
  const putAnswerSchema = z.object({
    success: z.literal(true),
    data: z.object({
      session_id: z.string().uuid(),
      site_id: z.string().uuid(),
      session_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      status: statuses,
      source: z.string(),
      replaced: z.boolean(),
    }),
  })
  const readAnswerSchema = z.object({
    success: z.literal(true),
    data: z.discriminatedUnion('exists', [
      z.object({ exists: z.literal(false), session_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
      z.object({
        exists: z.literal(true),
        session_id: z.string().uuid(),
        session_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        status: statuses,
        source: z.string(),
        voided: z.boolean(),
        till_reference: z.string().nullable(),
        updated_at: z.string().datetime({ offset: true }),
      }),
    ]),
  })
  const refusalSchema = z.object({
    reason: z.enum(['manual_session', 'approved', 'locked', 'voided']),
    status: statuses,
    source: z.enum(['manual', 'oj_epos']),
    session_id: z.string().uuid(),
  })

  it('reads the 200 PUT body', async () => {
    expect(putAnswerSchema.safeParse(await (await put()).json()).success).toBe(true)
  })

  it('reads the GET bodies, with and without a row, voided or not', async () => {
    expect(readAnswerSchema.safeParse(await (await GET(getRequest(), params('2026-11-28'))).json()).success).toBe(true)
    for (const existing of [row(), row({ voided_at: '2026-11-29T09:00:00+00:00' }), row({ source: 'manual', till_reference: null })]) {
      state.sessionReads = [existing]
      state.sessionReadCount = 0
      expect(readAnswerSchema.safeParse(await (await GET(getRequest(), params('2026-11-28'))).json()).success).toBe(true)
    }
  })

  it('reads the details of a 409', async () => {
    state.sessionReads = [row({ status: 'locked' })]
    const body = await (await put()).json()
    expect(refusalSchema.safeParse(body.error.details).success).toBe(true)
  })
})
