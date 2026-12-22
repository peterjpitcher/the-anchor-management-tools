import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/foh/api-auth', () => ({ requireBohTableBookingPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/business-hours/trading-day', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/business-hours/trading-day')>()),
  loadTradingHours: vi.fn(async (_db: unknown, dates: string[]) =>
    new Map(dates.map((date) => [date, { opens: '12:00:00', closes: '22:00:00', is_closed: false }]))),
}))
vi.mock('@/lib/table-bookings/bookings', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/table-bookings/bookings')>()),
  sendTableBookingRescheduledNotificationIfAllowed: vi.fn().mockResolvedValue(null),
  sendTableBookingCancelledSmsIfAllowed: vi.fn().mockResolvedValue(undefined),
}))

import { requireBohTableBookingPermission } from '@/lib/foh/api-auth'
import { checkUserPermission } from '@/app/actions/rbac'
import { PATCH as patchBooking } from '@/app/api/boh/table-bookings/[id]/route'

/**
 * BK-037 and the review of 19 December 2026: a notes-only save never touches the tables, and a change
 * of date, time or duration goes through reschedule_table_booking_v07 in one transaction (pacing,
 * seasonal period, tables re-picked under the venue lock, turnaround gap carried). The SQL itself is
 * proven by scripts/testing/table-booking-engine-guards-postgres.py; this file checks the route's use.
 */

// The edit refuses a date that has passed, and these tests move bookings on July 2026 dates, so
// the clock is pinned to before them.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-07-01T09:00:00.000Z'))
})
afterEach(() => vi.useRealTimers())

const BOOKING_ID = '00000000-0000-4000-8000-000000000001'

// 18:00 to 19:30 London on Monday 20 July 2026 (BST), the table held to 19:45.
const EXISTING = {
  id: BOOKING_ID,
  status: 'confirmed',
  booking_date: '2026-07-20',
  booking_time: '18:00:00',
  duration_minutes: 90,
  start_datetime: '2026-07-20T17:00:00.000Z',
  end_datetime: '2026-07-20T18:30:00.000Z',
  customer_id: null,
  special_requirements: null,
  dietary_requirements: [],
  allergies: [],
  celebration_type: null,
  internal_notes: null,
  high_chair_count: 0,
  is_outside_seating: false,
}

function setup(rpcResult: { data: unknown; error: unknown } = { data: { state: 'updated', high_chairs_granted: 0 }, error: null }) {
  const assignmentUpdate = vi.fn()
  const bookingUpdate = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: { id: BOOKING_ID }, error: null }) }),
    }),
  })
  const bookingSelect = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: EXISTING, error: null }) }),
  })
  const rpc = vi.fn().mockResolvedValue(rpcResult)

  const supabase = {
    from: vi.fn((table: string) => {
      if (table === 'table_bookings') return { select: bookingSelect, update: bookingUpdate }
      if (table === 'booking_table_assignments') return { update: assignmentUpdate }
      throw new Error(`Unexpected table: ${table}`)
    }),
    rpc,
  }
  ;(requireBohTableBookingPermission as unknown as Mock).mockResolvedValue({ ok: true, supabase, userId: 'user-1' })
  return { assignmentUpdate, bookingUpdate, rpc }
}

async function save(body: Record<string, unknown>) {
  return patchBooking(
    new Request(`http://localhost/api/boh/table-bookings/${BOOKING_ID}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ booking_date: '2026-07-20', booking_time: '18:00', duration_minutes: 90, ...body }),
    }) as never,
    { params: Promise.resolve({ id: BOOKING_ID }) }
  )
}

describe('the back-office edit moves a booking in one database call', () => {
  beforeEach(() => vi.clearAllMocks())

  it('leaves the tables alone when only the notes change', async () => {
    const { assignmentUpdate, rpc } = setup()

    const response = await save({ internal_notes: 'Regulars, window seat if possible' })

    expect(response.status).toBe(200)
    expect(rpc).not.toHaveBeenCalledWith('reschedule_table_booking_v07', expect.anything())
    expect(assignmentUpdate).not.toHaveBeenCalled()
  })

  it('moves the time through reschedule_table_booking_v07 and never writes assignments itself', async () => {
    const { assignmentUpdate, bookingUpdate, rpc } = setup()

    const response = await save({ booking_time: '19:30', internal_notes: 'Moved by phone' })

    expect(response.status).toBe(200)
    expect(rpc).toHaveBeenCalledWith('reschedule_table_booking_v07', {
      p_table_booking_id: BOOKING_ID,
      p_booking_date: '2026-07-20',
      p_booking_time: '19:30:00',
      p_duration_minutes: 90,
      p_start_datetime: '2026-07-20T18:30:00.000Z',
      p_bypass_cutoff: true,
      p_bypass_pacing: false,
      p_actor_id: 'user-1',
    })
    expect(assignmentUpdate).not.toHaveBeenCalled()
    // The other fields are saved; the window fields were written by the function, not again here.
    const written = bookingUpdate.mock.calls[0][0]
    expect(written).toMatchObject({ internal_notes: 'Moved by phone' })
    expect(written).not.toHaveProperty('start_datetime')
    expect(written).not.toHaveProperty('booking_date')
  })

  it('moves the date through the same call, and a duration change too', async () => {
    const { rpc } = setup()
    await save({ booking_date: '2026-07-21' })
    expect(rpc).toHaveBeenCalledWith('reschedule_table_booking_v07', expect.objectContaining({ p_booking_date: '2026-07-21' }))
    rpc.mockClear()
    await save({ duration_minutes: 120 })
    expect(rpc).toHaveBeenCalledWith('reschedule_table_booking_v07', expect.objectContaining({ p_duration_minutes: 120 }))
  })

  it('refuses a move into a different seasonal period with a clear message, and saves nothing else', async () => {
    const { bookingUpdate } = setup({ data: { state: 'blocked', reason: 'seasonal_period_change' }, error: null })

    const response = await save({ booking_date: '2026-12-02', internal_notes: 'x' })

    expect(response.status).toBe(409)
    expect((await response.json()).error).toMatch(/different seasonal period/)
    expect(bookingUpdate).not.toHaveBeenCalled()
  })

  it('tells staff when the kitchen is full, and lets only a manager override pacing', async () => {
    setup({ data: { state: 'blocked', reason: 'slot_full' }, error: null })
    const full = await save({ booking_time: '19:30' })
    expect(full.status).toBe(409)
    expect((await full.json()).error).toMatch(/kitchen is full/)

    ;(checkUserPermission as unknown as Mock).mockResolvedValue(false)
    const refused = await save({ booking_time: '19:30', bypass_pacing: true })
    expect(refused.status).toBe(403)

    const { rpc } = setup()
    ;(checkUserPermission as unknown as Mock).mockResolvedValue(true)
    const allowed = await save({ booking_time: '19:30', bypass_pacing: true })
    expect(allowed.status).toBe(200)
    expect(checkUserPermission).toHaveBeenCalledWith('table_bookings', 'manage', 'user-1')
    expect(rpc).toHaveBeenCalledWith('reschedule_table_booking_v07', expect.objectContaining({ p_bypass_pacing: true }))
  })

  it('answers 409 when no table is free, and 409 on a lost race or deadlock', async () => {
    setup({ data: { state: 'blocked', reason: 'no_table' }, error: null })
    expect((await save({ booking_time: '19:30' })).status).toBe(409)
    setup({ data: null, error: { code: '40P01', message: 'deadlock detected' } })
    expect((await save({ booking_time: '19:30' })).status).toBe(409)
    setup({ data: null, error: { code: '23P01', message: 'table_assignment_overlap' } })
    expect((await save({ booking_time: '19:30' })).status).toBe(409)
  })
})
