import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * The website-facing seasonal period endpoint.
 *
 * Two things here are worth more than the rest of the file put together:
 *
 *   1. THE TIE. The Christmas deposit is GBP 10 per head, which is exactly the existing
 *      15-or-more party rate. A party of 16 therefore comes to GBP 160 under BOTH rules, so a
 *      stacking bug would bill GBP 320 and look completely normal in casual testing, because
 *      every other figure on the page would still be right. It is asserted explicitly.
 *   2. AN INACTIVE PERIOD IS INERT. The seeded Christmas period ships switched off, so the
 *      endpoint must behave as though it does not exist: no question, no deposit, no menu.
 *      That is proved here at the HTTP boundary, not only in the resolver.
 */

type QueryResult = { data: unknown; error: unknown }

const state = {
  period: null as Record<string, unknown> | null,
  periodError: null as unknown,
  menu: [] as Record<string, unknown>[],
  menuError: null as unknown,
  /** The system_settings row as stored: the jsonb column wraps the value, {"value": true}. */
  settingsRow: { value: { value: true } } as Record<string, unknown> | null,
  settingsError: null as unknown,
  coursePolicy: null as unknown,
  depositError: null as unknown,
  /** The table_booking_max_party_online row, as stored. */
  partyLimitRow: { value: { value: 20 } } as Record<string, unknown> | null,
  /** The table_booking_max_party_christmas_online row, as stored (owner decision of 10 November 2026). */
  christmasLimitRow: { value: { value: 26 } } as Record<string, unknown> | null,
}

/** Every filter the route applies, so the test can prove the live-only query was really built. */
const calls = {
  tables: [] as string[],
  periodFilters: [] as string[],
  rpcs: [] as Array<{ name: string; args: Record<string, unknown> }>,
}

/**
 * Stands in for the database's resolve_table_booking_deposit, which the route now asks. It answers
 * from the TypeScript twin over the same stored rows (the two are pinned to agree by
 * the shared fixtures in scripts/testing/fixtures/table-booking-deposit-cases.json, run against both), in the database's shape:
 * error_code on a refusal, the kill switch read from the setting with a default of on.
 */
async function sqlDeposit(args: Record<string, unknown>): Promise<QueryResult> {
  if (state.depositError) return { data: null, error: state.depositError }
  const { resolveTableBookingDeposit } = await import('@/lib/table-bookings/period-deposit')
  const { mapBookingPeriodRow } = await import('@/lib/table-bookings/periods')
  const stored = state.settingsError ? null : state.settingsRow?.value
  const collect =
    typeof stored === 'boolean'
      ? stored
      : stored && typeof stored === 'object' && typeof (stored as { value?: unknown }).value === 'boolean'
        ? (stored as { value: boolean }).value
        : true
  const period =
    state.period && args.p_period_id === state.period.id
      ? mapBookingPeriodRow({ ...(state.period as Record<string, unknown>), menu_items: state.menu } as never)
      : null
  const result = resolveTableBookingDeposit({
    partySize: args.p_party_size as number,
    bookingDate: args.p_booking_date as string,
    period,
    periodAccepted: args.p_period_answer === true,
    collectPeriodDeposits: collect,
  })
  if (!result.ok) return { data: { ok: false, error_code: result.code }, error: null }
  const d = result.deposit
  return {
    data: {
      ok: true,
      required: d.required,
      amount: d.amount,
      rule: d.rule,
      basis: d.basis,
      rate: d.rate,
      reason: d.reason,
      refund_cutoff_days: d.refundCutoffDays,
      refund_policy: d.refundPolicy,
    },
    error: null,
  }
}

function chainFor(table: string, resolve: (filters: unknown[][]) => QueryResult) {
  const chain: Record<string, unknown> = {}
  const filters: unknown[][] = []
  const record = (name: string) => (...args: unknown[]) => {
    filters.push(args)
    if (table === 'booking_periods') {
      calls.periodFilters.push(`${name}(${args.map((a) => String(a)).join(',')})`)
    }
    return chain
  }
  chain.eq = vi.fn(record('eq'))
  chain.is = vi.fn(record('is'))
  chain.lte = vi.fn(record('lte'))
  chain.gte = vi.fn(record('gte'))
  chain.order = vi.fn(record('order'))
  chain.maybeSingle = vi.fn(() => Promise.resolve(resolve(filters)))
  // The menu query is awaited directly with no maybeSingle, so the chain must be thenable.
  chain.then = (onFulfilled: (v: QueryResult) => unknown) => Promise.resolve(resolve(filters)).then(onFulfilled)
  return chain
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.rpcs.push({ name, args })
      if (name === 'resolve_table_booking_deposit') return sqlDeposit(args)
      return { data: state.coursePolicy, error: state.coursePolicy ? null : { code: 'PGRST202' } }
    }),
    from: vi.fn((table: string) => {
      calls.tables.push(table)
      return {
        select: vi.fn(() => {
          if (table === 'booking_periods') {
            return chainFor(table, () => ({ data: state.period, error: state.periodError }))
          }
          if (table === 'booking_period_menu_items') {
            return chainFor(table, () => ({ data: state.menu, error: state.menuError }))
          }
          return chainFor(table, (filters) =>
            filters.some((args) => args[1] === 'table_booking_max_party_online')
              ? { data: state.partyLimitRow, error: null }
              : filters.some((args) => args[1] === 'table_booking_max_party_christmas_online')
                ? { data: state.christmasLimitRow, error: null }
                : { data: state.settingsRow, error: state.settingsError }
          )
        }),
      }
    }),
  })),
}))

// Keep createApiResponse and createErrorResponse real; only bypass the API-key layer.
vi.mock('@/lib/api/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/auth')>()
  return {
    ...actual,
    withApiAuth: vi.fn(
      (
        handler: (req: Request, apiKey: { id: string }) => Promise<Response>,
        _scopes: string[],
        req: Request,
      ) => handler(req, { id: 'test-key' }),
    ),
  }
})

import { GET } from './route'
import { withApiAuth } from '@/lib/api/auth'

/**
 * The seeded Christmas period, as the database row the route actually reads, with the minimum
 * lowered to 4 by 20260911133645_christmas_minimum_four.sql.
 */
const CHRISTMAS_ROW = {
  id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  code: 'christmas-2026',
  period_kind: 'christmas',
  name: 'Christmas dinner 2026',
  starts_on: '2026-11-10',
  ends_on: '2026-12-20',
  guest_question: 'Is this a Christmas dinner booking?',
  guest_blurb: 'Our festive set menu, 10 November to 20 December.',
  requires_preorder: true,
  preorder_cutoff_days: 7,
  deposit_basis: 'per_head',
  deposit_amount: '10.00',
  refund_cutoff_days: 7,
  min_party_size: 4,
  max_party_size: 20,
  min_notice_hours: 24,
  legacy_booking_type: 'christmas',
  is_active: true,
  archived_at: null,
}

const TURKEY = {
  id: '11111111-2222-3333-4444-555555555555',
  course: 'main',
  name: 'Roast turkey',
  description: 'With all the trimmings',
  price_gbp: '24.95',
  allergens: 'Gluten',
  sort_order: 1,
  is_active: true,
}

function makeRequest(query: string) {
  return new NextRequest(`http://localhost/api/table-bookings/periods${query}`, {
    method: 'GET',
    headers: { 'X-API-Key': 'test-key' },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  calls.tables = []
  calls.periodFilters = []
  calls.rpcs = []
  state.depositError = null
  state.period = { ...CHRISTMAS_ROW }
  state.periodError = null
  state.menu = [{ ...TURKEY }]
  state.menuError = null
  state.settingsRow = { value: { value: true } }
  state.settingsError = null
  state.partyLimitRow = { value: { value: 20 } }
  state.christmasLimitRow = { value: { value: 26 } }
})

describe('GET /api/table-bookings/periods', () => {
  it('is guarded by the same API key scope as the other website-facing routes', async () => {
    await GET(makeRequest('?date=2026-12-05'))
    expect(vi.mocked(withApiAuth)).toHaveBeenCalledWith(
      expect.any(Function),
      ['read:table_bookings'],
      expect.anything(),
    )
  })

  it('rejects a missing, malformed or impossible date', async () => {
    expect((await GET(makeRequest(''))).status).toBe(400)
    expect((await GET(makeRequest('?date=05-12-2026'))).status).toBe(400)
    expect((await GET(makeRequest('?date=2026-02-30'))).status).toBe(400)
  })

  it('rejects a party size outside the bookable range', async () => {
    expect((await GET(makeRequest('?date=2026-12-05&party_size=0'))).status).toBe(400)
    expect((await GET(makeRequest('?date=2026-12-05&party_size=201'))).status).toBe(400)
    expect((await GET(makeRequest('?date=2026-12-05&party_size=abc'))).status).toBe(400)
  })

  it('only ever looks at live, unarchived periods covering the date', async () => {
    await GET(makeRequest('?date=2026-12-05'))
    expect(calls.periodFilters).toEqual([
      'eq(is_active,true)',
      'is(archived_at,null)',
      'lte(starts_on,2026-12-05)',
      'gte(ends_on,2026-12-05)',
    ])
  })

  it('says there is no period when none is live for that date', async () => {
    state.period = null
    const res = await GET(makeRequest('?date=2026-06-15&party_size=16'))
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.data.period).toBeNull()
    expect(json.data.deposit).toBeNull()
    // An inactive period looks exactly like no period at all: the guest is never told it exists.
    expect(calls.tables).not.toContain('booking_period_menu_items')
  })

  it('describes a live period without a deposit until a party size is supplied', async () => {
    const res = await GET(makeRequest('?date=2026-12-05'))
    const json = await res.json()

    expect(json.data.period.code).toBe('christmas-2026')
    expect(json.data.period.period_kind).toBe('christmas')
    expect(json.data.period.guest_question).toBe('Is this a Christmas dinner booking?')
    expect(json.data.period.bookable).toBe(true)
    expect(json.data.period.menu).toEqual([
      {
        id: TURKEY.id,
        course: 'main',
        name: 'Roast turkey',
        description: 'With all the trimmings',
        price_gbp: 24.95,
        allergens: 'Gluten',
      },
    ])
    expect(json.data.deposit).toBeNull()
  })

  // Owner decision of 10 November 2026: Christmas dinner books online for up to 26, ordinary tables
  // stay at 20, and staff keep 60. The period row carries the staff limit.
  it('gives the online party limit beside the period limit: 26 online for Christmas, the staff one in the row', async () => {
    state.period = { ...CHRISTMAS_ROW, max_party_size: 60, min_notice_hours: 192 }
    const json = await (await GET(makeRequest('?date=2026-12-05'))).json()

    expect(json.data.period.max_party_size).toBe(60)
    expect(json.data.period.max_party_size_online).toBe(26)
    expect(json.data.period.min_notice_hours).toBe(192)
  })

  it('reads the Christmas online limit from its own setting, and falls back to the default the database uses', async () => {
    state.christmasLimitRow = { value: { value: 24 } }
    expect((await (await GET(makeRequest('?date=2026-12-05'))).json()).data.period.max_party_size_online).toBe(24)

    state.christmasLimitRow = null
    expect((await (await GET(makeRequest('?date=2026-12-05'))).json()).data.period.max_party_size_online).toBe(26)
  })

  it('gives a period that is not Christmas the ordinary online limit, not the Christmas one', async () => {
    state.period = { ...CHRISTMAS_ROW, period_kind: 'mothers_day', legacy_booking_type: null }
    state.partyLimitRow = { value: { value: 18 } }
    expect((await (await GET(makeRequest('?date=2026-12-05'))).json()).data.period.max_party_size_online).toBe(18)

    state.partyLimitRow = null
    expect((await (await GET(makeRequest('?date=2026-12-05'))).json()).data.period.max_party_size_online).toBe(20)
  })

  it('THE TIE: a party of 16 is quoted GBP 160 once, never GBP 320', async () => {
    const res = await GET(makeRequest('?date=2026-12-05&party_size=16'))
    const json = await res.json()

    // GBP 10 per head across 16 guests is 160 by the period rule AND 160 by the 7-or-more rule.
    // One charge, not the sum of two.
    expect(json.data.deposit.if_accepted.amount).toBe(160)
    expect(json.data.deposit.if_accepted.amount).not.toBe(320)
    expect(json.data.deposit.if_accepted.rule).toBe('period')
    expect(json.data.deposit.if_accepted.required).toBe(true)
    expect(json.data.deposit.if_accepted.refund_cutoff_days).toBe(7)
    expect(json.data.deposit.if_accepted.refund_policy).toContain('Full refund up to 7 days')
  })

  it('gives a guest who says no the normal menu at normal terms', async () => {
    const res = await GET(makeRequest('?date=2026-12-05&party_size=16'))
    const json = await res.json()

    // Declining in December is a supported answer: the 7-or-more rule still applies, the
    // seasonal one does not, and the total is the same single 160.
    expect(json.data.deposit.if_declined.amount).toBe(160)
    expect(json.data.deposit.if_declined.rule).toBe('group')
  })

  it('charges a small festive party on the period rule alone', async () => {
    // Six, not eight: the group rule starts at 7 (owner decision, 6 December 2026), so six is the
    // largest party the period rule prices on its own. The period's minimum party size is 4.
    const res = await GET(makeRequest('?date=2026-12-05&party_size=6'))
    const json = await res.json()

    expect(json.data.deposit.if_accepted.amount).toBe(60)
    expect(json.data.deposit.if_accepted.rule).toBe('period')
    // The same six guests owe nothing if they are not having the festive menu.
    expect(json.data.deposit.if_declined.amount).toBe(0)
    expect(json.data.deposit.if_declined.rule).toBe('none')
  })

  it('explains a party outside the period limits instead of pricing it', async () => {
    const res = await GET(makeRequest('?date=2026-12-05&party_size=3'))
    const json = await res.json()

    expect(json.data.deposit.if_accepted).toBeNull()
    expect(json.data.deposit.if_accepted_rejection.code).toBe('period_party_too_small')
    expect(json.data.deposit.if_declined.amount).toBe(0)
  })

  it('never shows an empty menu: a pre-order period with no dishes is not bookable', async () => {
    state.menu = []
    const res = await GET(makeRequest('?date=2026-12-05&party_size=16'))
    const json = await res.json()

    expect(json.data.period.bookable).toBe(false)
    expect(json.data.period.not_bookable_reason).toBe('menu_not_ready')
    expect(json.data.period.not_bookable_message).toContain('has not been published yet')
    expect(json.data.period.menu).toEqual([])
    // Nothing is quoted for an offer that cannot be accepted.
    expect(json.data.deposit.if_accepted).toBeNull()
    expect(json.data.deposit.if_accepted_rejection).toBeNull()
    // The ordinary terms still stand, because the guest can still book a normal table.
    expect(json.data.deposit.if_declined.amount).toBe(160)
  })

  it('quotes nothing when the kill switch is off, because nothing will be charged', async () => {
    // This used to assert the figure was "still worked out while collection is paused", priced for
    // a party of 16, where the large-group rule gives GBP 160 whatever the switch does. So it
    // passed while the endpoint quoted a seasonal deposit the create path would never take: switch
    // off, a party of 6 was shown GBP 60 and charged GBP 0. Six isolates the seasonal rule.
    state.settingsRow = { value: { value: false } }
    const res = await GET(makeRequest('?date=2026-12-05&party_size=6'))
    const json = await res.json()

    expect(json.data.deposit.collect).toBe(false)
    expect(json.data.deposit.if_accepted.required).toBe(false)
    expect(json.data.deposit.if_accepted.amount).toBe(0)
  })

  it('quotes the seasonal deposit when the switch is on', async () => {
    state.settingsRow = { value: { value: true } }
    const res = await GET(makeRequest('?date=2026-12-05&party_size=6'))
    const json = await res.json()

    expect(json.data.deposit.collect).toBe(true)
    expect(json.data.deposit.if_accepted.amount).toBe(60)
  })

  it('with the switch off, a large party still owes the large-group deposit', async () => {
    // The kill switch stops seasonal collection only. The deposit big parties have always paid is
    // a different rule and must be quoted exactly as before.
    state.settingsRow = { value: { value: false } }
    const res = await GET(makeRequest('?date=2026-12-05&party_size=16'))
    const json = await res.json()

    expect(json.data.deposit.if_accepted.amount).toBe(160)
    expect(json.data.deposit.if_accepted.rule).toBe('group')
  })

  it('an OFF switch stays off even if the row was written unwrapped', async () => {
    // A switch a manager turned off must never read back as on because of a storage shape.
    state.settingsRow = { value: false }
    const res = await GET(makeRequest('?date=2026-12-05&party_size=16'))
    const json = await res.json()
    expect(json.data.deposit.collect).toBe(false)
  })

  it('defaults to collecting when the switch has never been set', async () => {
    state.settingsRow = null
    const res = await GET(makeRequest('?date=2026-12-05&party_size=16'))
    const json = await res.json()
    expect(json.data.deposit.collect).toBe(true)
  })

  it('assumes collection is ON when the switch cannot be read, matching what the database assumes', async () => {
    // This used to report "not collecting" on an unreadable switch, on the reasoning that not
    // taking money is the safe side. It is not, because the layer that takes the money disagrees:
    // resolve_table_booking_deposit reads the same setting with a default of TRUE and charges. The
    // website would then hide the payment step from a guest the database had just put into
    // pending_payment, and their hold would expire with nobody having been asked for anything.
    state.settingsError = new Error('permission denied')
    const res = await GET(makeRequest('?date=2026-12-05&party_size=16'))
    const json = await res.json()
    expect(json.data.deposit.collect).toBe(true)
  })

  it('fails cleanly when the period lookup errors', async () => {
    state.periodError = new Error('connection reset')
    const res = await GET(makeRequest('?date=2026-12-05'))
    expect(res.status).toBe(500)
  })

  it('does not match on the word Christmas anywhere', async () => {
    // A manager may rename the period to anything. Nothing in the response contract may depend
    // on the display name, so a rename must change only the name.
    state.period = { ...CHRISTMAS_ROW, name: 'Festive feasting' }
    const res = await GET(makeRequest('?date=2026-12-05&party_size=16'))
    const json = await res.json()

    expect(json.data.period.name).toBe('Festive feasting')
    expect(json.data.period.period_kind).toBe('christmas')
    expect(json.data.period.code).toBe('christmas-2026')
    expect(json.data.deposit.if_accepted.amount).toBe(160)
  })
})


describe('Christmas course capability', () => {
  it('only advertises course selection when the database supports it', async () => {
    state.period = CHRISTMAS_ROW
    state.menu = [{ id: 'menu-main', course: 'main', name: 'Main', is_active: true }]
    state.coursePolicy = { version: 1, preorder_closes_at: '2026-11-28T12:00:00Z', multiple_courses_available: true }
    const response = await GET(makeRequest('?date=2026-12-05&party_size=6'))
    expect((await response.json()).data.period.course_policy).toEqual(state.coursePolicy)
    state.coursePolicy = null
    const oldResponse = await GET(makeRequest('?date=2026-12-05&party_size=6'))
    expect((await oldResponse.json()).data.period.course_policy).toBeNull()
  })
})


describe('GET /api/table-bookings/periods prices with the database (review of 19 December 2026)', () => {
  it('asks resolve_table_booking_deposit for both answers, with the period id', async () => {
    await GET(makeRequest('?date=2026-12-05&party_size=6'))
    const depositCalls = calls.rpcs.filter((call) => call.name === 'resolve_table_booking_deposit')
    expect(depositCalls.map((call) => call.args)).toEqual([
      { p_party_size: 6, p_booking_date: '2026-12-05', p_period_id: CHRISTMAS_ROW.id, p_period_answer: true, p_deposit_waived: false },
      { p_party_size: 6, p_booking_date: '2026-12-05', p_period_id: CHRISTMAS_ROW.id, p_period_answer: false, p_deposit_waived: false },
    ])
  })

  it('asks nothing about money without a party size', async () => {
    await GET(makeRequest('?date=2026-12-05'))
    expect(calls.rpcs.some((call) => call.name === 'resolve_table_booking_deposit')).toBe(false)
  })

  it('answers 500 rather than a guessed figure when the database cannot price it', async () => {
    state.depositError = { code: '57014', message: 'statement timeout' }
    const res = await GET(makeRequest('?date=2026-12-05&party_size=6'))
    expect(res.status).toBe(500)
  })

  it("carries the database's refusal code with its plain-words reason", async () => {
    const json = await (await GET(makeRequest('?date=2026-12-05&party_size=3'))).json()
    expect(json.data.deposit.if_accepted_rejection).toEqual({
      code: 'period_party_too_small',
      message: 'That booking period has a larger minimum party size.',
    })
  })

  it('reads the menu, the online limit, the course policy and the deposit together, not one after another', async () => {
    let inFlight = 0
    let peak = 0
    const { createAdminClient } = await import('@/lib/supabase/admin')
    const base = vi.mocked(createAdminClient).getMockImplementation()!
    vi.mocked(createAdminClient).mockImplementationOnce(() => {
      const client = base() as unknown as { rpc: (...a: unknown[]) => Promise<unknown>; from: (t: string) => unknown }
      const track = <T,>(promise: Promise<T>) => {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        return promise.finally(() => {
          inFlight -= 1
        })
      }
      const rpc = client.rpc
      return {
        ...client,
        rpc: (...a: unknown[]) => track(rpc(...a)),
      } as never
    })
    await GET(makeRequest('?date=2026-12-05&party_size=6'))
    // Two deposit answers and the course policy are in flight at once.
    expect(peak).toBeGreaterThanOrEqual(3)
  })
})
