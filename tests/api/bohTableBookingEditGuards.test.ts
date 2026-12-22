import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/foh/api-auth', () => ({ requireBohTableBookingPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

// Ordinary days open 12:00 to 22:00, except Christmas Day (closed) and 31 December (12:00 to 01:00).
vi.mock('@/lib/business-hours/trading-day', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/business-hours/trading-day')>()),
  loadTradingHours: vi.fn(async (_db: unknown, dates: string[]) =>
    new Map(
      dates.map((date) => [
        date,
        date === '2026-12-25'
          ? { opens: null, closes: null, is_closed: true }
          : date === '2026-12-31'
            ? { opens: '12:00:00', closes: '01:00:00', is_closed: false }
            : { opens: '12:00:00', closes: '22:00:00', is_closed: false },
      ]),
    )),
}))
vi.mock('@/lib/table-bookings/bookings', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/table-bookings/bookings')>()),
  sendTableBookingRescheduledNotificationIfAllowed: vi.fn().mockResolvedValue(null),
  sendTableBookingCancelledSmsIfAllowed: vi.fn().mockResolvedValue(undefined),
}))

import { requireBohTableBookingPermission } from '@/lib/foh/api-auth'
import { PATCH as patchBooking } from '@/app/api/boh/table-bookings/[id]/route'

/**
 * Review of 12 December 2026. A back-office reschedule was written with no check for a past date or
 * for opening hours, and any optional field the caller left out was wiped. The screen sends every
 * field, so its behaviour must not change.
 */

const BOOKING_ID = '00000000-0000-4000-8000-000000000001'
const CUSTOMER_ID = '00000000-0000-4000-8000-000000000011'

// Tuesday 15 December 2026 at 18:00 London (GMT).
const EXISTING = {
  id: BOOKING_ID,
  status: 'confirmed',
  booking_date: '2026-12-15',
  booking_time: '18:00:00',
  duration_minutes: 90,
  start_datetime: '2026-12-15T18:00:00.000Z',
  end_datetime: '2026-12-15T19:30:00.000Z',
  customer_id: CUSTOMER_ID,
  special_requirements: 'Window table',
  dietary_requirements: ['vegetarian'],
  allergies: ['nuts'],
  celebration_type: 'birthday',
  internal_notes: 'VIP',
  high_chair_count: 0,
  is_outside_seating: false,
}

function setup(existing: Record<string, unknown> = EXISTING) {
  const assignmentUpdate = vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) })
  const assignmentSelect = vi.fn().mockReturnValue({
    eq: vi.fn().mockResolvedValue({
      data: [{ id: 'a-1', start_datetime: '2026-12-15T18:00:00.000Z', end_datetime: '2026-12-15T19:45:00.000Z' }],
      error: null,
    }),
  })
  const bookingUpdate = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: { id: BOOKING_ID }, error: null }) }),
    }),
  })
  const bookingSelect = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: existing, error: null }) }),
  })
  const supabase = {
    from: vi.fn((table: string) => {
      if (table === 'table_bookings') return { select: bookingSelect, update: bookingUpdate }
      if (table === 'booking_table_assignments') return { select: assignmentSelect, update: assignmentUpdate }
      throw new Error(`Unexpected table: ${table}`)
    }),
    // A move goes through reschedule_table_booking_v07 (review of 19 December 2026).
    rpc: vi.fn().mockResolvedValue({ data: { state: 'updated', high_chairs_granted: 0 }, error: null }),
  }
  ;(requireBohTableBookingPermission as unknown as Mock).mockResolvedValue({ ok: true, supabase, userId: 'user-1' })
  return { bookingUpdate, assignmentUpdate, rpc: supabase.rpc }
}

async function save(body: Record<string, unknown>) {
  const response = await patchBooking(
    new Request(`http://localhost/api/boh/table-bookings/${BOOKING_ID}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id: BOOKING_ID }) },
  )
  return { status: response.status, body: await response.json() }
}

const SAME = { booking_date: '2026-12-15', booking_time: '18:00', duration_minutes: 90 }

describe('back-office edit: reschedule guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    // Saturday 12 December 2026, 12:00 London.
    vi.setSystemTime(new Date('2026-12-12T12:00:00.000Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('refuses a move to a date that has passed, and writes nothing', async () => {
    const { bookingUpdate, assignmentUpdate } = setup()
    const { status, body } = await save({ ...SAME, booking_date: '2026-12-10' })
    expect(status).toBe(400)
    expect(body.error).toBe('That date has already passed. Choose today or a later date.')
    expect(bookingUpdate).not.toHaveBeenCalled()
    expect(assignmentUpdate).not.toHaveBeenCalled()
  })

  it('refuses a time after closing, before opening, or on a closed day', async () => {
    const { bookingUpdate } = setup()
    const late = await save({ ...SAME, booking_time: '23:30' })
    expect(late.status).toBe(400)
    expect(late.body.error).toBe('The pub is open 12:00 to 22:00 on that date, so 23:30 is outside opening hours.')

    const early = await save({ ...SAME, booking_time: '09:00' })
    expect(early.status).toBe(400)
    expect(early.body.error).toBe('The pub is open 12:00 to 22:00 on that date, so 09:00 is outside opening hours.')

    const closed = await save({ ...SAME, booking_date: '2026-12-25' })
    expect(closed.status).toBe(400)
    expect(closed.body.error).toBe('The pub is closed on that date.')
    expect(bookingUpdate).not.toHaveBeenCalled()
  })

  it('leaves omitted optional fields untouched, and clears one only when it is sent as null', async () => {
    const { bookingUpdate, rpc } = setup()
    const { status } = await save({ ...SAME, booking_time: '19:00' })
    expect(status).toBe(200)
    const written = bookingUpdate.mock.calls[0][0] as Record<string, unknown>
    for (const key of ['customer_id', 'special_requirements', 'dietary_requirements', 'allergies', 'celebration_type', 'internal_notes']) {
      expect(written).not.toHaveProperty(key)
    }
    // The time and length went to the move function, not this update.
    expect(rpc).toHaveBeenCalledWith('reschedule_table_booking_v07', expect.objectContaining({ p_booking_time: '19:00:00', p_duration_minutes: 90 }))

    bookingUpdate.mockClear()
    await save({ ...SAME, booking_time: '19:00', internal_notes: null, allergies: [] })
    const cleared = bookingUpdate.mock.calls[0][0] as Record<string, unknown>
    expect(cleared).toMatchObject({ internal_notes: null, allergies: [] })
    expect(cleared).not.toHaveProperty('special_requirements')
  })

  it('happy paths are unchanged: an in-hours move, a full-body save, and a notes edit on a past booking', async () => {
    const { bookingUpdate, rpc } = setup()
    const moved = await save({
      ...SAME,
      booking_date: '2026-12-16',
      booking_time: '21:30',
      customer_id: CUSTOMER_ID,
      special_requirements: 'Window table',
      dietary_requirements: ['vegetarian'],
      allergies: ['nuts'],
      celebration_type: 'birthday',
      internal_notes: 'VIP',
    })
    expect(moved.status).toBe(200)
    expect(rpc).toHaveBeenCalledWith('reschedule_table_booking_v07', expect.objectContaining({ p_booking_date: '2026-12-16' }))
    expect(bookingUpdate.mock.calls[0][0]).toMatchObject({
      customer_id: CUSTOMER_ID,
      internal_notes: 'VIP',
    })

    // New Year's Eve closes at 01:00: 00:15 on that service is inside the hours.
    expect((await save({ ...SAME, booking_date: '2026-12-31', booking_time: '00:15' })).status).toBe(200)

    // A booking from last week keeps its date and time: a notes-only edit is not a reschedule.
    const past = {
      ...EXISTING,
      booking_date: '2026-12-08',
      start_datetime: '2026-12-08T18:00:00.000Z',
      end_datetime: '2026-12-08T19:30:00.000Z',
    }
    setup(past)
    const notesOnly = await save({ booking_date: '2026-12-08', booking_time: '18:00', duration_minutes: 90, internal_notes: 'Paid at the bar' })
    expect(notesOnly.status).toBe(200)
  })
})
