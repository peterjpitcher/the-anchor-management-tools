import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * The till's staff routes (OJ-EPOS): GET /api/till/staff, POST /api/till/staff/{id}/pin and
 * POST /api/till/staff/{id}/clock. The real key guard runs, with every table behind one fake
 * admin client, so a key holding only the '*' wildcard is proved to be refused. The clock itself
 * (shared with the kiosk) is faked here and tested in tests/lib/timeclockClockCore.test.ts.
 */

type Result = { data: unknown; error: unknown; count?: number }
type Op = {
  table: string
  action: 'select' | 'insert' | 'update' | 'upsert' | 'delete'
  payload?: unknown
  filters: Array<[string, ...unknown[]]>
  terminal?: 'single' | 'maybeSingle'
}
type KeyRow = { id: string; name: string; permissions: string[]; rate_limit: number; is_active: boolean; expires_at: string | null }

const state = vi.hoisted(() => ({
  keyRows: [] as KeyRow[],
  ops: [] as Op[],
  respond: (() => ({ data: null, error: null })) as (op: Op) => Result,
}))

function chain(table: string) {
  const op: Op = { table, action: 'select', filters: [] }
  const c: Record<string, unknown> = {}
  for (const method of ['insert', 'update', 'upsert', 'delete'] as const) {
    c[method] = (payload?: unknown) => {
      op.action = method
      op.payload = payload
      return c
    }
  }
  for (const method of ['select', 'eq', 'is', 'in', 'order', 'range', 'limit', 'gte', 'lt', 'filter', 'or']) {
    c[method] = (...args: unknown[]) => {
      op.filters.push([method, ...args])
      return c
    }
  }
  const settle = () => {
    state.ops.push(op)
    return Promise.resolve(state.respond(op))
  }
  c.single = () => {
    op.terminal = 'single'
    return settle()
  }
  c.maybeSingle = () => {
    op.terminal = 'maybeSingle'
    return settle()
  }
  c.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) => settle().then(resolve, reject)
  return c
}

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => undefined }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (table: string) => chain(table) }) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn(async () => undefined) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/timeclock/clock-core', () => ({ performClockIn: vi.fn(), performClockOut: vi.fn() }))

import { logAuditEvent } from '@/app/actions/audit'
import { logger } from '@/lib/logger'
import { performClockIn, performClockOut } from '@/lib/timeclock/clock-core'
import { hashTimeclockPin } from '@/lib/timeclock/pin'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { GET as getStaff } from '@/app/api/till/staff/route'
import { GET as getClockedIn } from '@/app/api/till/staff/clocked-in/route'
import { GET as getClockSessions } from '@/app/api/till/staff/clock-sessions/route'
import { POST as postPin } from '@/app/api/till/staff/[id]/pin/route'
import { POST as postClock } from '@/app/api/till/staff/[id]/clock/route'

const DB_FAILURE = { code: '57014', message: 'canceling statement due to statement timeout' }
const PERSON = '5c1e0000-0000-4000-8000-000000000003'
const TILL_KEY: KeyRow = {
  id: 'key-1',
  name: 'Till',
  permissions: ['read:till_staff', 'write:till_staff_pin', 'write:till_staff_clock'],
  rate_limit: 5000,
  is_active: true,
  expires_at: null,
}

// Fixture people. Every name and number is made up.
const HASH_1234 = hashTimeclockPin('1234')
const employees = [
  {
    employee_id: '00000000-0000-4000-8000-000000000001',
    first_name: 'Fixture',
    last_name: 'Person',
    preferred_name: null,
    status: 'Active',
    employment_end_date: null,
    timeclock_pin_hash: HASH_1234,
    // PostgREST's form; the route answers the Z form.
    timeclock_pin_updated_at: '2026-10-01T12:00:00+00:00',
  },
  {
    employee_id: '00000000-0000-4000-8000-000000000002',
    first_name: 'Legalname',
    last_name: 'Manager',
    preferred_name: 'Pref',
    status: 'Active',
    employment_end_date: null,
    timeclock_pin_hash: null,
    timeclock_pin_updated_at: null,
  },
  {
    employee_id: '00000000-0000-4000-8000-000000000003',
    first_name: 'Switched',
    last_name: 'Off',
    preferred_name: null,
    status: 'Active',
    employment_end_date: null,
    timeclock_pin_hash: null,
    timeclock_pin_updated_at: null,
  },
  {
    employee_id: '00000000-0000-4000-8000-000000000004',
    first_name: 'Gone',
    last_name: 'Leaver',
    preferred_name: null,
    status: 'Started Separation',
    employment_end_date: '2020-01-01',
    timeclock_pin_hash: null,
    timeclock_pin_updated_at: null,
  },
  {
    employee_id: '00000000-0000-4000-8000-000000000005',
    first_name: 'Working',
    last_name: 'Notice',
    preferred_name: null,
    status: 'Started Separation',
    employment_end_date: getTodayIsoDate(),
    timeclock_pin_hash: null,
    timeclock_pin_updated_at: null,
  },
]
const accessRows = [
  // A supervisor with a phone stored: not a manager, so the phone is never sent.
  { employee_id: employees[0].employee_id, till_role: 'supervisor', is_enabled: true, approval_phone: '+447700900001' },
  { employee_id: employees[1].employee_id, till_role: 'manager', is_enabled: true, approval_phone: '+447700900002' },
  { employee_id: employees[2].employee_id, till_role: 'staff', is_enabled: false, approval_phone: null },
]

/** The guard's own tables, then whatever the test says for the rest. */
function respondWith(rest: (op: Op) => Result | undefined) {
  state.respond = (op) => {
    if (op.table === 'api_keys') {
      return op.action === 'update' ? { data: { id: 'key-1' }, error: null } : { data: state.keyRows, error: null }
    }
    if (op.table === 'api_usage') return op.action === 'insert' ? { data: null, error: null } : { data: null, error: null, count: 0 }
    return rest(op) ?? { data: null, error: null }
  }
}

function staffTables(overrides: Partial<Record<'employees' | 'till_staff_access' | 'timeclock_sessions', Result>> = {}) {
  respondWith((op) => {
    if (op.table === 'employees') return overrides.employees ?? { data: employees, error: null }
    if (op.table === 'till_staff_access') return overrides.till_staff_access ?? { data: accessRows, error: null }
    if (op.table === 'timeclock_sessions') {
      return overrides.timeclock_sessions ?? { data: [{ employee_id: employees[1].employee_id }], error: null }
    }
    return undefined
  })
}

const getRequest = () => new NextRequest('https://management.example.com/api/till/staff', { headers: { 'x-api-key': 'secret' } })
const clockedInRequest = () =>
  new NextRequest('https://management.example.com/api/till/staff/clocked-in', { headers: { 'x-api-key': 'secret' } })
const clockSessionsRequest = (query = 'from=2026-07-01&to=2026-07-07') =>
  new NextRequest(`https://management.example.com/api/till/staff/clock-sessions?${query}`, { headers: { 'x-api-key': 'secret' } })
const postRequest = (path: string, body: unknown) =>
  new NextRequest(`https://management.example.com${path}`, {
    method: 'POST',
    headers: { 'x-api-key': 'secret', 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
const params = (id: string) => ({ params: Promise.resolve({ id }) })

const pin = (id: string, body: unknown) => postPin(postRequest(`/api/till/staff/${id}/pin`, body), params(id))
const clock = (id: string, body: unknown) => postClock(postRequest(`/api/till/staff/${id}/clock`, body), params(id))

beforeEach(() => {
  vi.clearAllMocks()
  state.keyRows = [TILL_KEY]
  state.ops = []
  respondWith(() => undefined)
})

describe('the guard on every till staff route', () => {
  const routes: Array<[string, () => Promise<Response>]> = [
    ['GET /api/till/staff', () => getStaff(getRequest())],
    ['GET /api/till/staff/clocked-in', () => getClockedIn(clockedInRequest())],
    ['GET /api/till/staff/clock-sessions', () => getClockSessions(clockSessionsRequest())],
    ['POST pin', () => pin(PERSON, { pin: '1234', device_id: 'till-1', idempotency_key: 'k1' })],
    ['POST clock', () => clock(PERSON, { action: 'in', device_id: 'till-1', idempotency_key: 'k1' })],
  ]

  it.each(routes)('%s refuses a key holding only the wildcard', async (_name, call) => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['*'] }]
    const response = await call()
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ success: false, error: { code: 'FORBIDDEN' } })
    expect(state.ops.filter((op) => !['api_keys', 'api_usage'].includes(op.table))).toEqual([])
  })

  it.each(routes)('%s refuses a request with no valid key', async (_name, call) => {
    state.keyRows = []
    expect((await call()).status).toBe(401)
  })

  it('each route needs its own scope, not a sibling one', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['read:till_staff'] }]
    expect((await pin(PERSON, { pin: '1234', device_id: 'till-1', idempotency_key: 'k1' })).status).toBe(403)
    expect((await clock(PERSON, { action: 'in', device_id: 'till-1', idempotency_key: 'k1' })).status).toBe(403)
    state.keyRows = [{ ...TILL_KEY, permissions: ['write:till_staff_pin', 'write:till_staff_clock', 'till:foh'] }]
    expect((await getStaff(getRequest())).status).toBe(403)
    expect((await getClockedIn(clockedInRequest())).status).toBe(403)
    expect((await getClockSessions(clockSessionsRequest())).status).toBe(403)
  })
})

describe('GET /api/till/staff', () => {
  it('lists current staff with till access, by the spec 15.4 rules', async () => {
    staffTables()

    const response = await getStaff(getRequest())

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('etag')).toBeNull()
    const body = await response.json()
    expect(body.success).toBe(true)
    expect(typeof body.data.generated_at).toBe('string')
    expect(body.data.staff).toEqual([
      {
        employee_id: employees[0].employee_id,
        display_name: 'Fixture Person',
        first_name: 'Fixture',
        till_role: 'supervisor',
        has_pin: true,
        pin_hash: HASH_1234,
        pin_updated_at: '2026-10-01T12:00:00.000Z',
        approval_phone: null,
        clocked_in: false,
      },
      {
        employee_id: employees[1].employee_id,
        display_name: 'Pref Manager',
        first_name: 'Pref',
        till_role: 'manager',
        has_pin: false,
        pin_hash: null,
        pin_updated_at: null,
        approval_phone: '+447700900002',
        clocked_in: true,
      },
      {
        employee_id: employees[4].employee_id,
        display_name: 'Working Notice',
        first_name: 'Working',
        till_role: 'staff',
        has_pin: false,
        pin_hash: null,
        pin_updated_at: null,
        approval_phone: null,
        clocked_in: false,
      },
    ])
  })

  it('leaves out, rather than sending, a current employee with no name, so the till keeps the rest', async () => {
    staffTables({
      employees: {
        data: [
          employees[0],
          { ...employees[0], employee_id: '00000000-0000-4000-8000-000000000099', first_name: null, preferred_name: '  ', last_name: 'Onboarding' },
        ],
        error: null,
      },
    })

    const body = await (await getStaff(getRequest())).json()

    expect(body.data.staff.map((member: { employee_id: string }) => member.employee_id)).toEqual([employees[0].employee_id])
  })

  it('reads only current statuses and never selects contact or pay columns', async () => {
    staffTables()
    await getStaff(getRequest())

    const employeeRead = state.ops.find((op) => op.table === 'employees')
    expect(employeeRead?.filters).toContainEqual(['in', 'status', ['Active', 'Started Separation']])
    const columns = String(employeeRead?.filters.find(([method]) => method === 'select')?.[1])
    for (const column of ['email', 'phone', 'mobile', 'address', 'date_of_birth', 'post_code']) {
      expect(columns).not.toContain(column)
    }
    // Pages past 1,000 rows.
    expect(employeeRead?.filters.some(([method]) => method === 'range')).toBe(true)
  })

  it.each(['employees', 'till_staff_access', 'timeclock_sessions'] as const)(
    'answers a visible 500 when the %s read fails, never a guessed list',
    async (table) => {
      staffTables({ [table]: { data: null, error: DB_FAILURE } })

      const response = await getStaff(getRequest())

      expect(response.status).toBe(500)
      const text = await response.text()
      expect(JSON.parse(text)).toMatchObject({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Could not load the staff list' } })
      expect(text).not.toContain('statement timeout')
      expect(logger.error).toHaveBeenCalledTimes(1)
      // The log carries the error's fields, never the body with its PIN hashes.
      expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('scrypt:')
    },
  )
})

describe('GET /api/till/staff/clocked-in', () => {
  const open = [
    { id: 'session-1', employee_id: employees[0].employee_id, clock_in_at: '2026-11-30T17:05:00+00:00' },
    { id: 'session-2', employee_id: employees[1].employee_id, clock_in_at: '2026-11-30T18:30:00+00:00' },
  ]

  it('lists every open session, earliest first, with the instant in Z form and no names', async () => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: open, error: null } : undefined))

    const response = await getClockedIn(clockedInRequest())

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json()
    expect(typeof body.data.generated_at).toBe('string')
    expect(body.data.clocked_in).toEqual([
      { employee_id: employees[0].employee_id, session_id: 'session-1', clock_in_at: '2026-11-30T17:05:00.000Z' },
      { employee_id: employees[1].employee_id, session_id: 'session-2', clock_in_at: '2026-11-30T18:30:00.000Z' },
    ])
    const read = state.ops.find((op) => op.table === 'timeclock_sessions')
    expect(read?.filters).toContainEqual(['is', 'clock_out_at', null])
    expect(read?.filters).toContainEqual(['order', 'clock_in_at', { ascending: true }])
    expect(read?.filters.some(([method]) => method === 'range')).toBe(true)
  })

  it('answers an empty list when nobody is clocked in', async () => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: [], error: null } : undefined))
    const body = await (await getClockedIn(clockedInRequest())).json()
    expect(body.data.clocked_in).toEqual([])
  })

  it('answers a visible 500 when the read fails, never an empty list', async () => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: null, error: DB_FAILURE } : undefined))

    const response = await getClockedIn(clockedInRequest())

    expect(response.status).toBe(500)
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Could not load who is clocked in' } })
    expect(text).not.toContain('statement timeout')
    expect(logger.error).toHaveBeenCalledTimes(1)
  })
})

describe('GET /api/till/staff/clock-sessions', () => {
  const rows = [
    {
      id: 'session-1',
      employee_id: employees[1].employee_id,
      clock_in_at: '2026-07-01T16:00:00+00:00',
      clock_out_at: '2026-07-02T00:15:00+00:00',
      employees: { first_name: 'Legalname', last_name: 'Manager', preferred_name: 'Pref' },
    },
    {
      id: 'session-2',
      employee_id: employees[0].employee_id,
      clock_in_at: '2026-07-07T17:05:00+00:00',
      clock_out_at: null,
      employees: { first_name: 'Fixture', last_name: 'Person', preferred_name: null },
    },
  ]
  const sessionReads = () => state.ops.filter((op) => op.table === 'timeclock_sessions')

  it('lists every overlapping session, earliest first, with names, Z instants and null for still clocked in', async () => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: rows, error: null } : undefined))

    const response = await getClockSessions(clockSessionsRequest())

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json()
    expect(body.success).toBe(true)
    expect(typeof body.data.generated_at).toBe('string')
    expect(body.data.sessions).toEqual([
      {
        employee_id: employees[1].employee_id,
        session_id: 'session-1',
        first_name: 'Pref',
        last_name: 'Manager',
        clock_in_at: '2026-07-01T16:00:00.000Z',
        clock_out_at: '2026-07-02T00:15:00.000Z',
      },
      {
        employee_id: employees[0].employee_id,
        session_id: 'session-2',
        first_name: 'Fixture',
        last_name: 'Person',
        clock_in_at: '2026-07-07T17:05:00.000Z',
        clock_out_at: null,
      },
    ])
    const ops = state.ops.filter((op) => !['api_keys', 'api_usage'].includes(op.table))
    expect(ops.every((op) => op.table === 'timeclock_sessions' && op.action === 'select')).toBe(true)
    expect(ops).toHaveLength(1)
  })

  it('reads from 00:00 London on from to 06:00 London the day after to, in summer time', async () => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: [], error: null } : undefined))

    await getClockSessions(clockSessionsRequest('from=2026-07-01&to=2026-07-07'))

    const read = sessionReads()[0]
    expect(read.filters).toContainEqual(['lt', 'clock_in_at', '2026-07-08T05:00:00.000Z'])
    expect(read.filters).toContainEqual(['or', 'clock_out_at.is.null,clock_out_at.gt."2026-06-30T23:00:00.000Z"'])
    expect(read.filters).toContainEqual(['order', 'clock_in_at', { ascending: true }])
    expect(read.filters).toContainEqual(['order', 'id', { ascending: true }])
    expect(read.filters.some(([method]) => method === 'range')).toBe(true)
  })

  it('uses London winter time when the clocks are on GMT', async () => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: [], error: null } : undefined))

    await getClockSessions(clockSessionsRequest('from=2026-12-01&to=2026-12-01'))

    const read = sessionReads()[0]
    expect(read.filters).toContainEqual(['lt', 'clock_in_at', '2026-12-02T06:00:00.000Z'])
    expect(read.filters).toContainEqual(['or', 'clock_out_at.is.null,clock_out_at.gt."2026-12-01T00:00:00.000Z"'])
  })

  it('answers an empty list when nobody clocked in', async () => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: [], error: null } : undefined))
    const body = await (await getClockSessions(clockSessionsRequest())).json()
    expect(body.data.sessions).toEqual([])
  })

  it('accepts dates exactly 400 days apart', async () => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: [], error: null } : undefined))
    expect((await getClockSessions(clockSessionsRequest('from=2026-01-01&to=2027-02-05'))).status).toBe(200)
  })

  it.each([
    ['no dates', '', 'Give both from and to as dates, YYYY-MM-DD'],
    ['no to', 'from=2026-07-01', 'Give both from and to as dates, YYYY-MM-DD'],
    ['a badly written from', 'from=1/7/2026&to=2026-07-07', 'from must be a real date, YYYY-MM-DD'],
    ['an impossible to', 'from=2026-02-01&to=2026-02-30', 'to must be a real date, YYYY-MM-DD'],
    ['from after to', 'from=2026-07-08&to=2026-07-07', 'from must be on or before to'],
    ['401 days apart', 'from=2026-01-01&to=2027-02-06', 'from and to must be at most 400 days apart'],
  ])('refuses %s with a 400 and reads nothing', async (_name, query, message) => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: rows, error: null } : undefined))

    const response = await getClockSessions(clockSessionsRequest(query))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR', message } })
    expect(sessionReads()).toEqual([])
  })

  it('answers a visible 500 when the read fails, never an empty list', async () => {
    respondWith((op) => (op.table === 'timeclock_sessions' ? { data: null, error: DB_FAILURE } : undefined))

    const response = await getClockSessions(clockSessionsRequest())

    expect(response.status).toBe(500)
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Could not load clock sessions' } })
    expect(text).not.toContain('statement timeout')
    expect(text).not.toContain('"sessions"')
    expect(logger.error).toHaveBeenCalledTimes(1)
  })
})

describe('POST /api/till/staff/{id}/pin', () => {
  const body = { pin: '4321', device_id: 'till-1', idempotency_key: 'pin-1' }
  const activePerson = { employee_id: PERSON, status: 'Active', employment_end_date: null, timeclock_pin_hash: null, timeclock_pin_updated_at: null }

  function pinTables(opts: { person?: unknown; access?: unknown; updated?: Result; stored?: Result; personError?: unknown } = {}) {
    respondWith((op) => {
      if (op.table === 'till_staff_access') return { data: opts.access ?? null, error: null }
      if (op.table !== 'employees') return undefined
      if (op.action === 'update') {
        const payload = op.payload as { timeclock_pin_hash: string; timeclock_pin_updated_at: string }
        return opts.updated ?? { data: [{ timeclock_pin_hash: payload.timeclock_pin_hash, timeclock_pin_updated_at: payload.timeclock_pin_updated_at }], error: null }
      }
      const isReread = state.ops.filter((o) => o.table === 'employees').length > 1
      if (isReread) return opts.stored ?? { data: null, error: null }
      return { data: opts.person === undefined ? activePerson : opts.person, error: opts.personError ?? null }
    })
  }

  it('sets a first PIN with one conditional update and answers the new hash', async () => {
    pinTables()

    const response = await pin(PERSON, body)

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const json = await response.json()
    expect(json.success).toBe(true)
    expect(json.data.pin_hash).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/)
    expect(typeof json.data.pin_updated_at).toBe('string')

    const updates = state.ops.filter((op) => op.table === 'employees' && op.action === 'update')
    expect(updates).toHaveLength(1)
    expect(updates[0].filters).toContainEqual(['eq', 'employee_id', PERSON])
    expect(updates[0].filters).toContainEqual(['is', 'timeclock_pin_hash', null])

    expect(logAuditEvent).toHaveBeenCalledWith({
      operation_type: 'update_timeclock_pin',
      resource_type: 'employee',
      resource_id: PERSON,
      operation_status: 'success',
      additional_info: { pin_set: true, source: 'till', device_id: 'till-1' },
    })
  })

  it('answers a retry of the same PIN with the stored hash, not a new one', async () => {
    const stored = { timeclock_pin_hash: hashTimeclockPin('4321'), timeclock_pin_updated_at: '2026-11-29T10:00:00+00:00' }
    pinTables({ updated: { data: [], error: null }, stored: { data: stored, error: null } })

    const response = await pin(PERSON, body)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { pin_hash: stored.timeclock_pin_hash, pin_updated_at: '2026-11-29T10:00:00.000Z' },
    })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('refuses when someone else set a different PIN first (the race)', async () => {
    const stored = { timeclock_pin_hash: hashTimeclockPin('9999'), timeclock_pin_updated_at: '2026-11-29T10:00:00.000Z' }
    pinTables({ updated: { data: [], error: null }, stored: { data: stored, error: null } })

    const response = await pin(PERSON, body)

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: { code: 'PIN_ALREADY_SET', message: 'This person already has a PIN. Type it to sign in.' },
    })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['letters', { ...body, pin: '12a4' }],
    ['five digits', { ...body, pin: '12345' }],
    ['no device', { pin: '1234', idempotency_key: 'k' }],
    ['not JSON', 'pin=1234'],
  ])('refuses a body with %s, without echoing the PIN', async (_name, bad) => {
    pinTables()
    const response = await pin(PERSON, bad)
    expect(response.status).toBe(400)
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } })
    expect(text).not.toMatch(/12a4|12345|1234/)
    expect(state.ops.filter((op) => op.table === 'employees')).toEqual([])
  })

  it.each([
    ['an id that is not a uuid', 'not-a-uuid', undefined, undefined, 404, 'STAFF_NOT_FOUND'],
    ['nobody with that id', PERSON, null, undefined, 404, 'STAFF_NOT_FOUND'],
    ['a former employee', PERSON, { ...activePerson, status: 'Former' }, undefined, 404, 'STAFF_NOT_CURRENT'],
    ['someone past their last working day', PERSON, { ...activePerson, status: 'Started Separation', employment_end_date: '2020-01-01' }, undefined, 404, 'STAFF_NOT_CURRENT'],
    ['someone whose till access is off', PERSON, activePerson, { is_enabled: false }, 403, 'TILL_ACCESS_OFF'],
  ])('refuses %s', async (_name, id, person, access, status, code) => {
    pinTables({ person, access })
    const response = await pin(id, body)
    expect(response.status).toBe(status)
    const json = await response.json()
    expect(json).toMatchObject({ success: false, error: { code } })
    expect(json.error.message.length).toBeGreaterThan(10)
    expect(state.ops.some((op) => op.table === 'employees' && op.action === 'update')).toBe(false)
  })

  it('answers a visible 500 when the database refuses the update', async () => {
    pinTables({ updated: { data: null, error: DB_FAILURE } })
    const response = await pin(PERSON, body)
    expect(response.status).toBe(500)
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'INTERNAL_ERROR', message: 'Could not save the PIN' } })
    expect(text).not.toContain('statement timeout')
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('4321')
  })

  it('answers a visible 500 when the person cannot be read', async () => {
    pinTables({ person: null, personError: DB_FAILURE })
    const response = await pin(PERSON, body)
    expect(response.status).toBe(500)
  })
})

describe('POST /api/till/staff/{id}/clock', () => {
  const body = { action: 'in', device_id: 'till-1', idempotency_key: 'clock-1' }
  const activePerson = { employee_id: PERSON, status: 'Active', employment_end_date: null, timeclock_pin_hash: null, timeclock_pin_updated_at: null }

  function clockTables(opts: { person?: unknown; access?: unknown; personError?: unknown; claim?: (op: Op) => Result | undefined } = {}) {
    respondWith((op) => {
      if (op.table === 'till_staff_access') return { data: opts.access ?? null, error: null }
      if (op.table === 'employees') return { data: opts.person === undefined ? activePerson : opts.person, error: opts.personError ?? null }
      if (op.table === 'idempotency_keys') return opts.claim?.(op) ?? { data: null, error: null }
      return undefined
    })
  }

  it('clocks in through the shared clock as the till, and stores the answer for a retry', async () => {
    clockTables()
    vi.mocked(performClockIn).mockResolvedValue({
      kind: 'done',
      session: { id: 'sess-1', employee_id: PERSON, clock_in_at: '2026-11-29T18:00:00+00:00' },
      at: '2026-11-29T18:00:00+00:00',
    })

    const response = await clock(PERSON, body)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { action: 'in', at: '2026-11-29T18:00:00.000Z', session_id: 'sess-1', clocked_in: true },
    })
    expect(performClockIn).toHaveBeenCalledWith(PERSON, { kind: 'till', deviceId: 'till-1' })
    expect(performClockOut).not.toHaveBeenCalled()
    const keyWrites = state.ops.filter((op) => op.table === 'idempotency_keys')
    expect(keyWrites.map((op) => op.action)).toEqual(['insert', 'upsert'])
    expect((keyWrites[1].payload as { response: unknown }).response).toEqual({
      action: 'in',
      at: '2026-11-29T18:00:00.000Z',
      session_id: 'sess-1',
      clocked_in: true,
    })
    expect(String((keyWrites[0].payload as { key: string }).key)).toBe(`till:staff-clock:${PERSON}:clock-1`)
  })

  it('clocks out', async () => {
    clockTables()
    vi.mocked(performClockOut).mockResolvedValue({
      kind: 'done',
      session: { id: 'sess-1', employee_id: PERSON, clock_in_at: '2026-11-29T18:00:00.000Z' },
      at: '2026-11-29T23:30:00.000Z',
    })

    const response = await clock(PERSON, { ...body, action: 'out' })

    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { action: 'out', at: '2026-11-29T23:30:00.000Z', session_id: 'sess-1', clocked_in: false },
    })
    expect(performClockOut).toHaveBeenCalledWith(PERSON, { kind: 'till', deviceId: 'till-1' })
  })

  it('replays the stored answer for a retry of the same request, without clocking again', async () => {
    const stored = { action: 'in', at: '2026-11-29T18:00:00.000Z', session_id: 'sess-1', clocked_in: true }
    clockTables({
      claim: (op) => {
        if (op.action === 'insert') return { data: null, error: { code: '23505', message: 'duplicate key' } }
        if (op.action === 'select') {
          const hashInsert = state.ops.find((o) => o.table === 'idempotency_keys' && o.action === 'insert')
          const requestHash = (hashInsert?.payload as { request_hash: string }).request_hash
          return { data: { request_hash: requestHash, response: stored, expires_at: null }, error: null }
        }
        return undefined
      },
    })

    const response = await clock(PERSON, body)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, data: stored })
    expect(performClockIn).not.toHaveBeenCalled()
  })

  it('refuses a reused key with a different request', async () => {
    clockTables({
      claim: (op) => {
        if (op.action === 'insert') return { data: null, error: { code: '23505', message: 'duplicate key' } }
        if (op.action === 'select') return { data: { request_hash: 'another', response: {}, expires_at: null }, error: null }
        return undefined
      },
    })
    const response = await clock(PERSON, body)
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } })
    expect(performClockIn).not.toHaveBeenCalled()
  })

  it("answers a kiosk refusal as 409 with AMS's own sentence, and lets the key go", async () => {
    clockTables()
    vi.mocked(performClockIn).mockResolvedValue({ kind: 'refused', message: 'Already clocked in. Please clock out first.' })

    const response = await clock(PERSON, body)

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: { code: 'CLOCK_REFUSED', message: 'Already clocked in. Please clock out first.' },
    })
    expect(state.ops.filter((op) => op.table === 'idempotency_keys').map((op) => op.action)).toEqual(['insert', 'delete'])
  })

  it('answers a visible 500 without Postgres text when the clock write fails', async () => {
    clockTables()
    vi.mocked(performClockIn).mockResolvedValue({ kind: 'failed', message: 'relation does not exist', cause: { code: '42P01', message: 'relation does not exist' } })

    const response = await clock(PERSON, body)

    expect(response.status).toBe(500)
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'INTERNAL_ERROR', message: 'Could not record the clock event' } })
    expect(text).not.toContain('relation')
    expect(state.ops.filter((op) => op.table === 'idempotency_keys').map((op) => op.action)).toEqual(['insert', 'delete'])
  })

  it('answers a visible 500 when the person cannot be read', async () => {
    clockTables({ person: null, personError: DB_FAILURE })
    const response = await clock(PERSON, body)
    expect(response.status).toBe(500)
    expect(performClockIn).not.toHaveBeenCalled()
  })

  it('answers a visible 500 when the idempotency store fails', async () => {
    clockTables({ claim: (op) => (op.action === 'insert' ? { data: null, error: DB_FAILURE } : undefined) })
    const response = await clock(PERSON, body)
    expect(response.status).toBe(500)
    expect(performClockIn).not.toHaveBeenCalled()
  })

  it.each([
    ['someone whose till access is off', activePerson, { is_enabled: false }, 403, 'TILL_ACCESS_OFF'],
    ['a former employee', { ...activePerson, status: 'Former' }, null, 404, 'STAFF_NOT_CURRENT'],
    ['nobody with that id', null, null, 404, 'STAFF_NOT_FOUND'],
  ])('refuses %s before clocking', async (_name, person, access, status, code) => {
    clockTables({ person, access })
    const response = await clock(PERSON, body)
    expect(response.status).toBe(status)
    await expect(response.json()).resolves.toMatchObject({ error: { code } })
    expect(performClockIn).not.toHaveBeenCalled()
  })

  it('refuses an action other than in or out', async () => {
    clockTables()
    const response = await clock(PERSON, { ...body, action: 'break' })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'VALIDATION_ERROR', details: { fields: ['action'] } } })
  })
})
