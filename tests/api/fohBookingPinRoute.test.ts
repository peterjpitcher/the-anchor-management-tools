import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

/**
 * Staff lock a booking to its table, or let the system move it again, from the FOH panel and the
 * till. Same permission as move-table; every change is audited; an outside booking has no table to
 * lock.
 */

const mocks = vi.hoisted(() => ({
  permission: vi.fn(),
  audit: vi.fn(),
  update: vi.fn(),
  booking: { data: null as unknown, error: null as { message: string } | null },
  assignmentCount: 1 as number | null,
  updateError: null as { message: string } | null,
}))

vi.mock('@/lib/foh/api-auth', () => ({ requireFohPermission: mocks.permission }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.audit }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }))

import { POST } from '@/app/api/foh/bookings/[id]/pin/route'

const ID = '11111111-1111-4111-8111-111111111111'

function send(body: unknown, id = ID) {
  return POST(
    new NextRequest(`http://localhost/api/foh/bookings/${id}/pin`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
    { params: Promise.resolve({ id }) },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.booking = { data: { id: ID, status: 'confirmed', is_outside_seating: false, table_pinned: false }, error: null }
  mocks.assignmentCount = 1
  mocks.updateError = null
  mocks.audit.mockResolvedValue(undefined)
  mocks.permission.mockResolvedValue({
    ok: true,
    userId: 'user-1',
    supabase: {
      from: (table: string) => {
        if (table === 'table_bookings') {
          return {
            select: () => ({ eq: () => ({ maybeSingle: async () => mocks.booking }) }),
            update: (payload: unknown) => {
              mocks.update(payload)
              return { eq: async () => ({ error: mocks.updateError }) }
            },
          }
        }
        if (table === 'booking_table_assignments') {
          return { select: () => ({ eq: async () => ({ count: mocks.assignmentCount, error: null }) }) }
        }
        throw new Error(`Unexpected table ${table}`)
      },
    },
  })
})

describe('POST /api/foh/bookings/[id]/pin', () => {
  it('refuses without permission and writes nothing', async () => {
    mocks.permission.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const response = await send({ pinned: true })
    expect(response.status).toBe(403)
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('locks the booking, audits it and returns the snapshot the panel patches in', async () => {
    const response = await send({ pinned: true })
    const json = await response.json()
    expect(response.status).toBe(200)
    expect(mocks.update).toHaveBeenCalledWith({ table_pinned: true })
    expect(json.booking).toEqual({ id: ID, table_pinned: true })
    expect(mocks.audit.mock.calls[0][0]).toMatchObject({
      user_id: 'user-1',
      operation_type: 'pin_table',
      resource_id: ID,
      old_values: { table_pinned: false },
      new_values: { table_pinned: true },
    })
  })

  it('clears the pin and audits it', async () => {
    mocks.booking = { data: { id: ID, status: 'confirmed', is_outside_seating: false, table_pinned: true }, error: null }
    const response = await send({ pinned: false })
    expect(response.status).toBe(200)
    expect(mocks.update).toHaveBeenCalledWith({ table_pinned: false })
    expect(mocks.audit.mock.calls[0][0]).toMatchObject({
      operation_type: 'unpin_table',
      old_values: { table_pinned: true },
      new_values: { table_pinned: false },
    })
  })

  it('refuses to lock an outside booking', async () => {
    mocks.booking = { data: { id: ID, status: 'confirmed', is_outside_seating: true, table_pinned: false }, error: null }
    const response = await send({ pinned: true })
    expect(response.status).toBe(409)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('refuses to lock a booking that holds no table', async () => {
    mocks.assignmentCount = 0
    const response = await send({ pinned: true })
    expect(response.status).toBe(409)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('shows staff the failure, and does not audit a success, when the write fails', async () => {
    mocks.updateError = { message: 'boom' }
    const response = await send({ pinned: true })
    expect(response.status).toBe(500)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('refuses a bad body, a bad id and a missing booking', async () => {
    expect((await send({ pinned: 'yes' })).status).toBe(400)
    expect((await send({ pinned: true }, 'not-a-uuid')).status).toBe(400)
    mocks.booking = { data: null, error: null }
    expect((await send({ pinned: true })).status).toBe(404)
    expect(mocks.update).not.toHaveBeenCalled()
  })
})
