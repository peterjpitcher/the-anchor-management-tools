import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * getBookingById, the booking page's main read: no SMS queue or documents, the newest history
 * entries only unless the full history is asked for, and the ledger and emails read alongside.
 */

type Call = { table: string; select?: string; limits: Array<{ count: number; options?: unknown }> }

const state = vi.hoisted(() => ({
  calls: [] as Call[],
  booking: null as Record<string, unknown> | null,
  emails: [] as Array<Record<string, unknown>>,
  order: [] as string[],
}))

function builder(table: string) {
  const call: Call = { table, limits: [] }
  state.calls.push(call)
  const chain: Record<string, unknown> = {
    select(columns: string) {
      call.select = columns
      return chain
    },
    order() {
      return chain
    },
    eq() {
      return chain
    },
    limit(count: number, options?: unknown) {
      call.limits.push({ count, options })
      return chain
    },
    async maybeSingle() {
      state.order.push(`booking:${table}`)
      if (table === 'venue_spaces') return { data: { id: 'space-1', name: 'Function Room' }, error: null }
      return { data: state.booking, error: null }
    },
  }
  return chain
}

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: builder })) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from: builder })) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/private-bookings/payment-ledger', () => ({
  readBookingPaymentLedger: vi.fn(async () => {
    state.order.push('ledger')
    return { payments: [], appliedDepositAmount: 0, supplementaryChargesTotal: 0, invoiceBalanceTotal: null, creditsTotal: 0 }
  }),
  readBookingPaymentLedgers: vi.fn(),
}))
vi.mock('@/lib/private-bookings/email-timeline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/private-bookings/email-timeline')>()),
  loadPrivateBookingEmails: vi.fn(async (_id: string, limit: number) => {
    state.order.push(`emails:${limit}`)
    return { rows: state.emails, error: null }
  }),
}))

import { BOOKING_DETAIL_HISTORY_LIMIT, getBookingById } from '@/services/private-bookings/queries'

function audit(n: number) {
  return {
    id: `audit-${n}`,
    booking_id: 'booking-1',
    action: 'status_updated',
    performed_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) - n * 60_000).toISOString(),
  }
}

beforeEach(() => {
  state.calls = []
  state.order = []
  state.emails = []
  state.booking = {
    id: 'booking-1',
    event_date: '2027-03-20',
    deposit_amount: 250,
    deposit_paid_date: null,
    requested_space_id: 'space-1',
    items: [{ id: 'item-1', line_total: 100 }],
    payments: [],
    audits: [audit(1), audit(2)],
  }
})

describe('getBookingById', () => {
  it('reads no SMS queue or documents, and only the room, package and supplier fields shown', async () => {
    await getBookingById('booking-1')

    const select = state.calls.find((call) => call.table === 'private_bookings')?.select ?? ''
    expect(select).not.toContain('private_booking_sms_queue')
    expect(select).not.toContain('private_booking_documents')
    expect(select).toContain('space:venue_spaces(id, name)')
    expect(select).toContain('package:catering_packages(id, name, pricing_model)')
    expect(select).toContain('vendor:vendors(id, name, service_type)')
  })

  it('asks for one history entry more than it shows, and returns the booking as before', async () => {
    const result = await getBookingById('booking-1')

    const call = state.calls.find((c) => c.table === 'private_bookings')
    expect(call?.limits).toEqual([{ count: BOOKING_DETAIL_HISTORY_LIMIT + 1, options: { foreignTable: 'private_booking_audit' } }])
    expect(result.audit_trail?.map((entry) => entry.id)).toEqual(['audit-1', 'audit-2'])
    expect(result.audit_trail_has_more).toBe(false)
    expect(result.requested_space_name).toBe('Function Room')
    expect(result.calculated_total).toBe(100)
    expect(result).not.toHaveProperty('audits')
  })

  it('says there is older history when more entries exist than it shows', async () => {
    state.booking!.audits = Array.from({ length: BOOKING_DETAIL_HISTORY_LIMIT + 1 }, (_, i) => audit(i + 1))

    const result = await getBookingById('booking-1')

    expect(result.audit_trail).toHaveLength(BOOKING_DETAIL_HISTORY_LIMIT)
    expect(result.audit_trail_has_more).toBe(true)
  })

  it('caps the history with the emails merged in, newest first', async () => {
    state.booking!.audits = Array.from({ length: BOOKING_DETAIL_HISTORY_LIMIT }, (_, i) => audit(i + 1))
    state.emails = [
      { id: 'email-1', created_at: '2026-10-02T09:00:00.000Z', sent_at: '2026-10-02T09:00:00.000Z', comm_type: null, subject: 'Hi', status: 'delivered', to_address: 'a@example.com', error: null, direction: 'outbound' },
    ]

    const result = await getBookingById('booking-1')

    expect(result.audit_trail).toHaveLength(BOOKING_DETAIL_HISTORY_LIMIT)
    expect(result.audit_trail?.[0].id).toBe('email:email-1')
    expect(result.audit_trail_has_more).toBe(true)
  })

  it('reads the whole history when asked', async () => {
    state.booking!.audits = Array.from({ length: BOOKING_DETAIL_HISTORY_LIMIT + 5 }, (_, i) => audit(i + 1))

    const result = await getBookingById('booking-1', { fullHistory: true })

    expect(state.calls.find((c) => c.table === 'private_bookings')?.limits).toEqual([])
    expect(result.audit_trail).toHaveLength(BOOKING_DETAIL_HISTORY_LIMIT + 5)
    expect(result.audit_trail_has_more).toBe(false)
    expect(state.order).toContain('emails:500')
  })

  it('starts the ledger and email reads before the booking query answers', async () => {
    await getBookingById('booking-1')

    const bookingAt = state.order.indexOf('booking:private_bookings')
    expect(state.order.indexOf('ledger')).toBeLessThan(bookingAt)
    expect(state.order.indexOf(`emails:${BOOKING_DETAIL_HISTORY_LIMIT}`)).toBeLessThan(bookingAt)
  })

  it('still reports a missing booking as not found', async () => {
    state.booking = null

    await expect(getBookingById('booking-1')).rejects.toThrow('Booking not found')
  })
})
