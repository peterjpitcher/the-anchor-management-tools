import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { POST } from './route'
import { requireFohPermission } from '@/lib/foh/api-auth'
import { checkUserPermission } from '@/app/actions/rbac'
import { logger } from '@/lib/logger'
import {
  getChristmasCourseAvailability,
  recordChristmasCourseCounts,
} from '@/lib/table-bookings/christmas-one-course'
import { syncPreorderCovers } from '@/lib/table-bookings/preorder'
import { sendTableBookingCreatedSmsIfAllowed } from '@/lib/table-bookings/bookings'
import {
  FOH_BOOKING_CLIENT_CONTRACT,
  FOH_BOOKING_CLIENT_HEADER,
  FOH_CLIENT_OUTDATED_CODE,
} from '@/lib/foh/booking-client-contract'

vi.mock('@/lib/foh/api-auth', () => ({
  requireFohPermission: vi.fn(),
  getLondonDateIso: vi.fn(() => '2026-08-01'),
}))
// An ordinary day on 12:00 to 22:00: the service in force is the pinned date and every clock
// time sits on it. tests/api/fohWalkInAfterMidnight.test.ts covers a night that closes at 1am.
vi.mock('@/lib/business-hours/trading-day', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/business-hours/trading-day')>()),
  resolveTradingDayNow: vi.fn(async () => ({ date: '2026-08-01', until: new Date('2026-08-01T23:00:00Z') })),
  loadTradingHours: vi.fn(async (_db: unknown, dates: string[]) =>
    new Map(dates.map((date) => [date, { opens: '12:00:00', closes: '22:00:00', is_closed: false }]))),
}))
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))
vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}))
// Waivers, pub events and the pacing override need table_bookings manage, not a role name (BK-106).
vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn().mockResolvedValue(false),
}))
vi.mock('@/lib/sms/customers', () => ({
  // Literal must be inline: vi.mock factories are hoisted above const declarations.
  ensureCustomerForPhone: vi.fn().mockResolvedValue({ customerId: '11111111-1111-4111-8111-111111111111' }),
}))
vi.mock('@/lib/utils', () => ({
  formatPhoneForStorage: vi.fn(() => '+447700900000'),
}))
vi.mock('@/lib/analytics/events', () => ({
  recordAnalyticsEvent: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/table-bookings/move-table', () => ({
  isAssignmentConflictError: vi.fn(() => false),
}))
vi.mock('@/lib/table-bookings/deposit', async (importActual) => {
  // The real threshold and rate (7 guests, GBP 10 a head), never a copy: a hard-coded 10 here
  // outlived the earlier move to 15 and could let a test pass on the wrong rule (BK-125).
  const actual = await importActual<typeof import('@/lib/table-bookings/deposit')>()
  return {
    // party_size 2 never requires a deposit in these tests.
    requiresDeposit: vi.fn(() => false),
    computeDepositAmount: vi.fn(() => 0),
    // The route reaches the seasonal resolver, which reads the live party-size rule from this module.
    LARGE_GROUP_DEPOSIT_THRESHOLD: actual.LARGE_GROUP_DEPOSIT_THRESHOLD,
    LARGE_GROUP_DEPOSIT_PER_PERSON_GBP: actual.LARGE_GROUP_DEPOSIT_PER_PERSON_GBP,
  }
})
// No seasonal period covers the dates these tests use, so the route falls through to the
// party-size rule exactly as it did before seasonal periods existed.
vi.mock('@/lib/table-bookings/period-lookup', () => ({
  loadBookingPeriodContext: vi.fn().mockResolvedValue({ period: null, collectPeriodDeposits: true }),
  expectedDepositForCreate: vi.fn(() => null),
}))
vi.mock('@/lib/table-bookings/christmas-one-course', () => ({
  getChristmasCourseAvailability: vi.fn().mockResolvedValue('available'),
  recordChristmasCourseCounts: vi.fn().mockResolvedValue('recorded'),
}))
vi.mock('@/lib/table-bookings/preorder', () => ({
  syncPreorderCovers: vi.fn().mockResolvedValue({ partySize: 0, coverCount: 0, added: 0, removed: [] }),
}))
vi.mock('@/lib/table-bookings/bookings', () => ({
  mapTableBookingBlockedReason: vi.fn((reason: string | null) => reason ?? 'blocked'),
  createTablePaymentToken: vi.fn().mockResolvedValue('tok_test'),
  alignTablePaymentHoldToScheduledSend: vi.fn().mockResolvedValue(null),
  sendTableBookingCreatedSmsIfAllowed: vi.fn().mockResolvedValue({ ok: true, scheduledFor: null }),
}))

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111'
const NEW_WALKIN_ID = '22222222-2222-4222-8222-222222222222'

const makeRequest = (body: Record<string, unknown>) => {
  const customerMode = body.customer_mode ?? (
    body.customer_id ? 'selected' : body.phone ? 'phone' : 'anonymous'
  )
  return new NextRequest('http://localhost/api/foh/bookings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [FOH_BOOKING_CLIENT_HEADER]: FOH_BOOKING_CLIENT_CONTRACT,
    },
    body: JSON.stringify({ customer_mode: customerMode, ...body }),
  })
}

const makeOutdatedRequest = (body: Record<string, unknown>) =>
  new NextRequest('http://localhost/api/foh/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

// Build a chainable Supabase query-builder mock. Terminal awaits (thenable) and
// .maybeSingle()/.single() resolve to `result`. Each from(table) returns a fresh
// builder whose result is supplied per table by the caller.
function makeBuilder(result: { data: unknown; error: unknown }) {
  const builder: Record<string, unknown> = {}
  const chain = () => builder
  for (const method of [
    'select', 'insert', 'update', 'delete', 'eq', 'in', 'not', 'gte', 'gt', 'lt',
  ]) {
    builder[method] = vi.fn(chain)
  }
  builder.maybeSingle = vi.fn().mockResolvedValue(result)
  builder.single = vi.fn().mockResolvedValue(result)
  // Awaiting the builder directly (e.g. user_roles .select().eq()) resolves to result.
  builder.then = (resolve: (v: unknown) => unknown) => resolve(result)
  return builder
}

type FromResults = Record<string, { data: unknown; error: unknown }>

function createSupabaseMock(options: {
  fromResults?: FromResults
  roleRows?: Array<{ roles: { name: string } | null }> | null
  rpcResult?: { data: unknown; error: unknown }
} = {}) {
  const rpc = vi.fn().mockResolvedValue(
    options.rpcResult ?? {
      data: { state: 'confirmed', table_booking_id: 'booking-1', booking_reference: 'TB-TEST' },
      error: null,
    },
  )

  const defaults: FromResults = {
    customers: { data: { id: CUSTOMER_ID, mobile_e164: '+447700900000', mobile_number: '+447700900000' }, error: null },
    table_bookings: { data: null, error: null },
    user_roles: { data: options.roleRows ?? null, error: null },
  }
  const fromResults = { ...defaults, ...(options.fromResults ?? {}) }
  const builders: Record<string, Array<ReturnType<typeof makeBuilder>>> = {}

  const from = vi.fn((table: string) => {
    const builder = makeBuilder(fromResults[table] ?? { data: null, error: null })
    builders[table] = [...(builders[table] || []), builder]
    return builder
  })

  return { from, rpc, builders }
}

function mockAuthSuccess(dbMock: Record<string, unknown>) {
  vi.mocked(requireFohPermission).mockResolvedValueOnce({
    ok: true,
    userId: 'user-1',
    supabase: dbMock as unknown as Extract<Awaited<ReturnType<typeof requireFohPermission>>, { ok: true }>['supabase'],
  } as unknown as Awaited<ReturnType<typeof requireFohPermission>>)
}

describe('POST /api/foh/bookings — kitchen pacing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects an outdated FOH screen before it can create an anonymous booking', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeOutdatedRequest({
        walk_in: true,
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({
      code: FOH_CLIENT_OUTDATED_CODE,
      refresh_required: true,
    })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('keeps a selected customer on a walk-in booking', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({
        customer_id: CUSTOMER_ID,
        walk_in: true,
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(201)
    expect(db.rpc).toHaveBeenCalledWith(
      'create_table_booking_staff_v06',
      expect.objectContaining({ p_customer_id: CUSTOMER_ID }),
    )
  })

  it('rejects a future table walk-in and tells staff to create a booking', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({
        customer_id: CUSTOMER_ID,
        walk_in: true,
        date: '2026-08-02',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringMatching(/use add booking/i),
    })
    expect(db.rpc).not.toHaveBeenCalled()
    expect(db.builders.table_bookings).toBeUndefined()
  })

  it('passes p_bypass_pacing: true to the RPC for a walk-in', async () => {
    const db = createSupabaseMock({
      fromResults: {
        // createWalkInCustomer inserts and reads back an id.
        customers: { data: { id: NEW_WALKIN_ID }, error: null },
      },
    })
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({
        walk_in: true,
        walk_in_guest_name: 'Jane Doe',
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(201)
    expect(db.rpc).toHaveBeenCalledWith(
      'create_table_booking_staff_v06',
      expect.objectContaining({ p_bypass_pacing: true }),
    )
  })

  it('passes p_bypass_pacing: false for a normal FOH booking without override', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({
        customer_id: CUSTOMER_ID,
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(201)
    expect(db.rpc).toHaveBeenCalledWith(
      'create_table_booking_staff_v06',
      expect.objectContaining({ p_bypass_pacing: false }),
    )
  })

  it('bypasses kitchen pacing for a drinks booking', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({
        customer_id: CUSTOMER_ID,
        date: '2026-08-01',
        time: '18:00',
        party_size: 4,
        purpose: 'drinks',
      }),
    )

    expect(res.status).toBe(201)
    expect(db.rpc).toHaveBeenCalledWith(
      'create_table_booking_staff_v06',
      expect.objectContaining({ p_bypass_pacing: true }),
    )
  })

  it('creates a new customer booking without a last name', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({
        phone: '07700900000',
        first_name: 'Sam',
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(201)
    expect(db.rpc).toHaveBeenCalledTimes(1)
  })

  it('returns 403 when a non-manager sets bypass_pacing and never calls the RPC', async () => {
    const db = createSupabaseMock({ roleRows: [{ roles: { name: 'staff' } }] })
    mockAuthSuccess(db)
    vi.mocked(checkUserPermission).mockResolvedValueOnce(false)

    const res = await POST(
      makeRequest({
        customer_id: CUSTOMER_ID,
        bypass_pacing: true,
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json.error).toMatch(/override kitchen pacing/i)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('allows anyone with table_bookings manage to override pacing and passes p_bypass_pacing: true', async () => {
    // A role named neither manager nor super_admin, as the live Deputy role is: the permission decides.
    const db = createSupabaseMock({ roleRows: [{ roles: { name: 'deputy' } }] })
    mockAuthSuccess(db)
    vi.mocked(checkUserPermission).mockResolvedValueOnce(true)

    const res = await POST(
      makeRequest({
        customer_id: CUSTOMER_ID,
        bypass_pacing: true,
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(201)
    expect(checkUserPermission).toHaveBeenCalledWith('table_bookings', 'manage', 'user-1')
    expect(db.rpc).toHaveBeenCalledWith(
      'create_table_booking_staff_v06',
      expect.objectContaining({ p_bypass_pacing: true }),
    )
  })
})

// The refusal table_bookings_service_window_guard raised for every walk-in on 9 September 2026.
const KITCHEN_NOT_SERVING = {
  code: '22023',
  message: 'The kitchen is not serving at 20:34 on 01 Aug 2026. Please choose a time inside a food service.',
  details: null,
  hint: null,
}

// A walk-in with no name or number, as the floor adds them during service.
const ANONYMOUS_WALK_IN = {
  walk_in: true,
  walk_in_guest_name: 'Walk in',
  date: '2026-08-01',
  time: '20:34',
  party_size: 2,
  purpose: 'food',
}

type Builder = ReturnType<typeof makeBuilder>

// The builders that deleted from customers. The walk-in insert is a separate builder.
function customerDeletes(db: ReturnType<typeof createSupabaseMock>): Builder[] {
  return (db.builders.customers ?? []).filter(
    (builder) => vi.mocked(builder.delete as ReturnType<typeof vi.fn>).mock.calls.length > 0,
  )
}

// The dummy number createWalkInCustomer generated for this request.
function insertedWalkInPhone(db: ReturnType<typeof createSupabaseMock>): string {
  const insert = db.builders.customers[0].insert as ReturnType<typeof vi.fn>
  return (insert.mock.calls[0][0] as { mobile_e164: string }).mobile_e164
}

describe('POST /api/foh/bookings: failed walk-ins and kitchen-hours refusals', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('removes the made-up walk-in customer when the booking fails', async () => {
    const db = createSupabaseMock({
      fromResults: { customers: { data: { id: NEW_WALKIN_ID }, error: null } },
      rpcResult: { data: null, error: { code: 'XX000', message: 'connection reset', details: null, hint: null } },
    })
    mockAuthSuccess(db)

    const res = await POST(makeRequest(ANONYMOUS_WALK_IN))

    expect(res.status).toBe(500)
    const deletes = customerDeletes(db)
    expect(deletes).toHaveLength(1)
    expect(deletes[0].eq).toHaveBeenCalledWith('id', NEW_WALKIN_ID)
    expect(deletes[0].eq).toHaveBeenCalledWith('mobile_e164', insertedWalkInPhone(db))
  })

  it('removes it when the booking comes back blocked, because no booking row exists', async () => {
    const db = createSupabaseMock({
      fromResults: { customers: { data: { id: NEW_WALKIN_ID }, error: null } },
      rpcResult: { data: { state: 'blocked', reason: 'no_table' }, error: null },
    })
    mockAuthSuccess(db)

    const res = await POST(makeRequest(ANONYMOUS_WALK_IN))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ data: { state: 'blocked', reason: 'no_table' } })
    expect(customerDeletes(db)).toHaveLength(1)
  })

  it('keeps the walk-in customer once a booking exists', async () => {
    const db = createSupabaseMock({
      fromResults: { customers: { data: { id: NEW_WALKIN_ID }, error: null } },
    })
    mockAuthSuccess(db)

    const res = await POST(makeRequest(ANONYMOUS_WALK_IN))

    expect(res.status).toBe(201)
    expect(customerDeletes(db)).toHaveLength(0)
  })

  it('never removes a customer the request did not create', async () => {
    const db = createSupabaseMock({
      rpcResult: { data: null, error: { code: 'XX000', message: 'connection reset', details: null, hint: null } },
    })
    mockAuthSuccess(db)

    const res = await POST(makeRequest({ ...ANONYMOUS_WALK_IN, customer_id: CUSTOMER_ID }))

    expect(res.status).toBe(500)
    expect(customerDeletes(db)).toHaveLength(0)
  })

  it('keeps the walk-in customer if a booking turns out to refer to it after all', async () => {
    const db = createSupabaseMock({
      fromResults: {
        customers: { data: { id: NEW_WALKIN_ID }, error: null },
        table_bookings: { data: [{ id: 'tb-cancelled' }], error: null },
      },
      rpcResult: { data: { state: 'blocked', reason: 'no_table' }, error: null },
    })
    mockAuthSuccess(db)

    const res = await POST(makeRequest(ANONYMOUS_WALK_IN))

    expect(res.status).toBe(200)
    expect(customerDeletes(db)).toHaveLength(0)
  })

  it('still gives staff the original answer when the tidy-up cannot run', async () => {
    const db = createSupabaseMock({
      fromResults: {
        customers: { data: { id: NEW_WALKIN_ID }, error: null },
        bookings: { data: null, error: { code: '57014', message: 'statement timeout', details: null, hint: null } },
      },
      rpcResult: { data: { state: 'blocked', reason: 'no_table' }, error: null },
    })
    mockAuthSuccess(db)

    const res = await POST(makeRequest(ANONYMOUS_WALK_IN))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ data: { state: 'blocked', reason: 'no_table' } })
    expect(customerDeletes(db)).toHaveLength(0)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/could not check/i),
      expect.objectContaining({ metadata: expect.objectContaining({ customerId: NEW_WALKIN_ID }) }),
    )
  })

  it('tells staff the kitchen is not serving, instead of a generic failure', async () => {
    const db = createSupabaseMock({ rpcResult: { data: null, error: KITCHEN_NOT_SERVING } })
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({ customer_id: CUSTOMER_ID, date: '2026-08-01', time: '20:34', party_size: 2, purpose: 'food' }),
    )

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: KITCHEN_NOT_SERVING.message })
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('gives a refused walk-in the same message, and removes its made-up customer', async () => {
    const db = createSupabaseMock({
      fromResults: { customers: { data: { id: NEW_WALKIN_ID }, error: null } },
      rpcResult: { data: null, error: KITCHEN_NOT_SERVING },
    })
    mockAuthSuccess(db)

    const res = await POST(makeRequest(ANONYMOUS_WALK_IN))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: KITCHEN_NOT_SERVING.message })
    expect(customerDeletes(db)).toHaveLength(1)
  })
})

describe('POST /api/foh/bookings: walk-ins are not sent a booking confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('sends no guest notice for a walk-in entered with a phone number', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    // A walk-in with a number used to get "your table booking is confirmed" and a link to
    // change or cancel it, while being shown to a table. One entered without a number was
    // already silent, which is the only reason this case existed.
    const res = await POST(
      makeRequest({
        walk_in: true,
        phone: '07700900000',
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(201)
    expect(sendTableBookingCreatedSmsIfAllowed).not.toHaveBeenCalled()
  })

  it('still sends the guest notice for an ordinary booking taken by telephone', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({
        phone: '07700900000',
        first_name: 'Sam',
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
      }),
    )

    expect(res.status).toBe(201)
    expect(sendTableBookingCreatedSmsIfAllowed).toHaveBeenCalled()
  })
})

// Owner decision D1, 6 November 2026: a Christmas booking takes the table and the deposit only. The
// table_bookings trigger starts every guest on 0 ("not chosen yet"), and the route sets up the seats.
describe('POST /api/foh/bookings: a Christmas booking with no courses', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const christmasRpc = {
    data: {
      state: 'confirmed',
      table_booking_id: 'booking-1',
      booking_reference: 'TB-TEST',
      booking_period_id: 'period-1',
      booking_period_answer: true,
      booking_period_requires_preorder: true,
    },
    error: null,
  }
  const christmasBody = {
    customer_id: CUSTOMER_ID,
    date: '2026-12-12',
    time: '18:00',
    party_size: 8,
    purpose: 'christmas',
    sunday_deposit_method: 'cash',
  }

  it('sets up a seat per guest for the food page and the staff editor', async () => {
    const db = createSupabaseMock({ rpcResult: christmasRpc })
    mockAuthSuccess(db)

    const res = await POST(makeRequest(christmasBody))

    expect(res.status).toBe(201)
    expect(syncPreorderCovers).toHaveBeenCalledWith(db, 'booking-1')
    expect(recordChristmasCourseCounts).not.toHaveBeenCalled()
    // Before the deadline the confirmation leads to the food page.
    expect(sendTableBookingCreatedSmsIfAllowed).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        bookingResult: expect.objectContaining({ booking_period_requires_preorder: true }),
      }),
    )
  })

  it('confirms a booking made inside the deadline without a "choose your food" link', async () => {
    vi.mocked(getChristmasCourseAvailability).mockResolvedValueOnce('closed')
    const db = createSupabaseMock({ rpcResult: christmasRpc })
    mockAuthSuccess(db)

    const res = await POST(makeRequest({ ...christmasBody, date: '2026-12-01' }))

    expect(res.status).toBe(201)
    expect(syncPreorderCovers).toHaveBeenCalledWith(db, 'booking-1')
    expect(sendTableBookingCreatedSmsIfAllowed).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        bookingResult: expect.objectContaining({ booking_period_requires_preorder: false }),
      }),
    )
  })

  it('keeps the booking when the seats could not be set up', async () => {
    vi.mocked(syncPreorderCovers).mockRejectedValueOnce(new Error('sync failed'))
    const db = createSupabaseMock({ rpcResult: christmasRpc })
    mockAuthSuccess(db)

    const res = await POST(makeRequest(christmasBody))

    expect(res.status).toBe(201)
    expect((await res.json()).data.state).toBe('confirmed')
    expect(logger.warn).toHaveBeenCalledWith(
      'Could not set up pre-order seats for a new staff Christmas booking',
      expect.anything(),
    )
  })

  it('leaves every other booking alone', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({ customer_id: CUSTOMER_ID, date: '2026-08-01', time: '18:00', party_size: 2, purpose: 'food' }),
    )

    expect(res.status).toBe(201)
    expect(syncPreorderCovers).not.toHaveBeenCalled()
  })
})

// A3, 6 November 2026: staff may book a Christmas party up to christmas_staff_max_party (60), the
// seated Christmas capacity. Every other booking keeps the one limit (D30).
describe('POST /api/foh/bookings: the staff Christmas party limit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const bookingFor = (partySize: number, purpose: 'christmas' | 'food') =>
    makeRequest({
      customer_id: CUSTOMER_ID,
      date: '2026-12-12',
      time: '18:00',
      party_size: partySize,
      purpose,
      sunday_deposit_method: 'cash',
    })

  it.each([21, 40, 60])('books a Christmas party of %i', async (partySize) => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(bookingFor(partySize, 'christmas'))

    expect(res.status).toBe(201)
    expect(db.rpc).toHaveBeenCalledWith(
      'create_table_booking_staff_v06',
      expect.objectContaining({ p_party_size: partySize, p_booking_purpose: 'christmas', p_bypass_cutoff: true }),
    )
  })

  it('refuses a Christmas party above the staff Christmas limit before anything is made', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(bookingFor(61, 'christmas'))

    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Christmas bookings are for up to 60 guests. A bigger group is a private booking.')
    expect(db.rpc).not.toHaveBeenCalledWith('create_table_booking_staff_v06', expect.anything())
  })

  it('follows the Christmas setting when a manager changes it', async () => {
    const db = createSupabaseMock({ fromResults: { system_settings: { data: { value: { value: 40 } }, error: null } } })
    mockAuthSuccess(db)

    const res = await POST(bookingFor(41, 'christmas'))

    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/up to 40 guests/)
  })

  it('leaves an ordinary booking above the normal limit to the booking function, which refuses it', async () => {
    const db = createSupabaseMock({
      rpcResult: { data: { state: 'blocked', reason: 'too_large_party' }, error: null },
    })
    mockAuthSuccess(db)

    const res = await POST(bookingFor(21, 'food'))
    const body = await res.json()

    expect(db.rpc).toHaveBeenCalledWith(
      'create_table_booking_staff_v06',
      expect.objectContaining({ p_party_size: 21, p_booking_purpose: 'food' }),
    )
    expect(body.data).toMatchObject({ state: 'blocked', table_booking_id: null })
    expect(syncPreorderCovers).not.toHaveBeenCalled()
  })

  // Owner decision of 10 November 2026: a Christmas party of 27 or more sits on tables that are not
  // joined. create_table_booking_staff_v06 says so with tables_unjoined, and the screen warns staff.
  it('passes on that a Christmas party of 27 was seated on tables that are not joined', async () => {
    const db = createSupabaseMock({
      rpcResult: {
        data: { state: 'confirmed', table_booking_id: 'booking-1', booking_reference: 'TB-TEST', tables_unjoined: true },
        error: null,
      },
    })
    mockAuthSuccess(db)

    const res = await POST(bookingFor(27, 'christmas'))

    expect(res.status).toBe(201)
    expect((await res.json()).data).toMatchObject({ state: 'confirmed', tables_unjoined: true })
  })

  it('says nothing about joining for a party on joined tables, or one that was refused', async () => {
    const joined = createSupabaseMock({
      rpcResult: {
        data: { state: 'confirmed', table_booking_id: 'booking-1', booking_reference: 'TB-TEST', tables_unjoined: false },
        error: null,
      },
    })
    mockAuthSuccess(joined)
    expect((await (await POST(bookingFor(26, 'christmas'))).json()).data.tables_unjoined).toBeUndefined()

    const refused = createSupabaseMock({
      rpcResult: { data: { state: 'blocked', reason: 'no_table', tables_unjoined: true }, error: null },
    })
    mockAuthSuccess(refused)
    expect((await (await POST(bookingFor(30, 'christmas'))).json()).data.tables_unjoined).toBeUndefined()
  })

  it('still refuses an ordinary management override above the normal limit', async () => {
    const db = createSupabaseMock({ roleRows: [{ roles: { name: 'super_admin' } }] })
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({ customer_id: CUSTOMER_ID, date: '2026-12-12', time: '18:00', party_size: 21, purpose: 'food', management_override: true }),
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Table bookings are for up to 20 guests. A bigger group is a private booking.')
  })
})

describe('POST /api/foh/bookings: Christmas courses chosen by staff (BK-057)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const christmasRequest = (courses: number[] | undefined, partySize = 4) =>
    makeRequest({
      customer_id: CUSTOMER_ID,
      date: '2026-12-12',
      time: '19:00',
      party_size: partySize,
      purpose: 'christmas',
      sunday_deposit_method: 'cash',
      ...(courses ? { christmas_course_counts: courses } : {}),
    })

  it('records the courses on the new booking and sets up its pre-order seats', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(christmasRequest([3, 2, 1, 1]))

    expect(res.status).toBe(201)
    expect(recordChristmasCourseCounts).toHaveBeenCalledWith(
      db,
      { id: 'booking-1', bookingDate: '2026-12-12' },
      [3, 2, 1, 1],
    )
    expect(syncPreorderCovers).toHaveBeenCalledWith(db, 'booking-1')
    expect(sendTableBookingCreatedSmsIfAllowed).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        bookingResult: expect.objectContaining({
          christmas_course_counts: [3, 2, 1, 1],
          booking_period_requires_preorder: true,
        }),
      }),
    )
    expect((await res.json()).data.christmas_courses_saved).toBe(true)
  })

  it('refuses 2 or 3 courses after the pre-order deadline, before any booking is made', async () => {
    vi.mocked(getChristmasCourseAvailability).mockResolvedValueOnce('closed')
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(christmasRequest([3, 3, 1, 1]))

    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/deadline has passed/)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('needs one course choice per guest', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(christmasRequest([3, 3, 3], 4))

    expect(res.status).toBe(400)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('tells staff when the courses did not save, and keeps the booking', async () => {
    vi.mocked(recordChristmasCourseCounts).mockResolvedValueOnce('failed')
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(christmasRequest([2, 2, 2, 2]))

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.state).toBe('confirmed')
    expect(body.data.christmas_courses_saved).toBe(false)
  })

  it('sets up seats with no courses for a request that sends none', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    await POST(christmasRequest(undefined))

    expect(recordChristmasCourseCounts).not.toHaveBeenCalled()
    expect(syncPreorderCovers).toHaveBeenCalledWith(db, 'booking-1')
  })
})

describe('POST /api/foh/bookings: double-submit fingerprint', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('counts a step-free need as part of the request, so adding it is never replayed as a duplicate', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({
        customer_id: CUSTOMER_ID,
        date: '2026-08-01',
        time: '18:00',
        party_size: 2,
        purpose: 'food',
        requires_accessible_table: true,
      }),
    )

    expect(res.status).toBe(201)
    const duplicateLookup = (db.builders.table_bookings ?? []).find((b) =>
      vi.mocked(b.select as (cols: string) => unknown).mock.calls.some(([cols]) => String(cols).includes('booking_reference, status')),
    )
    expect(duplicateLookup).toBeDefined()
    expect(duplicateLookup?.eq).toHaveBeenCalledWith('requires_accessible_table', true)
  })
})

// BK-052: staff record allergies in their own field, so the allergy flag, the kitchen sheet and the
// FOH marker see them, and are told when they did not save.
describe('POST /api/foh/bookings: allergies', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const allergyRequest = () =>
    makeRequest({
      customer_id: CUSTOMER_ID,
      date: '2026-08-01',
      time: '18:00',
      party_size: 2,
      purpose: 'food',
      allergies: ['Peanuts', 'Shellfish'],
    })

  it('writes them to the allergy field on the new booking', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(allergyRequest())

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.allergies_saved).toBe(true)
    const allergyWrite = (db.builders.table_bookings ?? []).find((builder) =>
      vi.mocked(builder.update as (payload: unknown) => unknown).mock.calls.some(
        ([payload]) => JSON.stringify(payload) === JSON.stringify({ allergies: ['Peanuts', 'Shellfish'] }),
      ),
    )
    expect(allergyWrite?.eq).toHaveBeenCalledWith('id', 'booking-1')
  })

  it('tells staff, and logs an error, when the allergies did not save', async () => {
    const db = createSupabaseMock()
    const original = db.from.getMockImplementation()!
    db.from.mockImplementation((table: string) => {
      const builder = original(table)
      if (table === 'table_bookings') {
        const realUpdate = builder.update as (payload: unknown) => unknown
        builder.update = vi.fn((payload: Record<string, unknown>) =>
          'allergies' in payload ? makeBuilder({ data: null, error: { message: 'allergy write failed' } }) : realUpdate(payload),
        )
      }
      return builder
    })
    mockAuthSuccess(db)

    const res = await POST(allergyRequest())

    expect(res.status).toBe(201)
    expect((await res.json()).data.allergies_saved).toBe(false)
    expect(logger.error).toHaveBeenCalledWith('Staff booking saved but its allergies did not', expect.anything())
  })

  it('says nothing about allergies when none were sent', async () => {
    const db = createSupabaseMock()
    mockAuthSuccess(db)

    const res = await POST(
      makeRequest({ customer_id: CUSTOMER_ID, date: '2026-08-01', time: '18:00', party_size: 2, purpose: 'food' }),
    )

    expect((await res.json()).data).not.toHaveProperty('allergies_saved')
  })
})
