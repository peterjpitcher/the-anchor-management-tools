import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import {
  createSlipSupabase,
  keyOnlyAdminClient,
  keyState,
  type FakeAnswer,
  type FakeCall,
  type FakeRpcCall,
} from '../helpers/slipSupabase'

/**
 * A19: the till's types, create, slip (reprint) and find routes for vouchers printed on the receipt
 * printer. The real key guard and tillFoh wrapper run (the key lookup is faked); the FOH permission check
 * and the database are recording stand-ins, so nothing here reaches a real database.
 */

const FOH_LOGIN = '11111111-2222-4333-8444-555555555555'
const EMPLOYEE = '33333333-3333-4333-8333-333333333333'
const MANAGER = '33333333-3333-4333-8333-444444444444'
const CUSTOMER = '44444444-4444-4444-8444-444444444444'
const CREATE_KEY = '66666666-6666-4666-8666-666666666666'
const TILL_KEY = { id: 'key-1', name: 'Till', permissions: ['till:foh'], rate_limit: 100000, is_active: true, expires_at: null }

const world = vi.hoisted(() => ({
  calls: [] as FakeCall[],
  rpcCalls: [] as FakeRpcCall[],
  respond: (_call: FakeCall): FakeAnswer => ({ data: null, error: null }),
  rpc: (_name: string, _args: Record<string, unknown>): FakeAnswer => ({ data: null, error: null }),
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
        rpc: (name, args) => world.rpc(name, args),
      }),
    })),
  }
})

let ip = 0
const post = (path: string, body: unknown) =>
  new NextRequest(`https://management.example.com${path}`, {
    method: 'POST',
    headers: { 'x-api-key': 'secret-key', 'content-type': 'application/json', 'x-forwarded-for': `10.1.0.${++ip}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
const get = (path: string) =>
  new NextRequest(`https://management.example.com${path}`, { method: 'GET', headers: { 'x-api-key': 'secret-key' } })

const employeeRow = (id: string, first = 'Test') => ({
  employee_id: id, first_name: first, last_name: 'Person', preferred_name: null, status: 'Active', employment_end_date: null,
})

const slipRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'voucher-1',
  voucher_number: 'AN-2612-0042',
  qr_code: '0123456789abcdef0123456789abcdef',
  type_id: 'food-10',
  status: 'issued',
  expiry_date: '2099-01-14',
  terms_version: 'v2.1',
  customer_id: CUSTOMER,
  customer: { first_name: 'Fixture', last_name: 'Guest' },
  voucher_type: {
    id: 'food-10',
    copy: { prize: '&pound;10 towards food' },
    slip_text: '£10 towards food from our menu. Not for drinks.',
    alcohol: false,
    requires_booking: false,
  },
  ...overrides,
})

const callsTo = (table: string, op?: string) => world.calls.filter((call) => call.table === table && (!op || call.op === op))

beforeEach(() => {
  keyState.rows = [TILL_KEY]
  world.calls = []
  world.rpcCalls = []
  world.respond = () => ({ data: null, error: null })
  world.rpc = () => ({ data: null, error: null })
  vi.stubEnv('TILL_FOH_USER_ID', FOH_LOGIN)
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/till/foh/vouchers/types', () => {
  const typeRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'food-10', cover_title: '&pound;10 food voucher', copy: { prize: '&pound;10 towards food' },
    slip_text: '£10 towards food from our menu. Not for drinks.', alcohol: false, requires_booking: false, sort_order: 3, ...overrides,
  })

  it('lists the printable types, decoded, in sort order', async () => {
    world.respond = () => ({ data: [typeRow(), typeRow({ id: 'house-wine', cover_title: 'A bottle of house wine', copy: { prize: 'A bottle of house wine' }, alcohol: true, sort_order: 2 })], error: null })
    const { GET } = await import('@/app/api/till/foh/vouchers/types/route')
    const response = await GET(get('/api/till/foh/vouchers/types'), {})
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({
      success: true,
      data: [
        { id: 'food-10', title: '£10 food voucher', prize: '£10 towards food', slipText: '£10 towards food from our menu. Not for drinks.', alcohol: false, requiresBooking: false },
        { id: 'house-wine', title: 'A bottle of house wine', prize: 'A bottle of house wine', slipText: '£10 towards food from our menu. Not for drinks.', alcohol: true, requiresBooking: false },
      ],
    })
    const [call] = callsTo('voucher_types')
    expect(call.filters).toEqual(expect.arrayContaining([['eq', 'active', true], ['eq', 'digital_only', false], ['not', 'slip_text is', null]]))
    expect(call.order).toEqual([['sort_order', { ascending: true }]])
  })

  it('leaves out a type with no prize words', async () => {
    world.respond = () => ({ data: [typeRow({ copy: {} })], error: null })
    const { GET } = await import('@/app/api/till/foh/vouchers/types/route')
    expect((await (await GET(get('/api/till/foh/vouchers/types'), {})).json()).data).toEqual([])
  })

  it('fails with a 500 when the database fails', async () => {
    world.respond = () => ({ data: null, error: { message: 'boom' } })
    const { GET } = await import('@/app/api/till/foh/vouchers/types/route')
    const response = await GET(get('/api/till/foh/vouchers/types'), {})
    expect(response.status).toBe(500)
    expect((await response.json()).success).toBe(false)
  })

  it('refuses a key that does not hold till:foh by name', async () => {
    keyState.rows = [{ ...TILL_KEY, permissions: ['*'] }]
    const { GET } = await import('@/app/api/till/foh/vouchers/types/route')
    expect((await GET(get('/api/till/foh/vouchers/types'), {})).status).toBe(403)
    expect(world.calls).toHaveLength(0)
  })
})

describe('POST /api/till/foh/vouchers/create', () => {
  const body = {
    typeId: 'food-10',
    customerId: CUSTOMER,
    eventId: null,
    wonAtLabel: 'Quiz night',
    expiryDate: '2027-01-14',
    employeeId: EMPLOYEE,
    approverEmployeeId: MANAGER,
    createKey: CREATE_KEY,
  }
  const FIXTURE = {
    number: 'AN-2612-0042',
    qrCode: 'ANV1-0123456789abcdef0123456789abcdef',
    typeId: 'food-10',
    prize: '£10 towards food',
    slipText: '£10 towards food from our menu. Not for drinks.',
    alcohol: false,
    requiresBooking: false,
    customerName: 'Fixture Guest',
    expiryDate: '2027-01-14',
    termsVersion: 'v2.1',
  }

  const happy = (replay = false) => {
    world.respond = (call) => {
      if (call.table === 'employees') return { data: employeeRow(String(call.filters.find(([, column]) => column === 'employee_id')?.[2])), error: null }
      if (call.table === 'vouchers') return { data: slipRow({ expiry_date: '2027-01-14' }), error: null }
      return { data: null, error: null }
    }
    world.rpc = () => ({ data: { success: true, replay, voucher: { id: 'voucher-1', voucher_number: 'AN-2612-0042' } }, error: null })
  }

  it('answers the SlipVoucher fixture with exactly its keys and types', async () => {
    happy()
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const response = await POST(post('/api/till/foh/vouchers/create', body), {})
    const answer = await response.json()

    expect(response.status).toBe(200)
    expect(answer).toEqual({ success: true, voucher: FIXTURE, replay: false })
    expect(Object.keys(answer.voucher).sort()).toEqual(Object.keys(FIXTURE).sort())
    for (const [key, value] of Object.entries(FIXTURE)) {
      expect(typeof answer.voucher[key], key).toBe(typeof value)
    }
    expect(answer.voucher.qrCode).toMatch(/^ANV1-[0-9a-f]{32}$/)
  })

  it('calls voucher_create_issued as the till, with the actor, the approver and London today', async () => {
    happy()
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    await POST(post('/api/till/foh/vouchers/create', body), {})

    expect(world.rpcCalls).toHaveLength(1)
    expect(world.rpcCalls[0].name).toBe('voucher_create_issued')
    expect(world.rpcCalls[0].args).toEqual({
      p_type_id: 'food-10',
      p_customer_id: CUSTOMER,
      p_event_id: null,
      p_won_at_label: 'Quiz night',
      p_expiry_date: '2027-01-14',
      p_london_today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      p_source: 'foh',
      p_actor_employee_id: EMPLOYEE,
      p_actor_user_id: FOH_LOGIN,
      p_actor_name: 'Test',
      p_approver_employee_id: MANAGER,
      p_approver_user_id: null,
      p_approver_name: 'Test',
      p_create_key: CREATE_KEY,
    })
  })

  it('answers replay true when the same createKey is sent again', async () => {
    happy(true)
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const answer = await (await POST(post('/api/till/foh/vouchers/create', body), {})).json()
    expect(answer).toMatchObject({ success: true, replay: true })
    expect(answer.voucher.number).toBe('AN-2612-0042')
  })

  it('accepts an event and no typed words', async () => {
    happy()
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const eventId = '77777777-7777-4777-8777-777777777777'
    const response = await POST(post('/api/till/foh/vouchers/create', { ...body, eventId, wonAtLabel: null }), {})
    expect(response.status).toBe(200)
    expect(world.rpcCalls[0].args).toMatchObject({ p_event_id: eventId, p_won_at_label: null })
  })

  it.each([
    ['DAILY_LIMIT', 409, 'That manager has approved 20 vouchers today, the most allowed. Ask another manager.'],
    ['NOT_MANAGER', 403, 'Only a manager can approve this.'],
    ['TYPE_NOT_PRINTABLE', 409, 'This voucher type cannot be printed on the till yet.'],
    ['NEEDS_CUSTOMER', 409, 'Find the customer first.'],
  ])('answers %s as %s with the approved wording', async (code, status, message) => {
    happy()
    world.rpc = () => ({ data: { success: false, error_code: code, current_status: null, message: 'database words' }, error: null })
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const response = await POST(post('/api/till/foh/vouchers/create', body), {})
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ success: false, errorCode: code, currentStatus: null, message })
  })

  it('answers a missing customer as 404 with the database message, not "No voucher found"', async () => {
    happy()
    world.rpc = () => ({ data: { success: false, error_code: 'NOT_FOUND', current_status: null, message: 'That customer could not be found' }, error: null })
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const response = await POST(post('/api/till/foh/vouchers/create', body), {})
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ errorCode: 'NOT_FOUND', message: 'That customer could not be found' })
  })

  it('answers a validation refusal as 400 with the database message', async () => {
    happy()
    world.rpc = () => ({ data: { success: false, error_code: 'VALIDATION_ERROR', current_status: null, message: 'The use by date must be from today to 90 days ahead' }, error: null })
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const response = await POST(post('/api/till/foh/vouchers/create', body), {})
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR', message: 'The use by date must be from today to 90 days ahead' })
  })

  it.each([
    ['a createKey that is not a uuid', { createKey: 'abc' }],
    ['a customerId that is not a uuid', { customerId: 'abc' }],
    ['no use by date', { expiryDate: undefined }],
    ['a use by date in the wrong shape', { expiryDate: '14/01/2027' }],
    ['no approver', { approverEmployeeId: undefined }],
    ['no type', { typeId: '' }],
  ])('answers 400 for %s and makes nothing', async (_label, change) => {
    happy()
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const response = await POST(post('/api/till/foh/vouchers/create', { ...body, ...change }), {})
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('answers 400 for a body that is not JSON', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    expect((await POST(post('/api/till/foh/vouchers/create', 'not json'), {})).status).toBe(400)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('answers 400 when the staff member is not a current employee, and makes nothing', async () => {
    happy()
    world.respond = (call) => (call.table === 'employees' ? { data: null, error: null } : { data: null, error: null })
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const response = await POST(post('/api/till/foh/vouchers/create', body), {})
    expect(response.status).toBe(400)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('fails closed with a 500 when the database function fails', async () => {
    happy()
    world.rpc = () => ({ data: null, error: { message: 'boom' } })
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const response = await POST(post('/api/till/foh/vouchers/create', body), {})
    expect(response.status).toBe(500)
    expect((await response.json()).success).toBe(false)
  })

  it('fails closed with a 500 when the made voucher cannot be read back, naming the retry', async () => {
    happy()
    const respond = world.respond
    world.respond = (call) => (call.table === 'vouchers' ? { data: null, error: { message: 'boom' } } : respond(call))
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const response = await POST(post('/api/till/foh/vouchers/create', body), {})
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ success: false, message: expect.stringContaining('same request') })
  })

  it('fails closed when the made voucher has no customer name, never sending a blank', async () => {
    happy()
    const respond = world.respond
    world.respond = (call) => (call.table === 'vouchers' ? { data: slipRow({ customer: null }), error: null } : respond(call))
    const { POST } = await import('@/app/api/till/foh/vouchers/create/route')
    const response = await POST(post('/api/till/foh/vouchers/create', body), {})
    expect(response.status).toBe(500)
  })
})

describe('POST /api/till/foh/vouchers/slip', () => {
  const body = { number: 'an-2612-0042', employeeId: EMPLOYEE, approverEmployeeId: MANAGER, customerId: null, key: 'reprint-key-0001' }
  let events: Array<Record<string, unknown>>
  let voucher: Record<string, unknown>
  let access: Record<string, unknown> | null

  beforeEach(() => {
    events = []
    voucher = slipRow()
    access = { employee_id: MANAGER, till_role: 'manager', is_enabled: true }
    world.respond = (call) => {
      if (call.table === 'employees') {
        const id = String(call.filters.find(([, column]) => column === 'employee_id')?.[2])
        return { data: employeeRow(id, id === MANAGER ? 'Mana' : 'Test'), error: null }
      }
      if (call.table === 'till_staff_access') return { data: access, error: null }
      if (call.table === 'vouchers') return { data: voucher, error: null }
      if (call.table === 'voucher_events' && call.op === 'select') return { data: events.map((detail) => ({ detail })), error: null }
      if (call.table === 'voucher_events' && call.op === 'insert') {
        events.push((call.values as { detail: Record<string, unknown> }).detail)
        return { data: null, error: null }
      }
      return { data: null, error: null }
    }
    world.rpc = () => ({ data: { success: true, voucher: {} }, error: null })
  })

  it('answers the SlipVoucher and logs one reprinted event with the key, channel and approver', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', body), {})
    const answer = await response.json()

    expect(response.status).toBe(200)
    expect(answer.success).toBe(true)
    expect(answer.voucher).toMatchObject({ number: 'AN-2612-0042', customerName: 'Fixture Guest', prize: '£10 towards food', termsVersion: 'v2.1' })
    const [insert] = callsTo('voucher_events', 'insert')
    expect(insert.values).toEqual({
      voucher_id: 'voucher-1',
      action: 'reprinted',
      actor_user_id: FOH_LOGIN,
      actor_employee_id: EMPLOYEE,
      actor_name: 'Test',
      source: 'foh',
      detail: { key: 'reprint-key-0001', channel: 'till', approver_employee_id: MANAGER },
    })
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('looks the voucher up by the normalised full number', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    await POST(post('/api/till/foh/vouchers/slip', body), {})
    expect(callsTo('vouchers')[0].filters).toEqual([['eq', 'voucher_number', 'AN-2612-0042']])
  })

  it('logs no second event for the same key, and a new key logs another', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    expect((await POST(post('/api/till/foh/vouchers/slip', body), {})).status).toBe(200)
    expect((await POST(post('/api/till/foh/vouchers/slip', body), {})).status).toBe(200)
    expect(events).toHaveLength(1)
    expect((await POST(post('/api/till/foh/vouchers/slip', { ...body, key: 'reprint-key-0002' }), {})).status).toBe(200)
    expect(events).toHaveLength(2)
  })

  it.each([
    ['not a manager (staff role)', { employee_id: MANAGER, till_role: 'staff', is_enabled: true }],
    ['a manager switched off', { employee_id: MANAGER, till_role: 'manager', is_enabled: false }],
    ['an employee with no till row', null],
  ])('refuses %s as NOT_MANAGER (403) and logs nothing', async (_label, row) => {
    access = row
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', body), {})
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ success: false, errorCode: 'NOT_MANAGER', currentStatus: null, message: 'Only a manager can approve this.' })
    expect(callsTo('voucher_events')).toHaveLength(0)
    expect(callsTo('vouchers')).toHaveLength(0)
  })

  it('refuses an approver who is no longer a current employee', async () => {
    const respond = world.respond
    world.respond = (call) =>
      call.table === 'employees' && call.filters.some(([, , value]) => value === MANAGER) ? { data: null, error: null } : respond(call)
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    expect((await POST(post('/api/till/foh/vouchers/slip', body), {})).status).toBe(403)
  })

  it('fails closed with a 500 when the manager check cannot read the till role', async () => {
    const respond = world.respond
    world.respond = (call) => (call.table === 'till_staff_access' ? { data: null, error: { message: 'boom' } } : respond(call))
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    expect((await POST(post('/api/till/foh/vouchers/slip', body), {})).status).toBe(500)
    expect(callsTo('voucher_events')).toHaveLength(0)
  })

  it.each([
    ['generated', 'NOT_ISSUED', 409],
    ['redeemed', 'ALREADY_REDEEMED', 409],
    ['expired', 'EXPIRED', 409],
    ['cancelled', 'CANCELLED', 409],
    ['replaced', 'REPLACED', 409],
  ])('refuses a %s voucher with %s', async (status, code, http) => {
    voucher = slipRow({ status })
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', body), {})
    expect(response.status).toBe(http)
    expect(await response.json()).toMatchObject({ success: false, errorCode: code, currentStatus: status })
    expect(events).toHaveLength(0)
  })

  it('refuses an issued voucher whose use by date has passed in London, as EXPIRED', async () => {
    voucher = slipRow({ expiry_date: '2020-01-01' })
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', body), {})
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ errorCode: 'EXPIRED', currentStatus: 'issued' })
    expect(events).toHaveLength(0)
  })

  it('answers NOT_FOUND (404) for a number no voucher has', async () => {
    voucher = null as never
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', body), {})
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ errorCode: 'NOT_FOUND' })
  })

  it('refuses a type with no short line as TYPE_NOT_PRINTABLE', async () => {
    voucher = slipRow({ voucher_type: { id: 'food-10', copy: { prize: 'x' }, slip_text: null, alcohol: false, requires_booking: false } })
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', body), {})
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ errorCode: 'TYPE_NOT_PRINTABLE' })
  })

  it('asks for the customer first when the voucher has none and none is given', async () => {
    voucher = slipRow({ customer_id: null, customer: null })
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', body), {})
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ success: false, errorCode: 'NEEDS_CUSTOMER', currentStatus: 'issued', message: 'Find the customer first.' })
    expect(world.rpcCalls).toHaveLength(0)
    expect(events).toHaveLength(0)
  })

  it('says what is missing, not "find the customer", when a linked voucher has no use by date', async () => {
    voucher = slipRow({ expiry_date: null })
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', body), {})
    const answer = await response.json()
    expect(answer).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    expect(answer.message).toBe('This voucher is missing its prize, use by date or customer name. Check it in the management app.')
    expect(events).toHaveLength(0)
  })

  it('links the customer through voucher_assign_customer when the voucher has none, then prints', async () => {
    voucher = slipRow({ customer_id: null, customer: null })
    const original = world.respond
    let reads = 0
    world.respond = (call) => {
      if (call.table === 'vouchers') {
        reads += 1
        return { data: reads === 1 ? voucher : slipRow(), error: null }
      }
      return original(call)
    }
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', { ...body, customerId: CUSTOMER }), {})

    expect(response.status).toBe(200)
    expect((await response.json()).voucher.customerName).toBe('Fixture Guest')
    expect(world.rpcCalls).toEqual([
      {
        name: 'voucher_assign_customer',
        args: { p_voucher_number: 'AN-2612-0042', p_customer_id: CUSTOMER, p_user_id: FOH_LOGIN, p_employee_id: EMPLOYEE, p_actor_name: 'Test', p_source: 'foh' },
      },
    ])
    expect(events).toHaveLength(1)
  })

  it('does not change the customer of a voucher that already has one', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', { ...body, customerId: '55555555-5555-4555-8555-555555555556' }), {})
    expect(response.status).toBe(200)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('answers the refusal when the customer cannot be linked', async () => {
    voucher = slipRow({ customer_id: null, customer: null })
    world.rpc = () => ({ data: { success: false, error_code: 'CANCELLED', current_status: 'cancelled' }, error: null })
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', { ...body, customerId: CUSTOMER }), {})
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ errorCode: 'CANCELLED' })
    expect(events).toHaveLength(0)
  })

  it.each([
    ['an employee id that is not a uuid', { employeeId: 'x' }],
    ['no key', { key: undefined }],
    ['a short key', { key: 'abc' }],
    ['a short number', { number: 'AN-' }],
    ['a partial number', { number: 'AN-2612' }],
  ])('answers 400 for %s', async (_label, change) => {
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', { ...body, ...change }), {})
    expect(response.status).toBe(400)
    expect(events).toHaveLength(0)
  })

  it('fails closed with a 500 and prints nothing when the reprint cannot be logged', async () => {
    const respond = world.respond
    world.respond = (call) => (call.table === 'voucher_events' && call.op === 'insert' ? { data: null, error: { message: 'boom' } } : respond(call))
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    const response = await POST(post('/api/till/foh/vouchers/slip', body), {})
    expect(response.status).toBe(500)
    expect((await response.json()).success).toBe(false)
  })

  it('fails closed with a 500 when the voucher cannot be read', async () => {
    const respond = world.respond
    world.respond = (call) => (call.table === 'vouchers' ? { data: null, error: { message: 'boom' } } : respond(call))
    const { POST } = await import('@/app/api/till/foh/vouchers/slip/route')
    expect((await POST(post('/api/till/foh/vouchers/slip', body), {})).status).toBe(500)
  })
})

describe('POST /api/till/foh/vouchers/find', () => {
  const lookupRow = (overrides: Record<string, unknown>) => ({
    id: 'v', voucher_number: 'AN-2612-0001', type_id: 'food-10', status: 'issued', value_pence: 1000,
    issued_at: '2026-12-01T12:00:00Z', issued_by_name: 'Test Person', won_at_label: 'Quiz', expiry_date: '2099-01-01',
    redeemed_at: null, redeemed_by_name: null, cancelled_at: null, cancelled_reason: null, replaced_by_id: null,
    customer: { id: CUSTOMER, first_name: 'Jane', last_name: 'Smith' },
    batch: { pdf_status: 'ready', digital: false, type_definitions: null },
    voucher_type: { display_title: 'Food', entitlement_html: '', alcohol: false, requires_booking: false, value_pence: 1000, discount_kind: 'fixed', percent_off: null },
    ...overrides,
  })
  let customers: Array<Record<string, unknown>>
  let vouchers: Array<Record<string, unknown>>
  const candidateCalls = () => callsTo('vouchers').filter((call) => call.columns.startsWith('customer_id,'))
  const lookupCalls = () => callsTo('vouchers').filter((call) => !call.columns.startsWith('customer_id,'))

  beforeEach(() => {
    customers = [{ id: CUSTOMER, first_name: 'Jane', last_name: 'Smith' }]
    vouchers = [lookupRow({})]
    world.respond = (call) => {
      // The candidate read: vouchers joined to their customer (only customers who hold a voucher).
      if (call.table === 'vouchers' && call.columns.startsWith('customer_id,')) {
        return { data: customers.map((customer) => ({ customer_id: customer.id, customers: customer })), error: null }
      }
      if (call.table === 'vouchers') return { data: vouchers, error: null }
      return { data: null, error: null }
    }
  })

  it('finds vouchers by a first name, a last name or a full name, in the lookup shape', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    for (const name of ['jane', 'SMITH', 'Jane Smith', 'ane smi']) {
      world.calls = []
      const response = await POST(post('/api/till/foh/vouchers/find', { name }), {})
      const answer = await response.json()
      expect(response.status, name).toBe(200)
      expect(answer.data, name).toHaveLength(1)
      expect(answer.data[0], name).toMatchObject({ number: 'AN-2612-0001', status: 'issued', customer: { id: CUSTOMER, name: 'Jane Smith' } })
      expect(answer.data[0].qrCode, name).toBeUndefined()
      expect(JSON.stringify(answer), name).not.toContain('ANV1-')
    }
  })

  it('finds nothing, and reads no vouchers, when no customer name contains the words', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    const answer = await (await POST(post('/api/till/foh/vouchers/find', { name: 'zzz' }), {})).json()
    expect(answer).toEqual({ success: true, data: [] })
    expect(lookupCalls()).toHaveLength(0)
  })

  it('looks only at first and last name, never at a phone or email, and never builds an .or() expression', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    await POST(post('/api/till/foh/vouchers/find', { name: '07700900123' }), {})
    await POST(post('/api/till/foh/vouchers/find', { name: 'jane@example.com' }), {})
    expect(candidateCalls()).toHaveLength(4)
    expect(callsTo('customers')).toHaveLength(0)
    for (const call of candidateCalls()) {
      expect(call.columns).toBe('customer_id, customers!vouchers_customer_id_fkey!inner(id, first_name, last_name)')
      const ilikes = call.filters.filter(([name]) => name === 'ilike').map(([, column]) => column)
      expect(ilikes).toHaveLength(1)
      expect(['customers.first_name', 'customers.last_name']).toContain(ilikes[0])
      expect(call.filters.some(([name]) => name === 'or')).toBe(false)
      expect(JSON.stringify(call)).not.toMatch(/mobile|email|phone/)
    }
  })

  it('escapes % _ and \\ so they match only themselves', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    await POST(post('/api/till/foh/vouchers/find', { name: '100%_a\\b' }), {})
    const patterns = candidateCalls().flatMap((call) => call.filters.filter(([name]) => name === 'ilike').map(([, , value]) => value))
    expect(patterns).toEqual(['%100\\%\\_a\\\\b%', '%100\\%\\_a\\\\b%'])
  })

  it('passes metacharacters of a PostgREST filter through as plain pattern text', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    const response = await POST(post('/api/till/foh/vouchers/find', { name: 'a,b).or(id.eq.1' }), {})
    expect(response.status).toBe(200)
    for (const call of candidateCalls()) {
      expect(call.filters.every(([name]) => name === 'ilike' || name === 'not')).toBe(true)
    }
  })

  it('searches from the vouchers side, so a common surname cannot hide the one customer who holds a voucher', async () => {
    // Sixty Smiths exist, but only one holds a voucher: the candidate read joins to vouchers, so it returns only her.
    customers = [{ id: CUSTOMER, first_name: 'Jane', last_name: 'Smith' }]
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    const answer = await (await POST(post('/api/till/foh/vouchers/find', { name: 'smith' }), {})).json()
    expect(answer.data).toHaveLength(1)
    const [lookup] = lookupCalls()
    expect(lookup.filters).toEqual([['in', 'customer_id', [CUSTOMER]]])
    for (const call of candidateCalls()) {
      expect(call.limit).toBeGreaterThanOrEqual(200)
    }
  })

  it('keeps only customers whose full name contains the words, not every surname hit', async () => {
    customers = [
      { id: CUSTOMER, first_name: 'Jane', last_name: 'Smith' },
      { id: '55555555-5555-4555-8555-555555555599', first_name: 'Bob', last_name: 'Smithers' },
    ]
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    await POST(post('/api/till/foh/vouchers/find', { name: 'jane smith' }), {})
    expect(lookupCalls()[0].filters).toEqual([['in', 'customer_id', [CUSTOMER]]])
  })

  it('puts issued in-date vouchers first, then the rest, each newest first, ten at most', async () => {
    vouchers = [
      lookupRow({ id: 'a', voucher_number: 'AN-2612-0010', status: 'redeemed', issued_at: '2026-12-10T10:00:00Z' }),
      lookupRow({ id: 'b', voucher_number: 'AN-2612-0009', status: 'issued', issued_at: '2026-12-09T10:00:00Z' }),
      lookupRow({ id: 'c', voucher_number: 'AN-2612-0008', status: 'issued', expiry_date: '2020-01-01', issued_at: '2026-12-08T10:00:00Z' }),
      lookupRow({ id: 'd', voucher_number: 'AN-2612-0007', status: 'issued', issued_at: '2026-12-07T10:00:00Z' }),
      lookupRow({ id: 'e', voucher_number: 'AN-2612-0006', status: 'cancelled', issued_at: '2026-12-06T10:00:00Z' }),
      ...Array.from({ length: 8 }, (_unused, index) => lookupRow({ id: `x${index}`, voucher_number: `AN-2611-00${10 + index}`, status: 'expired', issued_at: '2026-11-01T10:00:00Z' })),
    ]
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    const answer = await (await POST(post('/api/till/foh/vouchers/find', { name: 'jane' }), {})).json()
    const numbers = answer.data.map((item: { number: string }) => item.number)

    expect(numbers).toHaveLength(10)
    expect(numbers.slice(0, 5)).toEqual(['AN-2612-0009', 'AN-2612-0007', 'AN-2612-0010', 'AN-2612-0008', 'AN-2612-0006'])
    const [call] = lookupCalls()
    expect(call.order).toEqual([['issued_at', { ascending: false, nullsFirst: false }]])
    expect(call.limit).toBeGreaterThan(10)
  })

  // Found in review, 16 December 2026: with 200 newer vouchers redeemed or cancelled, an older one still usable
  // fell outside the read and the till showed only vouchers it could not take.
  it('finds an older usable voucher even when the newest 200 are all used, and shows it first', async () => {
    const used = Array.from({ length: 200 }, (_unused, index) =>
      lookupRow({ id: `r${index}`, voucher_number: `AN-2612-${String(1000 + index)}`, status: 'redeemed', issued_at: '2026-12-10T10:00:00Z' }))
    const older = lookupRow({ id: 'old', voucher_number: 'AN-2601-0001', status: 'issued', issued_at: '2026-01-05T10:00:00Z' })
    world.respond = (call) => {
      if (call.table === 'vouchers' && call.columns.startsWith('customer_id,')) {
        return { data: customers.map((customer) => ({ customer_id: customer.id, customers: customer })), error: null }
      }
      // The database's own filters: only the read for issued vouchers can see the older one.
      if (call.filters.some(([name, column, value]) => name === 'eq' && column === 'status' && value === 'issued')) {
        return { data: [older], error: null }
      }
      return { data: used, error: null }
    }
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    const answer = await (await POST(post('/api/till/foh/vouchers/find', { name: 'jane' }), {})).json()

    expect(answer.data).toHaveLength(10)
    expect(answer.data[0].number).toBe('AN-2601-0001')
    const usable = lookupCalls().find((call) => call.filters.some(([name]) => name === 'eq'))
    expect(usable?.limit).toBe(10)
    expect(usable?.filters).toContainEqual(['or', expect.stringMatching(/^expiry_date\.is\.null,expiry_date\.gte\.\d{4}-\d{2}-\d{2}$/), null])
  })

  it.each([
    ['one letter', { name: 'j' }],
    ['spaces only', { name: '   ' }],
    ['81 characters', { name: 'a'.repeat(81) }],
    ['no name', {}],
  ])('answers 400 for %s', async (_label, payload) => {
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    const response = await POST(post('/api/till/foh/vouchers/find', payload), {})
    expect(response.status).toBe(400)
    expect(world.calls).toHaveLength(0)
  })

  it('fails closed with a 500 when either lookup fails', async () => {
    world.respond = (call) => (call.columns.startsWith('customer_id,') ? { data: null, error: { message: 'boom' } } : { data: [], error: null })
    const { POST } = await import('@/app/api/till/foh/vouchers/find/route')
    expect((await POST(post('/api/till/foh/vouchers/find', { name: 'jane' }), {})).status).toBe(500)
    world.respond = (call) => (call.columns.startsWith('customer_id,') ? { data: customers.map((customer) => ({ customer_id: customer.id, customers: customer })), error: null } : { data: null, error: { message: 'boom' } })
    expect((await POST(post('/api/till/foh/vouchers/find', { name: 'jane' }), {})).status).toBe(500)
  })
})
