import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  covers: [] as Array<{ ordinal: number; guest_name: string | null }>,
  policy: null as Record<string, unknown> | null,
  canManage: false,
  settings: {} as Record<string, number>,
  bookingColumns: [] as string[],
}))

vi.mock('@/lib/foh/api-auth', () => ({
  requireFohPermission: vi.fn(async () => ({
    ok: true,
    userId: 'user-1',
    supabase: {
      from: (table: string) => ({
        select: (columns: string) => ({
          ...(table === 'table_bookings' ? (state.bookingColumns.push(columns), {}) : {}),
          eq: (_column: string, value: string) =>
            table === 'booking_preorder_covers'
              ? Promise.resolve({ data: state.covers, error: null })
              : table === 'system_settings'
                ? {
                    maybeSingle: async () => ({
                      data: value in state.settings ? { value: { value: state.settings[value] } } : null,
                      error: null,
                    }),
                  }
                : { maybeSingle: async () => ({ data: state.row, error: null }) },
        }),
      }),
      rpc: async () => ({ data: state.policy, error: null }),
    },
  })),
  tableBookingsManagerCheck: () => async () => state.canManage,
}))

import { GET } from '@/app/api/foh/bookings/[id]/christmas-courses/route'

const ID = '11111111-1111-4111-8111-111111111111'

async function read(row: Record<string, unknown>) {
  state.row = row
  const response = await GET(new NextRequest(`http://localhost/api/foh/bookings/${ID}/christmas-courses`), {
    params: Promise.resolve({ id: ID }),
  })
  return response.json()
}

beforeEach(() => {
  state.settings = {}
  state.covers = []
  state.policy = { multiple_courses_available: true }
  state.canManage = false
})

// BK-057: the party-size dialogs offer to record courses once on a Christmas booking with none.
describe('GET /api/foh/bookings/[id]/christmas-courses', () => {
  it('lets a Christmas booking with no courses have them set', async () => {
    expect(await read({ booking_type: 'christmas', booking_period_answer: true, christmas_course_counts: null })).toEqual({
      course_counts: null,
      can_set: true,
      seat_names: [],
      deadline: 'open',
      can_change_late: false,
      staff_max_party: 60,
    })
  })

  // Owner decisions of 10 November 2026: the dialog offers as many seats as staff may book, from
  // christmas_staff_max_party, not a number of its own.
  it('gives the staff Christmas limit from the setting, and only on a Christmas booking', async () => {
    state.settings = { christmas_staff_max_party: 45 }
    expect(
      await read({ booking_type: 'christmas', booking_period_answer: true, christmas_course_counts: [1, 1, 1, 1] }),
    ).toMatchObject({ staff_max_party: 45 })
    expect(await read({ booking_type: 'regular', booking_period_answer: null, christmas_course_counts: null })).not.toHaveProperty(
      'staff_max_party',
    )
  })

  it('returns recorded courses and does not offer to set them again', async () => {
    expect(
      await read({ booking_type: 'christmas', booking_period_answer: true, christmas_course_counts: [3, 1, 1, 1] }),
    ).toMatchObject({ course_counts: [3, 1, 1, 1], can_set: false })
  })

  it('never offers courses on another kind of booking', async () => {
    expect(await read({ booking_type: 'regular', booking_period_answer: null, christmas_course_counts: null })).toEqual({
      course_counts: null,
      can_set: false,
      seat_names: [],
      deadline: 'none',
      can_change_late: false,
    })
  })

  // BK-054: staff pick who is leaving by name, and see whether the change is late (D21).
  it('names each seat the booker named, in seat order', async () => {
    state.covers = [{ ordinal: 2, guest_name: ' Dave ' }, { ordinal: 1, guest_name: null }]
    expect(
      await read({ booking_type: 'christmas', booking_period_answer: true, christmas_course_counts: [3, 2, 1, 1] }),
    ).toMatchObject({ seat_names: [null, 'Dave', null, null] })
  })

  it('says when the deadline has passed and whether this user may still change the party', async () => {
    state.policy = { multiple_courses_available: false }
    state.canManage = true
    expect(
      await read({ booking_type: 'christmas', booking_period_answer: true, christmas_course_counts: [1, 1, 1, 1] }),
    ).toMatchObject({ deadline: 'closed', can_change_late: true })
  })
})


describe('GET /api/foh/bookings/[id]/christmas-courses reads only what it uses', () => {
  it('names its columns instead of select(*)', async () => {
    state.bookingColumns = []
    await read({ booking_type: 'christmas', booking_period_answer: true, christmas_course_counts: [2, 3] })
    expect(state.bookingColumns).toEqual(['christmas_course_counts, booking_type, booking_date, booking_period_answer'])
  })
})
