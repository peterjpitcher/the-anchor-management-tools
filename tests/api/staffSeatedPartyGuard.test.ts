import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * Owner decision, 12 December 2026: staff cannot mark a seated party as a no-show or cancel it.
 * Today the table is freed under the party, the no-show tally goes up, or a cancel refunds the
 * deposit and texts the guest. A party seated and then left has had its visit: it cannot be
 * cancelled or marked a no-show either (cross-app review, 19 December 2026).
 */

const mocks = vi.hoisted(() => ({
  permission: vi.fn(),
  getTableBookingForFoh: vi.fn(),
  refundAndNotify: vi.fn(),
  expireStripe: vi.fn(),
  logAuditEvent: vi.fn(),
}))

vi.mock('@/lib/foh/api-auth', () => ({
  requireFohPermission: mocks.permission,
  requireBohTableBookingPermission: mocks.permission,
}))
vi.mock('@/lib/foh/bookings', () => ({
  getTableBookingForFoh: mocks.getTableBookingForFoh,
  hasUnpaidRequiredDeposit: vi.fn(() => false),
}))
vi.mock('@/lib/table-bookings/cancel-notify', () => ({ refundAndNotifyOnCancel: mocks.refundAndNotify }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(false) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.logAuditEvent }))
vi.mock('@/lib/payments/stripe', () => ({
  expireStripeCheckoutSession: mocks.expireStripe,
  isStripeConfigured: vi.fn(() => true),
}))

import { POST as postFohCancel } from '@/app/api/foh/bookings/[id]/cancel/route'
import { POST as postFohNoShow } from '@/app/api/foh/bookings/[id]/no-show/route'
import { POST as postBohStatus } from '@/app/api/boh/table-bookings/[id]/status/route'
import { DELETE as deleteBoh } from '@/app/api/boh/table-bookings/[id]/route'
import { buildStaffStatusTransitionPlan, VISITED_PARTY_ERROR } from '@/lib/table-bookings/staff-status-actions'
import { createRecordingSupabase } from '../mocks/recordingSupabase'

const ID = '00000000-0000-4000-8000-000000000001'
const MESSAGE = 'This party is seated. Mark them as left first.'

const SEATED = {
  id: ID,
  customer_id: 'customer-1',
  booking_reference: 'TB-1',
  status: 'confirmed',
  payment_status: 'pending',
  booking_type: 'regular',
  booking_date: '2026-12-12',
  booking_time: '12:00:00',
  start_datetime: '2026-12-12T12:00:00.000Z',
  party_size: 4,
  seated_at: '2026-12-12T12:05:00.000Z',
  left_at: null,
}

const SEATED_READ_EXTRAS = { deposit_refund_status: null, paypal_deposit_capture_id: null }

function setUp(booking: Record<string, unknown>) {
  const db = createRecordingSupabase({
    tables: {
      table_bookings: (query) => {
        const isUpdate = query.calls.some((call) => call.method === 'update')
        return isUpdate
          ? { data: { id: ID, status: 'cancelled' }, error: null }
          : { data: { ...booking, ...SEATED_READ_EXTRAS, ...booking }, error: null }
      },
    },
  })
  mocks.permission.mockResolvedValue({ ok: true, userId: 'user-1', supabase: db.client })
  mocks.getTableBookingForFoh.mockResolvedValue(booking)
  mocks.refundAndNotify.mockResolvedValue({ notification: null, refundResult: null })
  mocks.logAuditEvent.mockResolvedValue(undefined)
  return db
}

function updates(db: ReturnType<typeof createRecordingSupabase>) {
  return db.queries.filter((q) => q.table === 'table_bookings' && q.calls.some((c) => c.method === 'update'))
}

const params = { params: Promise.resolve({ id: ID }) }
const post = (url: string, body?: Record<string, unknown>) =>
  new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })

describe('a seated party cannot be cancelled or marked no-show by staff', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('the shared guard refuses cancel and no-show, and still allows left and a party that has gone', () => {
    for (const action of ['cancelled', 'no_show'] as const) {
      const refused = buildStaffStatusTransitionPlan({
        action,
        booking: SEATED,
        nowIso: '2026-12-12T13:00:00.000Z',
      })
      expect(refused).toEqual({ ok: false, status: 409, error: MESSAGE })
    }
    expect(
      buildStaffStatusTransitionPlan({ action: 'left', booking: SEATED, nowIso: '2026-12-12T13:00:00.000Z' }).ok,
    ).toBe(true)
    // Seated and then left: the party has had its visit (cross-app review, 19 December 2026). A
    // cancel would refund a deposit the till may already have taken off the bill, so both stay
    // refused, with their own sentence.
    for (const action of ['cancelled', 'no_show'] as const) {
      expect(
        buildStaffStatusTransitionPlan({
          action,
          booking: { ...SEATED, left_at: '2026-12-12T12:50:00.000Z' },
          nowIso: '2026-12-12T13:00:00.000Z',
        }),
      ).toEqual({ ok: false, status: 409, error: VISITED_PARTY_ERROR })
    }
  })

  it('BOH status route refuses cancelled and no_show and writes nothing', async () => {
    for (const action of ['cancelled', 'no_show']) {
      const db = setUp(SEATED)
      const response = await postBohStatus(post(`/api/boh/table-bookings/${ID}/status`, { action }), params)
      expect(response.status).toBe(409)
      expect((await response.json()).error).toBe(MESSAGE)
      expect(updates(db)).toHaveLength(0)
      expect(mocks.refundAndNotify).not.toHaveBeenCalled()
    }
  })

  it('FOH no-show route refuses and writes nothing', async () => {
    const db = setUp(SEATED)
    const response = await postFohNoShow(post(`/api/foh/bookings/${ID}/no-show`), params)
    expect(response.status).toBe(409)
    expect((await response.json()).error).toBe(MESSAGE)
    expect(updates(db)).toHaveLength(0)
  })

  it('FOH cancel route refuses before expiring a payment session, refunding or texting', async () => {
    const db = setUp(SEATED)
    const response = await postFohCancel(post(`/api/foh/bookings/${ID}/cancel`), params)
    expect(response.status).toBe(409)
    expect((await response.json()).error).toBe(MESSAGE)
    expect(updates(db)).toHaveLength(0)
    expect(mocks.expireStripe).not.toHaveBeenCalled()
    expect(mocks.refundAndNotify).not.toHaveBeenCalled()
  })

  it('FOH cancel route refuses a party that was seated and has left, so no deposit is refunded', async () => {
    const db = setUp({ ...SEATED, left_at: '2026-12-12T12:50:00.000Z' })
    const response = await postFohCancel(post(`/api/foh/bookings/${ID}/cancel`), params)
    expect(response.status).toBe(409)
    expect((await response.json()).error).toBe(VISITED_PARTY_ERROR)
    expect(updates(db)).toHaveLength(0)
    expect(mocks.refundAndNotify).not.toHaveBeenCalled()
  })

  it('BOH delete (a soft cancel) refuses a seated party', async () => {
    const db = setUp(SEATED)
    const response = await deleteBoh(
      new NextRequest(`http://localhost/api/boh/table-bookings/${ID}`, { method: 'DELETE' }),
      params,
    )
    expect(response.status).toBe(409)
    expect((await response.json()).error).toBe(MESSAGE)
    expect(updates(db)).toHaveLength(0)
    expect(mocks.expireStripe).not.toHaveBeenCalled()
    expect(mocks.refundAndNotify).not.toHaveBeenCalled()
  })

  it('happy path unchanged: an unseated booking still cancels from the FOH route', async () => {
    const db = setUp({ ...SEATED, seated_at: null })
    const response = await postFohCancel(post(`/api/foh/bookings/${ID}/cancel`), params)
    expect(response.status).toBe(200)
    expect(updates(db)).toHaveLength(1)
    expect(mocks.refundAndNotify).toHaveBeenCalledTimes(1)
  })
})
