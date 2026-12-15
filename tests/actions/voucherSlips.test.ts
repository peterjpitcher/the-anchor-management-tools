import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { createSlipSupabase, type FakeCall, type FakeRpcCall, type Responder } from '../helpers/slipSupabase'

/**
 * Vouchers made on demand and printed at the bar (A19), the staff side: make one, ask the till to print one,
 * read how that went, set the words a type prints. The database is a recording fake; nothing real is reached.
 */

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/lib/dateUtils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/dateUtils')>()
  return { ...actual, getTodayIsoDate: () => '2026-12-15' }
})

import {
  createSlipVoucher,
  getSlipCreateContext,
  getVoucherPrintState,
  requestVoucherPrint,
  updateVoucherTypeSlipText,
} from '@/app/actions/voucher-slips'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'

const mockedCreateClient = createClient as unknown as Mock
const mockedAdmin = createAdminClient as unknown as Mock
const mockedPermission = checkUserPermission as unknown as Mock
const mockedAudit = logAuditEvent as unknown as Mock

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111'
const EVENT_ID = '22222222-2222-4222-8222-222222222222'
const NUMBER = 'AN-2612-0042'

let calls: FakeCall[]
let rpcCalls: FakeRpcCall[]
let respond: Responder
let rpcAnswer: (name: string, args: Record<string, unknown>) => { data: unknown; error: unknown }

function useDatabase(): void {
  mockedAdmin.mockReturnValue(
    createSlipSupabase({ calls, rpcCalls, respond: (call) => respond(call), rpc: (name, args) => rpcAnswer(name, args) })
  )
}

function signedIn(allowed: Array<'create' | 'manage'>): void {
  mockedCreateClient.mockResolvedValue({
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: { id: 'user-1', email: 'mo@example.com', user_metadata: { full_name: 'Mo Manager' } } },
        error: null,
      }),
    },
  })
  mockedPermission.mockImplementation(async (_module: string, action: string) => allowed.includes(action as 'create' | 'manage'))
}

const GOOD_VOUCHER_ROW = {
  id: 'v-1',
  voucher_number: NUMBER,
  qr_code: 'a'.repeat(32),
  type_id: 'food-10',
  status: 'issued',
  expiry_date: '2027-01-14',
  terms_version: 'v2.1',
  customer_id: CUSTOMER_ID,
  customer: { first_name: 'Sam', last_name: 'Jones' },
  voucher_type: {
    id: 'food-10',
    copy: { prize: '£10 towards food' },
    slip_text: '£10 towards food from our menu. Not for drinks.',
    alcohol: false,
    requires_booking: false,
  },
}

function inserts(table: string): FakeCall[] {
  return calls.filter((call) => call.table === table && call.op === 'insert')
}

beforeEach(() => {
  vi.clearAllMocks()
  calls = []
  rpcCalls = []
  respond = () => ({ data: null, error: null })
  rpcAnswer = () => ({
    data: { success: true, replay: false, voucher: { id: 'v-1', voucher_number: NUMBER } },
    error: null,
  })
  signedIn(['create', 'manage'])
  useDatabase()
})

const KEY = '33333333-3333-4333-8333-333333333333'

const INPUT = {
  createKey: KEY,
  typeId: 'food-10',
  customerId: CUSTOMER_ID,
  eventId: null,
  wonAtLabel: 'Quiz raffle',
  days: 30 as const,
  printAtBar: true,
}

describe('createSlipVoucher', () => {
  it('makes the voucher with the signed-in user as approver, a London expiry 30 days out and the key it was given', async () => {
    respond = (call) => (call.table === 'employees' ? { data: { employee_id: 'emp-9' }, error: null } : { data: null, error: null })

    const result = await createSlipVoucher(INPUT)

    expect(result).toEqual({ success: true, data: { voucherNumber: NUMBER, printRequested: true } })
    expect(rpcCalls).toHaveLength(1)
    const args = rpcCalls[0].args
    expect(rpcCalls[0].name).toBe('voucher_create_issued')
    expect(args).toMatchObject({
      p_type_id: 'food-10',
      p_customer_id: CUSTOMER_ID,
      p_event_id: null,
      p_won_at_label: 'Quiz raffle',
      p_expiry_date: '2027-01-14',
      p_london_today: '2026-12-15',
      p_source: 'management',
      p_actor_employee_id: 'emp-9',
      p_actor_user_id: 'user-1',
      p_actor_name: 'Mo Manager',
      p_approver_employee_id: null,
      p_approver_user_id: 'user-1',
      p_approver_name: 'Mo Manager',
    })
    expect(args.p_create_key).toBe(KEY)
    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'create_slip', resource_id: 'v-1' }))
  })

  it('works out 60 and 90 days from the same reading of today', async () => {
    await createSlipVoucher({ ...INPUT, days: 60 })
    await createSlipVoucher({ ...INPUT, days: 90 })
    expect(rpcCalls.map((call) => call.args.p_expiry_date)).toEqual(['2027-02-13', '2027-03-15'])
    expect(rpcCalls.every((call) => call.args.p_london_today === '2026-12-15')).toBe(true)
  })

  it('passes the same key through on every call, and refuses a missing or malformed key', async () => {
    await createSlipVoucher(INPUT)
    await createSlipVoucher(INPUT)
    expect(rpcCalls[0].args.p_create_key).toBe(KEY)
    expect(rpcCalls[1].args.p_create_key).toBe(KEY)

    rpcCalls.length = 0
    const bad = await createSlipVoucher({ ...INPUT, createKey: 'not-a-uuid' })
    expect(bad.error).toBeTruthy()
    expect(rpcCalls).toHaveLength(0)
  })

  it('makes one voucher and one print request when the same key is sent twice (a retry is a replay)', async () => {
    let made = false
    rpcAnswer = () => {
      const replay = made
      made = true
      return { data: { success: true, replay, voucher: { id: 'v-1', voucher_number: NUMBER } }, error: null }
    }
    // The first press queues a request; from then on one exists.
    respond = (call) =>
      call.table === 'voucher_print_requests' && call.op === 'select'
        ? { data: inserts('voucher_print_requests').length > 0 ? [{ id: 'req-1' }] : [], error: null }
        : { data: null, error: null }

    const first = await createSlipVoucher(INPUT)
    const second = await createSlipVoucher(INPUT)

    expect(first).toEqual({ success: true, data: { voucherNumber: NUMBER, printRequested: true } })
    expect(second).toEqual({ success: true, data: { voucherNumber: NUMBER, printRequested: true } })
    expect(inserts('voucher_print_requests')).toHaveLength(1)
    expect(mockedAudit.mock.calls.filter(([entry]) => entry.operation_type === 'create_slip')).toHaveLength(1)
  })

  it('on a replay with no request ever saved, inserts none and says none was requested', async () => {
    rpcAnswer = () => ({ data: { success: true, replay: true, voucher: { id: 'v-1', voucher_number: NUMBER } }, error: null })
    respond = () => ({ data: [], error: null })

    const result = await createSlipVoucher(INPUT)

    expect(result).toEqual({ success: true, data: { voucherNumber: NUMBER, printRequested: false } })
    expect(inserts('voucher_print_requests')).toHaveLength(0)
    expect(mockedAudit).not.toHaveBeenCalled()
  })

  it('queues a first print request when asked, and none when not', async () => {
    await createSlipVoucher(INPUT)
    expect(inserts('voucher_print_requests')[0].values).toEqual({
      voucher_id: 'v-1',
      kind: 'first',
      asked_by_user_id: 'user-1',
      asked_by_name: 'Mo Manager',
    })

    calls.length = 0
    const result = await createSlipVoucher({ ...INPUT, printAtBar: false })
    expect(result.data).toEqual({ voucherNumber: NUMBER, printRequested: false })
    expect(inserts('voucher_print_requests')).toHaveLength(0)
  })

  it('succeeds with a warning, not an error, when the voucher exists but the request cannot be saved', async () => {
    respond = (call) =>
      call.table === 'voucher_print_requests' ? { data: null, error: { message: 'db down' } } : { data: null, error: null }

    const result = await createSlipVoucher(INPUT)

    expect(result.success).toBe(true)
    expect(result.error).toBeUndefined()
    expect(result.data?.voucherNumber).toBe(NUMBER)
    expect(result.data?.printRequested).toBe(false)
    expect(result.data?.printWarning).toMatch(/Open it and press Print at the bar/)
  })

  it('refuses a user without create permission and touches nothing', async () => {
    signedIn(['manage'])
    const result = await createSlipVoucher(INPUT)
    expect(result.error).toMatch(/permission/i)
    expect(rpcCalls).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it('refuses nobody signed in', async () => {
    mockedCreateClient.mockResolvedValue({ auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }) } })
    const result = await createSlipVoucher(INPUT)
    expect(result.error).toMatch(/permission/i)
    expect(rpcCalls).toHaveLength(0)
  })

  it('answers the daily limit with the till wording', async () => {
    rpcAnswer = () => ({ data: { success: false, error_code: 'DAILY_LIMIT', current_status: null, message: 'x' }, error: null })
    const result = await createSlipVoucher(INPUT)
    expect(result.error).toBe('That manager has approved 20 vouchers today, the most allowed. Ask another manager.')
    expect(inserts('voucher_print_requests')).toHaveLength(0)
  })

  it('says what could not be found, not "No voucher found"', async () => {
    rpcAnswer = () => ({
      data: { success: false, error_code: 'NOT_FOUND', current_status: null, message: 'That customer could not be found' },
      error: null,
    })
    const result = await createSlipVoucher(INPUT)
    expect(result.error).toBe('That customer could not be found')
  })

  it('maps a type with no slip words to the till wording', async () => {
    rpcAnswer = () => ({ data: { success: false, error_code: 'TYPE_NOT_PRINTABLE', message: 'x' }, error: null })
    expect((await createSlipVoucher(INPUT)).error).toBe('This voucher type cannot be printed on the till yet.')
  })

  it('refuses without a customer and says to find one first', async () => {
    const result = await createSlipVoucher({ ...INPUT, customerId: '' })
    expect(result.error).toBe('Find the customer first.')
    expect(rpcCalls).toHaveLength(0)
  })

  it('refuses when neither an event nor words say where it was won', async () => {
    const result = await createSlipVoucher({ ...INPUT, wonAtLabel: '  ', eventId: null })
    expect(result.error).toMatch(/where the voucher was won/)
    expect(rpcCalls).toHaveLength(0)
  })

  it('accepts an event with no typed words', async () => {
    const result = await createSlipVoucher({ ...INPUT, wonAtLabel: null, eventId: EVENT_ID })
    expect(result.success).toBe(true)
    expect(rpcCalls[0].args).toMatchObject({ p_event_id: EVENT_ID, p_won_at_label: null })
  })

  it('refuses a length other than 30, 60 or 90 days', async () => {
    const result = await createSlipVoucher({ ...INPUT, days: 45 as unknown as 30 })
    expect(result.error).toBeTruthy()
    expect(rpcCalls).toHaveLength(0)
  })

  it('answers a database failure with a plain message and queues nothing', async () => {
    rpcAnswer = () => ({ data: null, error: { message: 'connection reset' } })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const result = await createSlipVoucher(INPUT)
    expect(result.error).toBe('Something went wrong talking to the database. Please try again.')
    expect(inserts('voucher_print_requests')).toHaveLength(0)
  })

  it('carries on with no actor employee when the user is not an employee', async () => {
    respond = (call) => (call.table === 'employees' ? { data: null, error: null } : { data: null, error: null })
    await createSlipVoucher(INPUT)
    expect(rpcCalls[0].args.p_actor_employee_id).toBeNull()
  })
})

describe('requestVoucherPrint', () => {
  function database(
    overrides: {
      voucher?: Record<string, unknown> | null
      latest?: Record<string, unknown> | null
      insertError?: boolean | { code: string; message: string }
      madeHere?: boolean
      printedBefore?: boolean
    } = {}
  ): void {
    respond = (call) => {
      if (call.table === 'vouchers' && call.columns === 'approved_by_user_id') {
        return { data: { approved_by_user_id: overrides.madeHere === false ? null : 'user-0' }, error: null }
      }
      if (call.table === 'vouchers') {
        return { data: overrides.voucher === undefined ? GOOD_VOUCHER_ROW : overrides.voucher, error: null }
      }
      if (call.table === 'voucher_print_requests' && call.op === 'select') {
        if (call.filters.some(([, column, value]) => column === 'state' && value === 'printed')) {
          return { data: overrides.printedBefore ? [{ id: 'r-p' }] : [], error: null }
        }
        return { data: overrides.latest ? [overrides.latest] : [], error: null }
      }
      if (call.table === 'voucher_print_requests' && call.op === 'insert') {
        if (!overrides.insertError) return { data: { id: 'req-1' }, error: null }
        return { data: null, error: overrides.insertError === true ? { message: 'x' } : overrides.insertError }
      }
      return { data: null, error: null }
    }
  }

  it('queues a reprint request and logs one reprinted event', async () => {
    database({ printedBefore: true })
    const result = await requestVoucherPrint({ number: NUMBER })

    expect(result).toEqual({ success: true, data: { requestId: 'req-1' } })
    expect(inserts('voucher_print_requests')[0].values).toEqual({
      voucher_id: 'v-1',
      kind: 'reprint',
      asked_by_user_id: 'user-1',
      asked_by_name: 'Mo Manager',
    })
    const events = inserts('voucher_events')
    expect(events).toHaveLength(1)
    expect(events[0].values).toEqual({
      voucher_id: 'v-1',
      action: 'reprinted',
      actor_user_id: 'user-1',
      actor_employee_id: null,
      actor_name: 'Mo Manager',
      source: 'management',
      detail: { request_id: 'req-1', channel: 'bar printer request' },
    })
  })

  it('queues a first request, with no reprinted event, for a voucher made here that has never printed', async () => {
    database()
    const result = await requestVoucherPrint({ number: NUMBER })

    expect(result).toEqual({ success: true, data: { requestId: 'req-1' } })
    expect(inserts('voucher_print_requests')[0].values).toMatchObject({ kind: 'first' })
    expect(inserts('voucher_events')).toHaveLength(0)
    expect(mockedAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_type: 'request_print',
        additional_info: expect.objectContaining({ kind: 'first', request_id: 'req-1' }),
      })
    )
  })

  it('queues a reprint, with the event, for a voucher not made in the app even if it never printed', async () => {
    database({ madeHere: false })
    await requestVoucherPrint({ number: NUMBER })
    expect(inserts('voucher_print_requests')[0].values).toMatchObject({ kind: 'reprint' })
    expect(inserts('voucher_events')).toHaveLength(1)
    expect(mockedAudit).toHaveBeenCalledWith(
      expect.objectContaining({ additional_info: expect.objectContaining({ kind: 'reprint', event_logged: true }) })
    )
  })

  it('closes this voucher\'s unanswered requests over 15 minutes old before it inserts', async () => {
    database()
    const before = Date.now()
    await requestVoucherPrint({ number: NUMBER })

    const updates = calls.filter((call) => call.table === 'voucher_print_requests' && call.op === 'update')
    expect(updates).toHaveLength(2)
    for (const update of updates) {
      expect(update.values).toMatchObject({ state: 'not_printed', reason: 'No answer from the till' })
      expect(typeof (update.values as { finished_at: string }).finished_at).toBe('string')
      expect(update.filters).toContainEqual(['eq', 'voucher_id', 'v-1'])
    }
    const waiting = updates.find((u) => u.filters.some(([, c, v]) => c === 'state' && v === 'waiting'))
    const taken = updates.find((u) => u.filters.some(([, c, v]) => c === 'state' && v === 'taken'))
    const waitingCut = Date.parse(String(waiting?.filters.find(([n, c]) => n === 'lt' && c === 'asked_at')?.[2]))
    const takenCut = Date.parse(String(taken?.filters.find(([n, c]) => n === 'lt' && c === 'taken_at')?.[2]))
    expect(before - waitingCut).toBeGreaterThanOrEqual(15 * 60 * 1000 - 1)
    expect(before - takenCut).toBeGreaterThanOrEqual(15 * 60 * 1000 - 1)
    const order = calls.map((call) => `${call.table}:${call.op}`)
    expect(order.lastIndexOf('voucher_print_requests:update')).toBeLessThan(order.indexOf('voucher_print_requests:insert'))
  })

  it('answers the already-waiting message when the database refuses a second active request (23505)', async () => {
    database({ insertError: { code: '23505', message: 'duplicate key value violates unique constraint "uq_voucher_print_requests_active"' } })
    const result = await requestVoucherPrint({ number: NUMBER })
    expect(result.error).toBe('A print request for this voucher is already waiting for the till.')
    expect(inserts('voucher_events')).toHaveLength(0)
  })

  it('also lets a manager without create permission ask', async () => {
    signedIn(['manage'])
    database()
    expect((await requestVoucherPrint({ number: NUMBER })).success).toBe(true)
  })

  it('refuses a user with neither create nor manage', async () => {
    signedIn([])
    database()
    const result = await requestVoucherPrint({ number: NUMBER })
    expect(result.error).toMatch(/permission/i)
    expect(calls).toHaveLength(0)
  })

  it('refuses a voucher that is not there', async () => {
    database({ voucher: null })
    expect((await requestVoucherPrint({ number: NUMBER })).error).toBe('No voucher with that number was found.')
  })

  it.each([
    ['redeemed', /already been used/],
    ['expired', /expired/],
    ['cancelled', /cancelled/],
    ['replaced', /replaced/],
    ['generated', /not been handed out/],
  ])('refuses a %s voucher', async (status, message) => {
    database({ voucher: { ...GOOD_VOUCHER_ROW, status } })
    const result = await requestVoucherPrint({ number: NUMBER })
    expect(result.error).toMatch(message)
    expect(inserts('voucher_print_requests')).toHaveLength(0)
  })

  it('refuses an issued voucher past its London use by date', async () => {
    database({ voucher: { ...GOOD_VOUCHER_ROW, expiry_date: '2026-12-14' } })
    expect((await requestVoucherPrint({ number: NUMBER })).error).toBe('This voucher has expired.')
    // On the day itself it can still be printed.
    database({ voucher: { ...GOOD_VOUCHER_ROW, expiry_date: '2026-12-15' } })
    expect((await requestVoucherPrint({ number: NUMBER })).success).toBe(true)
  })

  it('asks for a customer first when there is none', async () => {
    database({ voucher: { ...GOOD_VOUCHER_ROW, customer_id: null, customer: null } })
    const result = await requestVoucherPrint({ number: NUMBER })
    expect(result.error).toBe('Find the customer first.')
    expect(inserts('voucher_print_requests')).toHaveLength(0)
  })

  it('refuses a type with no words for the slip', async () => {
    database({ voucher: { ...GOOD_VOUCHER_ROW, voucher_type: { ...GOOD_VOUCHER_ROW.voucher_type, slip_text: null } } })
    expect((await requestVoucherPrint({ number: NUMBER })).error).toBe('This voucher type cannot be printed on the till yet.')
  })

  it('refuses while a request is still waiting', async () => {
    const justNow = new Date().toISOString()
    database({ latest: { id: 'r-0', kind: 'first', state: 'waiting', asked_at: justNow, taken_at: null, finished_at: null, reason: null } })
    const result = await requestVoucherPrint({ number: NUMBER })
    expect(result.error).toBe('A print request for this voucher is already waiting for the till.')
    expect(inserts('voucher_print_requests')).toHaveLength(0)
    expect(inserts('voucher_events')).toHaveLength(0)
  })

  it('refuses while a request has been taken and is under 15 minutes old', async () => {
    const justNow = new Date().toISOString()
    database({ latest: { id: 'r-0', kind: 'first', state: 'taken', asked_at: justNow, taken_at: justNow, finished_at: null, reason: null } })
    expect((await requestVoucherPrint({ number: NUMBER })).error).toMatch(/already waiting/)
  })

  it('allows another request once the last one is over 15 minutes old, so a switched-off till does not block the button', async () => {
    const old = new Date(Date.now() - 16 * 60 * 1000).toISOString()
    database({ latest: { id: 'r-0', kind: 'first', state: 'waiting', asked_at: old, taken_at: null, finished_at: null, reason: null } })
    expect((await requestVoucherPrint({ number: NUMBER })).success).toBe(true)
  })

  it('allows another request after one that printed or failed', async () => {
    const justNow = new Date().toISOString()
    database({ latest: { id: 'r-0', kind: 'first', state: 'printed', asked_at: justNow, taken_at: justNow, finished_at: justNow, reason: null } })
    expect((await requestVoucherPrint({ number: NUMBER })).success).toBe(true)
  })

  it('fails visibly, logging no event, when the request cannot be saved', async () => {
    database({ insertError: true })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const result = await requestVoucherPrint({ number: NUMBER })
    expect(result.error).toBe('Could not send the request to the till. Please try again.')
    expect(inserts('voucher_events')).toHaveLength(0)
  })

  it('refuses a number that is not a full voucher number', async () => {
    database()
    expect((await requestVoucherPrint({ number: '42' })).error).toMatch(/full voucher number/)
    expect(calls).toHaveLength(0)
  })
})

describe('getVoucherPrintState', () => {
  it('returns the latest request as a state', async () => {
    const finished = '2026-12-15T14:32:00.000Z'
    respond = (call) =>
      call.table === 'vouchers'
        ? { data: { id: 'v-1' }, error: null }
        : { data: [{ id: 'r-1', kind: 'first', state: 'printed', asked_at: finished, taken_at: finished, finished_at: finished, reason: null }], error: null }
    const result = await getVoucherPrintState(NUMBER)
    expect(result).toEqual({ success: true, data: { state: 'printed', at: finished } })
  })

  it('returns null when nothing was ever requested', async () => {
    respond = (call) => (call.table === 'vouchers' ? { data: { id: 'v-1' }, error: null } : { data: [], error: null })
    expect(await getVoucherPrintState(NUMBER)).toEqual({ success: true, data: null })
  })

  it('refuses without a permission', async () => {
    signedIn([])
    expect((await getVoucherPrintState(NUMBER)).error).toMatch(/permission/i)
  })

  it('fails visibly when the read fails', async () => {
    respond = (call) => (call.table === 'vouchers' ? { data: { id: 'v-1' }, error: null } : { data: null, error: { message: 'x' } })
    expect((await getVoucherPrintState(NUMBER)).error).toBe('Could not check earlier print requests.')
  })
})

describe('updateVoucherTypeSlipText', () => {
  it('saves trimmed words and logs it', async () => {
    respond = () => ({ data: { id: 'food-10' }, error: null })
    const result = await updateVoucherTypeSlipText({ typeId: 'food-10', slipText: '  £10 towards food.  ' })
    expect(result).toEqual({ success: true, data: { slipText: '£10 towards food.' } })
    const update = calls.find((call) => call.op === 'update')!
    expect(update.table).toBe('voucher_types')
    expect(update.values).toEqual({ slip_text: '£10 towards food.' })
    expect(update.filters).toContainEqual(['eq', 'id', 'food-10'])
    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'update_slip_text' }))
  })

  it('clears the words when empty', async () => {
    respond = () => ({ data: { id: 'food-10' }, error: null })
    const result = await updateVoucherTypeSlipText({ typeId: 'food-10', slipText: '   ' })
    expect(result.data).toEqual({ slipText: null })
    expect(calls.find((call) => call.op === 'update')!.values).toEqual({ slip_text: null })
  })

  it('refuses more than 140 characters and writes nothing', async () => {
    const result = await updateVoucherTypeSlipText({ typeId: 'food-10', slipText: 'a'.repeat(141) })
    expect(result.error).toMatch(/140/)
    expect(calls).toHaveLength(0)
  })

  it('needs manage, not only create', async () => {
    signedIn(['create'])
    const result = await updateVoucherTypeSlipText({ typeId: 'food-10', slipText: 'Words.' })
    expect(result.error).toMatch(/permission/i)
    expect(calls).toHaveLength(0)
  })

  it('says when the type does not exist', async () => {
    respond = () => ({ data: null, error: null })
    expect((await updateVoucherTypeSlipText({ typeId: 'nope', slipText: 'Words.' })).error).toBe('Voucher type not found.')
  })

  it('fails visibly when the save fails', async () => {
    respond = () => ({ data: null, error: { message: 'x' } })
    expect((await updateVoucherTypeSlipText({ typeId: 'food-10', slipText: 'Words.' })).error).toBe('Could not save the words. Try again.')
  })
})

describe('getSlipCreateContext', () => {
  it('lists printable types, marks a type with no words as not available, and returns today events', async () => {
    respond = (call) => {
      if (call.table === 'voucher_types') {
        return {
          data: [
            { id: 'food-10', display_title: '£10 food', value_pence: 1000, slip_text: '£10 towards food.' },
            { id: 'drinks-10', display_title: '£10 drinks', value_pence: 1000, slip_text: null },
          ],
          error: null,
        }
      }
      return { data: [{ id: EVENT_ID, name: 'Quiz', date: '2026-12-15', time: '19:30:00' }], error: null }
    }
    const result = await getSlipCreateContext()
    expect(result.data?.types).toEqual([
      { id: 'food-10', displayTitle: '£10 food', valuePence: 1000, printable: true, reason: null },
      { id: 'drinks-10', displayTitle: '£10 drinks', valuePence: 1000, printable: false, reason: 'It has no words for the printed slip yet.' },
    ])
    expect(result.data?.events).toHaveLength(1)
    // Only active, non-emailed-only types are asked for.
    const typeQuery = calls.find((call) => call.table === 'voucher_types')!
    expect(typeQuery.filters).toEqual(expect.arrayContaining([['eq', 'active', true], ['eq', 'digital_only', false]]))
  })

  it('refuses without a permission', async () => {
    signedIn([])
    expect((await getSlipCreateContext()).error).toMatch(/permission/i)
  })
})
