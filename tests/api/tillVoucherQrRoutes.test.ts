import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import answer from '../fixtures/voucher-offer-answer.json'

/**
 * A14: the till's exact lookup of a voucher by its QR code, and the till's undo. The real key guard
 * and tillFoh wrapper run (the key lookup is faked); the FOH permission check and the database are
 * stand-ins, so nothing here reaches a real database.
 */

type KeyRow = { id: string; name: string; permissions: string[]; rate_limit: number; is_active: boolean; expires_at: string | null }

const CODE = '0123456789abcdef0123456789abcdef'
const EMPLOYEE_ID = '33333333-3333-4333-8333-333333333333'
const FOH_LOGIN = '11111111-2222-4333-8444-555555555555'
const TILL_KEY: KeyRow = { id: 'key-1', name: 'Till', permissions: ['till:foh'], rate_limit: 100000, is_active: true, expires_at: null }

const state = vi.hoisted(() => ({
  keyRows: [] as Array<Record<string, unknown>>,
  voucherRows: [] as Array<Record<string, unknown>>,
  voucherError: null as unknown,
  replacements: [] as Array<{ id: string; voucher_number: string }>,
  employee: null as null | Record<string, unknown>,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  rpcResult: { data: null as unknown, error: null as unknown },
  selects: [] as Array<{ table: string; columns: string; filters: Array<[string, unknown]> }>,
}))

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => undefined }) }))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'api_keys') {
        const lookup: Record<string, unknown> = {}
        lookup.select = () => lookup
        lookup.eq = () => lookup
        lookup.then = (resolve: (value: unknown) => unknown) => resolve({ data: state.keyRows, error: null })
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
        return { select: () => count, insert: async () => ({ error: null }) }
      }
      throw new Error(`Unexpected table in test: ${table}`)
    },
  }),
}))

vi.mock('@/lib/mcp/acting-session', () => ({ createActingClient: vi.fn(async (userId: string) => ({ actingAs: userId })) }))

function fakeSupabase() {
  return {
    from: (table: string) => {
      const record = { table, columns: '', filters: [] as Array<[string, unknown]> }
      state.selects.push(record)
      const query: Record<string, unknown> = {}
      query.select = (columns: string) => {
        record.columns = columns
        return query
      }
      query.eq = (column: string, value: unknown) => {
        record.filters.push([column, value])
        return query
      }
      query.ilike = (column: string, value: unknown) => {
        record.filters.push([column, value])
        return query
      }
      query.in = (): unknown => (table === 'employees' ? query : Promise.resolve({ data: state.replacements, error: null }))
      query.order = () => query
      query.limit = async () => ({ data: state.voucherRows, error: state.voucherError })
      query.maybeSingle = async () => {
        if (table === 'employees') return { data: state.employee, error: null }
        return { data: state.voucherRows[0] ?? null, error: state.voucherError }
      }
      return query
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ name, args })
      return state.rpcResult
    },
  }
}

vi.mock('@/lib/foh/api-auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/foh/api-auth')>()
  return {
    ...original,
    requireFohVoucherPermission: vi.fn(async () => ({ ok: true, supabase: fakeSupabase(), userId: FOH_LOGIN })),
  }
})

const voucherRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'voucher-1',
  voucher_number: 'AN-2612-0001',
  type_id: 'test_type',
  status: 'issued',
  value_pence: 1000,
  issued_at: '2026-12-01T12:00:00Z',
  issued_by_name: 'Test Person',
  won_at_label: 'Quiz night',
  expiry_date: '2099-01-01',
  redeemed_at: null,
  redeemed_by_name: null,
  cancelled_at: null,
  cancelled_reason: null,
  replaced_by_id: null,
  customer: null,
  batch: { pdf_status: 'ready', digital: false, type_definitions: null },
  voucher_type: {
    display_title: 'Test voucher',
    entitlement_html: '<p>Test</p>',
    alcohol: false,
    requires_booking: false,
    value_pence: 1000,
    discount_kind: 'fixed',
    percent_off: null,
    till_product_ids: [],
    till_category_codes: ['mains'],
    till_weekdays: [1, 2, 3, 4, 5],
    till_time_from: '12:00:00',
    till_time_to: '15:00:00',
    till_rules_text: 'Only on: Mains. Monday to Friday, 12:00 to 15:00.',
  },
  ...overrides,
})

let ip = 0
const get = (path: string) =>
  new NextRequest(`https://management.example.com${path}`, {
    method: 'GET',
    headers: { 'x-api-key': 'secret-key', 'x-forwarded-for': `10.0.0.${++ip}` },
  })
const post = (path: string, body: unknown) =>
  new NextRequest(`https://management.example.com${path}`, {
    method: 'POST',
    headers: { 'x-api-key': 'secret-key', 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

beforeEach(() => {
  state.keyRows = [TILL_KEY]
  state.voucherRows = [voucherRow()]
  state.voucherError = null
  state.replacements = []
  state.employee = { employee_id: EMPLOYEE_ID, first_name: 'Test', last_name: 'Person', preferred_name: null, status: 'Active', employment_end_date: null }
  state.rpcCalls = []
  state.rpcResult = { data: { success: true, voucher: { id: 'voucher-1', voucher_number: 'AN-2612-0001' } }, error: null }
  state.selects = []
  vi.stubEnv('TILL_FOH_USER_ID', FOH_LOGIN)
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/till/foh/vouchers/by-qr', () => {
  it('finds the one voucher by its code, with its rules', async () => {
    const { GET } = await import('@/app/api/till/foh/vouchers/by-qr/route')
    const response = await GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).toMatchObject({
      number: 'AN-2612-0001',
      status: 'issued',
      valuePence: 1000,
      percentOff: null,
      rules: {
        productIds: [],
        categoryCodes: ['mains'],
        weekdays: [1, 2, 3, 4, 5],
        timeFrom: '12:00',
        timeTo: '15:00',
        text: 'Only on: Mains. Monday to Friday, 12:00 to 15:00.',
      },
    })
    const vouchers = state.selects.find((s) => s.table === 'vouchers')
    expect(vouchers?.filters).toEqual([['qr_code', CODE]])
    expect(vouchers?.columns).toContain('till_rules_text')
  })

  it('sends rules as null for a type that has none', async () => {
    state.voucherRows = [
      voucherRow({
        voucher_type: {
          display_title: 'Plain', entitlement_html: '', alcohol: false, requires_booking: false, value_pence: 500,
          discount_kind: 'fixed', percent_off: null, till_product_ids: [], till_category_codes: [], till_weekdays: [],
          till_time_from: null, till_time_to: null, till_rules_text: null,
        },
      }),
    ]
    const { GET } = await import('@/app/api/till/foh/vouchers/by-qr/route')
    const body = await (await GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})).json()
    expect(body.data[0].rules).toBeNull()
  })

  it('answers 404 for a code that no voucher has', async () => {
    state.voucherRows = []
    const { GET } = await import('@/app/api/till/foh/vouchers/by-qr/route')
    const response = await GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ success: false, errorCode: 'NOT_FOUND' })
  })

  it.each([
    ['the voucher number', 'AN-2612-0001'],
    ['a bare code', CODE],
    ['another prefix', `ANV2-${CODE}`],
    ['nothing', ''],
  ])('answers 400 for %s instead of a code', async (_label, code) => {
    const { GET } = await import('@/app/api/till/foh/vouchers/by-qr/route')
    const response = await GET(get(`/api/till/foh/vouchers/by-qr?code=${encodeURIComponent(code)}`), {})
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR', message: 'That is not a voucher QR code.' })
    expect(state.selects.filter((s) => s.table === 'vouchers')).toHaveLength(0)
  })

  it('fails closed with a 500 when the database fails', async () => {
    state.voucherError = { message: 'boom' }
    const { GET } = await import('@/app/api/till/foh/vouchers/by-qr/route')
    const response = await GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})
    expect(response.status).toBe(500)
  })

  it('answers 429 once the minute is used up', async () => {
    const { GET } = await import('@/app/api/till/foh/vouchers/by-qr/route')
    const sameAddress = () =>
      new NextRequest('https://management.example.com/api/till/foh/vouchers/by-qr?code=bad', {
        method: 'GET',
        headers: { 'x-api-key': 'secret-key', 'x-forwarded-for': '10.9.9.9' },
      })
    let last = 0
    for (let i = 0; i < 121; i += 1) {
      last = (await GET(sameAddress(), {})).status
    }
    expect(last).toBe(429)
  })

  it('refuses a key that does not hold till:foh by name', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['*'] }]
    const { GET } = await import('@/app/api/till/foh/vouchers/by-qr/route')
    const response = await GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})
    expect(response.status).toBe(403)
    expect(state.selects).toHaveLength(0)
  })
})

const OFFER_TYPE_COLUMNS = {
  till_offer_kind: 'free',
  till_offer_percent: null,
  till_offer_max_items: 1,
  till_extra_with_category_codes: ['gin'],
  till_extra_product_ids: ['0c000000-0000-4000-8000-000000000002'],
}
const FREE_OFFER = {
  kind: 'free',
  percent: null,
  maxItems: 1,
  extra: { withCategoryCodes: ['gin'], productIds: ['0c000000-0000-4000-8000-000000000002'] },
}

describe('what a voucher takes off (offer), on both lookups', () => {
  const withOffer = (columns: Record<string, unknown>, snapshot: unknown = null) => {
    const base = voucherRow()
    return voucherRow({
      voucher_type: { ...(base.voucher_type as Record<string, unknown>), ...columns },
      batch: { pdf_status: 'ready', digital: false, type_definitions: snapshot },
    })
  }

  it('sends the offer from the live voucher type on the QR lookup and the number lookup', async () => {
    state.voucherRows = [withOffer(OFFER_TYPE_COLUMNS)]
    const lookup = await import('@/app/api/foh/vouchers/lookup/route')
    const byQr = await import('@/app/api/till/foh/vouchers/by-qr/route')

    const fromQr = await (await byQr.GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})).json()
    const fromNumber = await (await lookup.GET(get('/api/foh/vouchers/lookup?q=AN-2612-0001') as never)).json()

    expect(fromQr.data[0].offer).toStrictEqual(FREE_OFFER)
    expect(fromNumber.data[0].offer).toStrictEqual(FREE_OFFER)
    for (const select of state.selects.filter((s) => s.table === 'vouchers')) {
      expect(select.columns).toContain('till_offer_kind')
      expect(select.columns).toContain('till_extra_product_ids')
    }
  })

  it('sends offer null for a type with none, and for a row that has no offer columns at all', async () => {
    const byQr = await import('@/app/api/till/foh/vouchers/by-qr/route')
    for (const row of [withOffer({ till_offer_kind: null, till_extra_with_category_codes: [], till_extra_product_ids: [] }), voucherRow()]) {
      state.voucherRows = [row]
      const body = await (await byQr.GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})).json()
      expect(body.data[0].offer).toBeNull()
      expect('offer' in body.data[0]).toBe(true)
    }
  })

  it('reads the offer from the live type, never the batch snapshot that was printed with the card', async () => {
    const snapshot = { test_type: { display_title: 'Old', till_offer_kind: 'percent', till_offer_percent: 50, till_offer_max_items: null } }
    const byQr = await import('@/app/api/till/foh/vouchers/by-qr/route')

    state.voucherRows = [withOffer({ till_offer_kind: null }, snapshot)]
    const none = await (await byQr.GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})).json()
    expect(none.data[0].offer).toBeNull()

    state.voucherRows = [withOffer(OFFER_TYPE_COLUMNS, snapshot)]
    const live = await (await byQr.GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})).json()
    expect(live.data[0].offer).toStrictEqual(FREE_OFFER)
  })

  it('builds exactly the shared answer file\'s offer and rules from a row made to match it (the till reads the same file)', async () => {
    const item = answer.data[0]
    state.voucherRows = [
      voucherRow({
        voucher_number: item.number,
        type_id: item.typeId,
        value_pence: item.valuePence,
        issued_at: item.issuedAt,
        issued_by_name: item.issuedByName,
        won_at_label: item.wonAtLabel,
        expiry_date: item.expiryDate,
        batch: { pdf_status: 'ready', digital: false, type_definitions: null },
        voucher_type: {
          display_title: item.typeTitle,
          entitlement_html: item.entitlementHtml,
          alcohol: item.alcohol,
          requires_booking: false,
          value_pence: item.valuePence,
          discount_kind: 'fixed',
          percent_off: null,
          till_product_ids: item.rules.productIds,
          till_category_codes: item.rules.categoryCodes,
          till_weekdays: [],
          till_time_from: null,
          till_time_to: null,
          till_rules_text: item.rules.text,
          ...OFFER_TYPE_COLUMNS,
        },
      }),
    ]
    const byQr = await import('@/app/api/till/foh/vouchers/by-qr/route')
    const body = await (await byQr.GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})).json()

    expect(body.data[0].offer).toStrictEqual(item.offer)
    expect(body.data[0].rules).toStrictEqual(item.rules)
    // Every key the till reads is there; the age fields depend on today's date, so are left out.
    const { ageDays: _ageDays, ageLabel: _ageLabel, expiresInDays: _expiresInDays, ...stable } = item
    expect(body.data[0]).toMatchObject(stable)
    expect(Object.keys(body.data[0]).sort()).toEqual(Object.keys(item).sort())
  })
})

describe('the number lookup and the QR lookup give the same item', () => {
  it('builds one object for one row', async () => {
    const lookup = await import('@/app/api/foh/vouchers/lookup/route')
    const byQr = await import('@/app/api/till/foh/vouchers/by-qr/route')

    const fromNumber = await (
      await lookup.GET(get('/api/foh/vouchers/lookup?q=AN-2612-0001') as never)
    ).json()
    const fromQr = await (await byQr.GET(get(`/api/till/foh/vouchers/by-qr?code=ANV1-${CODE}`), {})).json()

    expect(fromNumber.data).toHaveLength(1)
    expect(fromQr.data[0]).toEqual(fromNumber.data[0])
  })
})

describe('POST /api/till/foh/vouchers/till-undo', () => {
  const body = {
    number: 'an-2612-0001',
    transactionRef: 'till:7:aaaaaaaa-0000-4000-8000-00000000000a',
    employeeId: EMPLOYEE_ID,
    idempotencyKey: 'undo-key-0001',
  }

  it('puts the voucher back through voucher_till_undo_redeem', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/till-undo/route')
    const response = await POST(post('/api/till/foh/vouchers/till-undo', body), {})

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ success: true })
    expect(state.rpcCalls).toEqual([
      {
        name: 'voucher_till_undo_redeem',
        args: {
          p_voucher_number: 'AN-2612-0001',
          p_transaction_ref: body.transactionRef,
          p_user_id: FOH_LOGIN,
          p_employee_id: EMPLOYEE_ID,
          p_actor_name: 'Test',
          p_idempotency_key: 'undo-key-0001',
        },
      },
    ])
  })

  it('answers 409 with the new message when the voucher was used on another order', async () => {
    state.rpcResult = { data: { success: false, error_code: 'TRANSACTION_MISMATCH', current_status: 'redeemed' }, error: null }
    const { POST } = await import('@/app/api/till/foh/vouchers/till-undo/route')
    const response = await POST(post('/api/till/foh/vouchers/till-undo', body), {})

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      success: false,
      errorCode: 'TRANSACTION_MISMATCH',
      currentStatus: 'redeemed',
      message: 'This voucher was used on a different order, so the till cannot put it back',
    })
  })

  it('answers 400 for an unknown employee and calls nothing', async () => {
    state.employee = null
    const { POST } = await import('@/app/api/till/foh/vouchers/till-undo/route')
    const response = await POST(post('/api/till/foh/vouchers/till-undo', body), {})

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ message: 'Select a current staff member' })
    expect(state.rpcCalls).toEqual([])
  })

  it.each([
    ['no reference', { ...body, transactionRef: '' }],
    ['a reference over 60 characters', { ...body, transactionRef: 'x'.repeat(61) }],
    ['a short key', { ...body, idempotencyKey: 'short' }],
    ['an employee that is not an id', { ...body, employeeId: 'nope' }],
    ['a half voucher number', { ...body, number: 'AN-2612' }],
  ])('answers 400 for %s', async (_label, bad) => {
    const { POST } = await import('@/app/api/till/foh/vouchers/till-undo/route')
    const response = await POST(post('/api/till/foh/vouchers/till-undo', bad), {})
    expect(response.status).toBe(400)
    expect(state.rpcCalls).toEqual([])
  })

  it('answers 400 for a body that is not JSON', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/till-undo/route')
    const response = await POST(post('/api/till/foh/vouchers/till-undo', 'not json'), {})
    expect(response.status).toBe(400)
  })

  it('fails visibly with a 500 when the database call fails', async () => {
    state.rpcResult = { data: null, error: { message: 'connection lost' } }
    const { POST } = await import('@/app/api/till/foh/vouchers/till-undo/route')
    const response = await POST(post('/api/till/foh/vouchers/till-undo', body), {})
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ success: false })
  })

  it('refuses a key that does not hold till:foh by name', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['read:events'] }]
    const { POST } = await import('@/app/api/till/foh/vouchers/till-undo/route')
    const response = await POST(post('/api/till/foh/vouchers/till-undo', body), {})
    expect(response.status).toBe(403)
    expect(state.rpcCalls).toEqual([])
  })
})

// The till says what a voucher now takes off its order (Peter, 8 December 2026).
describe('POST /api/till/foh/vouchers/till-worth', () => {
  const body = {
    number: 'an-2612-0001',
    transactionRef: 'till:7:aaaaaaaa-0000-4000-8000-00000000000a',
    employeeId: EMPLOYEE_ID,
    idempotencyKey: 'worth:aaaaaaaa-0000-4000-8000-00000000000b:1',
    redeemedValuePence: 600,
    revision: 1,
  }

  it('stores the new amount through voucher_till_set_redeemed_value', async () => {
    const { POST } = await import('@/app/api/till/foh/vouchers/till-worth/route')
    const response = await POST(post('/api/till/foh/vouchers/till-worth', body), {})

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ success: true })
    expect(state.rpcCalls).toEqual([
      {
        name: 'voucher_till_set_redeemed_value',
        args: {
          p_voucher_number: 'AN-2612-0001',
          p_transaction_ref: body.transactionRef,
          p_redeemed_value_pence: 600,
          p_revision: 1,
          p_user_id: FOH_LOGIN,
          p_employee_id: EMPLOYEE_ID,
          p_actor_name: 'Test',
          p_idempotency_key: body.idempotencyKey,
        },
      },
    ])
  })

  it.each(['TRANSACTION_MISMATCH', 'NOT_REDEEMED'])('answers 409 with the code %s for the till to stop sending', async (code) => {
    state.rpcResult = { data: { success: false, error_code: code, current_status: code === 'NOT_REDEEMED' ? 'issued' : 'redeemed' }, error: null }
    const { POST } = await import('@/app/api/till/foh/vouchers/till-worth/route')
    const response = await POST(post('/api/till/foh/vouchers/till-worth', body), {})

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ success: false, errorCode: code })
  })

  it.each([
    ['no amount', { ...body, redeemedValuePence: undefined }],
    ['a negative amount', { ...body, redeemedValuePence: -1 }],
    ['an amount in part pence', { ...body, redeemedValuePence: 6.5 }],
    ['an amount over 10,000 pounds', { ...body, redeemedValuePence: 1_000_001 }],
    ['no reference', { ...body, transactionRef: '' }],
    ['a short key', { ...body, idempotencyKey: 'short' }],
    ['a half voucher number', { ...body, number: 'AN-2612' }],
    ['no revision', { ...body, revision: undefined }],
    ['a revision of 0', { ...body, revision: 0 }],
  ])('answers 400 for %s and calls nothing', async (_label, bad) => {
    const { POST } = await import('@/app/api/till/foh/vouchers/till-worth/route')
    const response = await POST(post('/api/till/foh/vouchers/till-worth', bad), {})
    expect(response.status).toBe(400)
    expect(state.rpcCalls).toEqual([])
  })

  it('answers 400 for an unknown employee and calls nothing', async () => {
    state.employee = null
    const { POST } = await import('@/app/api/till/foh/vouchers/till-worth/route')
    const response = await POST(post('/api/till/foh/vouchers/till-worth', body), {})
    expect(response.status).toBe(400)
    expect(state.rpcCalls).toEqual([])
  })

  it('fails visibly with a 500 when the database call fails', async () => {
    state.rpcResult = { data: null, error: { message: 'connection lost' } }
    const { POST } = await import('@/app/api/till/foh/vouchers/till-worth/route')
    const response = await POST(post('/api/till/foh/vouchers/till-worth', body), {})
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ success: false })
  })

  it('refuses a key that does not hold till:foh by name', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['read:events'] }]
    const { POST } = await import('@/app/api/till/foh/vouchers/till-worth/route')
    const response = await POST(post('/api/till/foh/vouchers/till-worth', body), {})
    expect(response.status).toBe(403)
    expect(state.rpcCalls).toEqual([])
  })
})
