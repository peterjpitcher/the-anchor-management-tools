import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * Seating a booking: the FOH iPad refuses while a required deposit is unpaid, and the till seats
 * the party and flags it (owner, 29 November 2026).
 */

const state = vi.hoisted(() => ({
  unpaid: false,
  updates: [] as unknown[],
  audits: [] as Array<{ operation_type: string; additional_info?: Record<string, unknown> }>,
}))

const row = { id: 'b1', status: 'seated', seated_at: '2026-11-29T18:00:00.000Z', left_at: null, no_show_at: null, cancelled_at: null, updated_at: null }

function supabase() {
  const chain: Record<string, unknown> = {}
  chain.select = () => chain
  chain.eq = () => chain
  chain.update = (values: unknown) => {
    state.updates.push(values)
    return chain
  }
  chain.maybeSingle = async () => ({ data: row, error: null })
  return { from: () => chain }
}

vi.mock('@/lib/foh/api-auth', () => ({
  requireFohPermission: async () => ({ ok: true, userId: 'foh-login', supabase: supabase() }),
}))
vi.mock('@/lib/foh/bookings', () => ({
  getTableBookingForFoh: async () => ({ id: 'b1', status: 'confirmed', seated_at: null, left_at: null }),
  hasUnpaidRequiredDeposit: () => state.unpaid,
}))
vi.mock('@/lib/table-bookings/staff-status-actions', () => ({
  buildStaffStatusTransitionPlan: () => ({ ok: true, plan: { update: { status: 'seated' } } }),
}))
vi.mock('@/lib/table-bookings/reinstate-check', () => ({ checkNoShowCanComeBack: async () => null }))
vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: async (entry: { operation_type: string; additional_info?: Record<string, unknown> }) => {
    state.audits.push(entry)
  },
}))

const ID = '0d4e8a52-9c43-4b8e-a1f0-2a6f7f0c1d11'
const call = async (source: 'foh' | 'till') => {
  const { seatBooking } = await import('@/lib/foh/seat-booking')
  return seatBooking(new NextRequest(`https://management.example.com/api/${source}/foh/bookings/${ID}/seated`), { params: Promise.resolve({ id: ID }) }, {
    allowUnpaidDeposit: source === 'till',
    source,
  })
}

beforeEach(() => {
  state.unpaid = false
  state.updates = []
  state.audits = []
})

describe('seatBooking', () => {
  it('refuses on the FOH iPad while a required deposit is unpaid, changing nothing', async () => {
    state.unpaid = true

    const response = await call('foh')

    expect(response.status).toBe(409)
    expect(state.updates).toEqual([])
  })

  it('seats the party from the till and flags the unpaid deposit', async () => {
    state.unpaid = true

    const response = await call('till')

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ success: true, depositUnpaid: true })
    expect(state.updates).toEqual([{ status: 'seated' }])
    expect(state.audits).toEqual([
      expect.objectContaining({ operation_type: 'table_booking.seated', additional_info: { source: 'till', deposit_unpaid: true } }),
    ])
  })

  it.each(['foh', 'till'] as const)('seats a party with nothing owed from the %s, with no flag', async (source) => {
    const response = await call(source)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ success: true, depositUnpaid: false })
    expect(state.audits[0]?.additional_info).toEqual({ source })
  })
})
