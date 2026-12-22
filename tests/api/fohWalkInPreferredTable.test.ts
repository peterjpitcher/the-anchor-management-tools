import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Review of 19 December 2026: a walk-in started from a lane on the FOH floor plan was a create and
 * then a separate move-table call, so when the second failed the guest was on another table. The
 * create now carries preferred_table_ids and create_table_booking_staff_v07 seats the booking there in
 * the same transaction, answering preferred_tables_applied. A deadlock is a 409, not a 500.
 */

vi.mock('@/lib/foh/api-auth', () => ({
  requireFohPermission: vi.fn(),
  getLondonDateIso: vi.fn(() => '2026-12-05'),
}))
vi.mock('@/lib/business-hours/trading-day', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/business-hours/trading-day')>()),
  resolveTradingDayNow: vi.fn(async () => ({ date: '2026-12-05', until: new Date('2026-12-05T23:00:00Z') })),
  loadTradingHours: vi.fn(async (_db: unknown, dates: string[]) =>
    new Map(dates.map((date) => [date, { opens: '12:00:00', closes: '23:00:00', is_closed: false }]))),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(true) }))
vi.mock('@/lib/analytics/events', () => ({ recordAnalyticsEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/table-bookings/bookings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/bookings')>()),
  sendTableBookingCreatedSmsIfAllowed: vi.fn().mockResolvedValue({ sms: null }),
}))

import { requireFohPermission } from '@/lib/foh/api-auth'
import { POST } from '@/app/api/foh/bookings/route'
import { FOH_BOOKING_CLIENT_CONTRACT, FOH_BOOKING_CLIENT_HEADER } from '@/lib/foh/booking-client-contract'
import { createRecordingSupabase } from '../mocks/recordingSupabase'

const CUSTOMER_ID = '00000000-0000-4000-8000-000000000001'
const LANE = '00000000-0000-4000-8000-00000000aaaa'

function buildDb(staffAnswer: { data: unknown; error: unknown }) {
  return createRecordingSupabase({
    tables: {
      customers: () => ({ data: { id: CUSTOMER_ID, mobile_e164: '+447700900123', mobile_number: '+447700900123', email: null }, error: null }),
    },
    rpc: (fn) => (fn.startsWith('create_table_booking_staff_') ? staffAnswer : { data: null, error: null }),
  })
}

function request(body: Record<string, unknown>) {
  return new Request('http://localhost/api/foh/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [FOH_BOOKING_CLIENT_HEADER]: FOH_BOOKING_CLIENT_CONTRACT },
    body: JSON.stringify({
      customer_mode: 'selected', customer_id: CUSTOMER_ID, walk_in: true,
      date: '2026-12-05', time: '19:00', purpose: 'food', party_size: 2, ...body,
    }),
  }) as unknown as import('next/server').NextRequest
}

const SEATED = {
  state: 'confirmed', table_booking_id: 'tb-1', booking_reference: 'TB-1', table_name: 'High 4',
  table_ids: [LANE], preferred_tables_applied: true,
}

describe('a walk-in started from a lane', () => {
  beforeEach(() => vi.clearAllMocks())

  it('is seated on the lane by the create itself (create_table_booking_staff_v07)', async () => {
    const db = buildDb({ data: SEATED, error: null })
    vi.mocked(requireFohPermission).mockResolvedValue({ ok: true, userId: 'user-1', supabase: db.client } as never)

    const response = await POST(request({ preferred_table_ids: [LANE] }))

    expect(response.status).toBe(201)
    expect(db.rpc).toHaveBeenCalledWith('create_table_booking_staff_v07', expect.objectContaining({
      p_preferred_table_ids: [LANE],
      p_channel: 'walkin',
    }))
    expect((await response.json()).data).toMatchObject({ table_name: 'High 4', preferred_tables_applied: true })
  })

  it('says when the lane could not be used, so the screen can still ask for a move', async () => {
    const db = buildDb({ data: { ...SEATED, table_name: 'Low 4a', preferred_tables_applied: false }, error: null })
    vi.mocked(requireFohPermission).mockResolvedValue({ ok: true, userId: 'user-1', supabase: db.client } as never)

    const body = await (await POST(request({ preferred_table_ids: [LANE] }))).json()

    expect(body.data).toMatchObject({ state: 'confirmed', preferred_tables_applied: false })
  })

  it('keeps the v06 call, unchanged, when no lane was chosen or the booking is outside', async () => {
    const db = buildDb({ data: { ...SEATED, preferred_tables_applied: undefined }, error: null })
    vi.mocked(requireFohPermission).mockResolvedValue({ ok: true, userId: 'user-1', supabase: db.client } as never)

    await POST(request({}))
    await POST(request({ preferred_table_ids: [LANE], outside_seating: true }))

    const names = db.rpc.mock.calls.map(([fn]) => fn).filter((fn) => fn.startsWith('create_table_booking_staff_'))
    expect(names).toEqual(['create_table_booking_staff_v06', 'create_table_booking_staff_v06'])
    for (const [fn, args] of db.rpc.mock.calls) {
      if (fn === 'create_table_booking_staff_v06') expect(args).not.toHaveProperty('p_preferred_table_ids')
    }
  })

  it('answers a deadlock with 409 and a clear message, not a 500', async () => {
    const db = buildDb({ data: null, error: { code: '40P01', message: 'deadlock detected' } })
    vi.mocked(requireFohPermission).mockResolvedValue({ ok: true, userId: 'user-1', supabase: db.client } as never)

    const response = await POST(request({ preferred_table_ids: [LANE] }))

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'TABLE_RACE' })
  })
})
