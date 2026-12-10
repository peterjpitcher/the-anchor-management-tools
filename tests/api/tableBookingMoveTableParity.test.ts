import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('@/lib/foh/api-auth', () => ({
  requireFohPermission: vi.fn(),
  requireBohTableBookingPermission: vi.fn(),
}))

vi.mock('@/lib/foh/bookings', () => ({
  getTableBookingForFoh: vi.fn(),
}))

vi.mock('@/lib/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn(),
}))

import { requireBohTableBookingPermission, requireFohPermission } from '@/lib/foh/api-auth'
import { getTableBookingForFoh } from '@/lib/foh/bookings'
import { logAuditEvent } from '@/app/actions/audit'
import { GET as getFohMoveTable, POST as postFohMoveTable } from '@/app/api/foh/bookings/[id]/move-table/route'
import { GET as getBohMoveTable, POST as postBohMoveTable } from '@/app/api/boh/table-bookings/[id]/move-table/route'

const BOOKING_ID = '00000000-0000-4000-8000-000000000001'
const TARGET_TABLE_ID = '11111111-1111-4111-8111-111111111111'
const CURRENT_TABLE_ID = '22222222-2222-4222-8222-222222222222'

// Every staff move pins the booking (table_pinned = true); the mock records the writes.
const pinUpdates: Array<Record<string, unknown>> = []

function buildMoveTableSupabase(opts: { moveFails?: boolean; pinFails?: boolean } = {}) {
  const tablesOrderSecond = vi.fn().mockResolvedValue({
    data: [
      {
        id: TARGET_TABLE_ID,
        table_number: '1',
        name: 'One',
        capacity: 4,
        is_bookable: true,
      },
    ],
    error: null,
  })
  const tablesOrderFirst = vi.fn().mockReturnValue({ order: tablesOrderSecond })
  const tablesSelect = vi.fn().mockReturnValue({ order: tablesOrderFirst })

  const existingAssignmentEq = vi.fn().mockResolvedValue({
    data: [{ table_id: CURRENT_TABLE_ID }],
    error: null,
  })
  const moveLookupEq = vi.fn().mockResolvedValue({
    data: [{ table_booking_id: BOOKING_ID, table_id: CURRENT_TABLE_ID }],
    error: null,
  })
  const communalGt = vi.fn().mockResolvedValue({ data: [], error: null })
  const communalLt = vi.fn().mockReturnValue({ gt: communalGt })
  const communalIn = vi.fn().mockReturnValue({ lt: communalLt })
  const overlapGt = vi.fn().mockResolvedValue({ data: [], error: null })
  const overlapLt = vi.fn().mockReturnValue({ gt: overlapGt })
  const overlapNeq = vi.fn().mockReturnValue({ lt: overlapLt })
  const overlapIn = vi.fn().mockReturnValue({ neq: overlapNeq })

  const assignmentSelect = vi.fn((columns: string) => {
    if (columns === 'table_id, end_datetime') {
      return { eq: existingAssignmentEq }
    }
    if (columns === 'table_booking_id, table_id') {
      return { eq: moveLookupEq }
    }
    if (columns === 'table_id, table_booking_id') {
      return { in: overlapIn }
    }
    throw new Error(`Unexpected select columns: ${columns}`)
  })

  const insert = vi.fn().mockResolvedValue({ error: null })
  const deleteNeq = vi.fn().mockResolvedValue({ error: null })
  const deleteIn = vi.fn().mockResolvedValue({ error: null })
  const deleteEq = vi.fn().mockReturnValue({ neq: deleteNeq, in: deleteIn })
  const del = vi.fn().mockReturnValue({ eq: deleteEq })

  return {
    from: vi.fn((table: string) => {
      if (table === 'tables') {
        return { select: tablesSelect }
      }
      if (table === 'booking_table_assignments') {
        return { select: assignmentSelect, insert, delete: del }
      }
      if (table === 'table_join_links') {
        return {
          select: vi.fn().mockResolvedValue({ data: [], error: null }),
        }
      }
      if (table === 'event_communal_seat_allocations') {
        return {
          select: vi.fn().mockReturnValue({ in: communalIn }),
        }
      }
      if (table === 'table_bookings') {
        return {
          select: vi.fn().mockReturnValue({
            in: vi.fn().mockResolvedValue({ data: [], error: null }),
          }),
          update: vi.fn((payload: Record<string, unknown>) => {
            pinUpdates.push(payload)
            return {
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockResolvedValue(
                    opts.pinFails ? { data: null, error: { message: 'boom' } } : { data: [{ id: BOOKING_ID }], error: null }
                  ),
                }),
              }),
            }
          }),
        }
      }
      throw new Error(`Unexpected table: ${table}`)
    }),
    rpc: vi.fn((fn: string) => {
      if (fn === 'move_table_booking_assignments_v05') {
        if (opts.moveFails) return Promise.resolve({ data: null, error: { message: 'boom' } })
        return Promise.resolve({
          data: { state: 'moved', table_booking_id: BOOKING_ID, table_ids: [TARGET_TABLE_ID] },
          error: null,
        })
      }
      return Promise.resolve({ data: false, error: null })
    }),
  }
}

describe('FOH/BOH move-table parity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    pinUpdates.length = 0
    ;(getTableBookingForFoh as unknown as Mock).mockResolvedValue({
      id: BOOKING_ID,
      status: 'confirmed',
      booking_date: '2026-02-23',
      booking_time: '12:00:00',
      start_datetime: null,
      end_datetime: null,
      duration_minutes: 90,
      party_size: 2,
    })
  })

  it('returns equivalent GET availability payloads for FOH and BOH', async () => {
    const fohSupabase = buildMoveTableSupabase()
    ;(requireFohPermission as unknown as Mock).mockResolvedValueOnce({
      ok: true,
      userId: 'user-1',
      supabase: fohSupabase,
    })
    const fohResponse = await getFohMoveTable({} as any, {
      params: Promise.resolve({ id: BOOKING_ID }),
    })
    const fohPayload = await fohResponse.json()

    const bohSupabase = buildMoveTableSupabase()
    ;(requireBohTableBookingPermission as unknown as Mock).mockResolvedValueOnce({
      ok: true,
      userId: 'user-1',
      supabase: bohSupabase,
    })
    const bohResponse = await getBohMoveTable({} as any, {
      params: Promise.resolve({ id: BOOKING_ID }),
    })
    const bohPayload = await bohResponse.json()

    expect(fohResponse.status).toBe(200)
    expect(bohResponse.status).toBe(200)
    expect(bohPayload).toEqual(fohPayload)
  })

  it('returns equivalent POST move-table payloads for FOH and BOH', async () => {
    const fohSupabase = buildMoveTableSupabase()
    ;(requireFohPermission as unknown as Mock).mockResolvedValueOnce({
      ok: true,
      userId: 'user-1',
      supabase: fohSupabase,
    })
    const fohRequest = new Request('http://localhost/api/foh/bookings/booking-1/move-table', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ table_id: TARGET_TABLE_ID }),
    })
    const fohResponse = await postFohMoveTable(fohRequest as any, {
      params: Promise.resolve({ id: BOOKING_ID }),
    })
    const fohPayload = await fohResponse.json()

    const bohSupabase = buildMoveTableSupabase()
    ;(requireBohTableBookingPermission as unknown as Mock).mockResolvedValueOnce({
      ok: true,
      userId: 'user-1',
      supabase: bohSupabase,
    })
    const bohRequest = new Request('http://localhost/api/boh/table-bookings/booking-1/move-table', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ table_id: TARGET_TABLE_ID }),
    })
    const bohResponse = await postBohMoveTable(bohRequest as any, {
      params: Promise.resolve({ id: BOOKING_ID }),
    })
    const bohPayload = await bohResponse.json()

    expect(fohResponse.status).toBe(200)
    expect(bohResponse.status).toBe(200)
    expect(bohPayload).toEqual(fohPayload)
    // One pin per staff move, on both surfaces, and the audit row says so.
    expect(pinUpdates).toEqual([{ table_pinned: true }, { table_pinned: true }])
    expect(fohPayload.data.table_pinned).toBe(true)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 'user-1',
      operation_type: 'move_table',
      resource_type: 'table_booking',
      resource_id: BOOKING_ID,
      operation_status: 'success',
      old_values: { table_ids: [CURRENT_TABLE_ID] },
      new_values: expect.objectContaining({ table_id: TARGET_TABLE_ID, table_pinned: true }),
      additional_info: { surface: 'foh' },
    }))
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 'user-1',
      operation_type: 'move_table',
      resource_type: 'table_booking',
      resource_id: BOOKING_ID,
      operation_status: 'success',
      old_values: { table_ids: [CURRENT_TABLE_ID] },
      new_values: expect.objectContaining({ table_id: TARGET_TABLE_ID }),
      additional_info: { surface: 'boh' },
    }))
  })

  async function postFoh(supabase: unknown) {
    ;(requireFohPermission as unknown as Mock).mockResolvedValueOnce({ ok: true, userId: 'user-1', supabase })
    const response = await postFohMoveTable(
      new Request('http://localhost/x', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ table_id: TARGET_TABLE_ID }),
      }) as any,
      { params: Promise.resolve({ id: BOOKING_ID }) },
    )
    return { response, payload: await response.json() }
  }

  it('writes no pin when the move itself fails', async () => {
    const { response } = await postFoh(buildMoveTableSupabase({ moveFails: true }))
    expect(response.status).toBe(500)
    expect(pinUpdates).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('says the booking is not pinned, in the response and the audit row, when the pin write fails', async () => {
    const { response, payload } = await postFoh(buildMoveTableSupabase({ pinFails: true }))
    expect(response.status).toBe(200)
    expect(payload.data.table_pinned).toBe(false)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      new_values: expect.objectContaining({ table_pinned: false }),
    }))
  })
})

describe('pinAfterStaffMove', () => {
  it('reports an unpinned booking, loudly, when no indoor row matches (outside booking)', async () => {
    const { pinAfterStaffMove } = await import('@/lib/table-bookings/table-pin')
    const supabase = {
      from: () => ({
        update: () => ({
          eq: () => ({ eq: () => ({ select: async () => ({ data: [], error: null }) }) }),
        }),
      }),
    }
    await expect(pinAfterStaffMove(supabase as any, BOOKING_ID)).resolves.toEqual({ pinned: false })
  })
})
