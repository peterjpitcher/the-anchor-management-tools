import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { keyState, type FakeAnswer, type FakeCall, type FakeRpcCall } from '../helpers/slipSupabase'

/**
 * Balance vouchers (Peter, 17 December 2026): the till asks for the balance voucher of a money voucher a
 * paid bill only part-used. The real key guard and tillFoh wrapper run (the key lookup is faked); the FOH
 * permission check and the database are recording stand-ins, so nothing here reaches a real database.
 */

const FOH_LOGIN = '11111111-2222-4333-8444-555555555555'
const EMPLOYEE = '33333333-3333-4333-8333-333333333333'
const CUSTOMER = '44444444-4444-4444-8444-444444444444'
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
const post = (body: unknown) =>
  new NextRequest('https://management.example.com/api/till/foh/vouchers/balance', {
    method: 'POST',
    headers: { 'x-api-key': 'secret-key', 'content-type': 'application/json', 'x-forwarded-for': `10.2.0.${++ip}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

const employeeRow = { employee_id: EMPLOYEE, first_name: 'Test', last_name: 'Person', preferred_name: null, status: 'Active', employment_end_date: null }

const balanceRow = {
  id: 'voucher-2',
  voucher_number: 'AN-2612-0043',
  qr_code: '0123456789abcdef0123456789abcdef',
  type_id: 'food-drink-25',
  status: 'issued',
  expiry_date: '2099-01-14',
  terms_version: 'v2.2',
  customer_id: CUSTOMER,
  value_pence: 1420,
  customer: { first_name: 'Fixture', last_name: 'Guest' },
  balance_of_id: 'voucher-1',
  voucher_type: {
    id: 'food-drink-25',
    copy: { prize: '&pound;25 to spend with us' },
    slip_text: '£25 towards food and drink.',
    alcohol: false,
    requires_booking: false,
    discount_kind: 'fixed',
    till_offer_kind: null,
    value_pence: 2500,
  },
}

const body = { number: 'AN-2612-0042', transactionRef: 'TILL-1518262', employeeId: EMPLOYEE, balancePence: 1420 }

beforeEach(() => {
  keyState.rows = [TILL_KEY]
  world.calls = []
  world.rpcCalls = []
  world.respond = (call) => {
    if (call.table === 'employees') return { data: employeeRow, error: null }
    // The slip row, then the old voucher's number read by id (no self-embed).
    if (call.table === 'vouchers' && call.single) return { data: balanceRow, error: null }
    if (call.table === 'vouchers') return { data: [{ id: 'voucher-1', voucher_number: 'AN-2612-0042' }], error: null }
    return { data: null, error: null }
  }
  world.rpc = () => ({ data: { success: true, replay: false, voucher: { id: 'voucher-2', voucher_number: 'AN-2612-0043' }, balance_pence: 1420 }, error: null })
  vi.stubEnv('TILL_FOH_USER_ID', FOH_LOGIN)
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/till/foh/vouchers/balance', () => {
  it('makes the balance voucher and answers the slip to print', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/balance/route')
    const response = await POST(post(body), {})
    const answer = await response.json()

    expect(response.status).toBe(200)
    expect(answer).toEqual({
      success: true,
      replay: false,
      voucher: {
        number: 'AN-2612-0043',
        qrCode: 'ANV1-0123456789abcdef0123456789abcdef',
        typeId: 'food-drink-25',
        prize: '£14.20 left to spend',
        slipText: '£14.20 towards food and drink, left from AN-2612-0042.',
        alcohol: false,
        requiresBooking: false,
        customerName: 'Fixture Guest',
        expiryDate: '2099-01-14',
        termsVersion: 'v2.2',
        partUse: true,
        balanceOf: 'AN-2612-0042',
      },
    })
    expect(world.rpcCalls).toHaveLength(1)
    expect(world.rpcCalls[0]).toMatchObject({
      name: 'voucher_till_issue_balance',
      args: {
        p_voucher_number: 'AN-2612-0042',
        p_transaction_ref: 'TILL-1518262',
        p_expected_balance_pence: 1420,
        p_user_id: FOH_LOGIN,
        p_employee_id: EMPLOYEE,
        p_actor_name: 'Test',
      },
    })
  })

  it('still asks when the person who took the voucher has left, as the till', async () => {
    world.respond = (call) =>
      call.table === 'vouchers'
        ? { data: call.single ? balanceRow : [{ id: 'voucher-1', voucher_number: 'AN-2612-0042' }], error: null }
        : { data: null, error: null }
    const { POST } = await import('@/app/api/till/foh/vouchers/balance/route')
    expect((await POST(post(body), {})).status).toBe(200)
    expect(world.rpcCalls[0]?.args).toMatchObject({ p_employee_id: null, p_actor_name: 'Till' })
  })

  it.each([
    ['BALANCE_MISMATCH', 409],
    ['NO_BALANCE', 409],
    ['NOT_MONEY', 409],
    ['TRANSACTION_MISMATCH', 409],
    ['NOT_FOUND', 404],
  ])('answers %s from the database as a refusal (%s)', async (code, status) => {
    world.rpc = () => ({ data: { success: false, error_code: code, current_status: 'redeemed' }, error: null })
    const { POST } = await import('@/app/api/till/foh/vouchers/balance/route')
    const response = await POST(post(body), {})
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ success: false, errorCode: code })
  })

  it('refuses a short number or a balance of nothing before asking the database', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/balance/route')
    expect((await POST(post({ ...body, number: '2612' }), {})).status).toBe(400)
    expect((await POST(post({ ...body, balancePence: 0 }), {})).status).toBe(400)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('fails with a 500 when the database fails', async () => {
    world.rpc = () => ({ data: null, error: { message: 'boom' } })
    const { POST } = await import('@/app/api/till/foh/vouchers/balance/route')
    expect((await POST(post(body), {})).status).toBe(500)
  })

  it('refuses a key that does not hold till:foh by name', async () => {
    keyState.rows = [{ ...TILL_KEY, permissions: ['*'] }]
    const { POST } = await import('@/app/api/till/foh/vouchers/balance/route')
    expect((await POST(post(body), {})).status).toBe(403)
    expect(world.rpcCalls).toHaveLength(0)
  })
})
