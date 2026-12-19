import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Review of 19 December 2026: a guest whose booking is still waiting for its deposit can cancel it
 * from the manage link. The hold ends, nothing is refunded because nothing was paid, the PayPal order
 * id is kept for the reconciliation sweep, and the booking still cannot be CHANGED until it is paid.
 */

const mocks = vi.hoisted(() => ({
  recordAnalyticsEvent: vi.fn(async () => undefined),
  refundAndNotifyOnCancel: vi.fn(async () => ({
    refundResult: { refunded: false, reason: 'no_deposit' },
    notified: true,
    notification: { status: 'sent', channel: 'email', fallbackUsed: false, error: null },
  })),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

vi.mock('@/lib/analytics/events', () => ({ recordAnalyticsEvent: mocks.recordAnalyticsEvent }))
vi.mock('@/lib/table-bookings/cancel-notify', () => ({ refundAndNotifyOnCancel: mocks.refundAndNotifyOnCancel }))
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }))

import {
  getGuestCancellationRefundNotice,
  getTableManagePreviewByRawToken,
  updateTableBookingByRawToken,
} from '@/lib/table-bookings/manage-booking'

type Filter = [string, ...unknown[]]

function buildSupabase(options: {
  status: string
  cancelReturns?: Record<string, unknown> | null
  refundRow?: Record<string, unknown> | null
}) {
  const updates: Array<{ values: Record<string, unknown>; filters: Filter[] }> = []

  const tokenQuery: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'in']) tokenQuery[method] = () => tokenQuery
  tokenQuery.maybeSingle = async () => ({
    data: {
      customer_id: 'customer-1',
      table_booking_id: 'booking-1',
      expires_at: '2030-06-04T23:00:00.000Z',
      consumed_at: null,
    },
    error: null,
  })

  function bookingsTable() {
    return {
      select: (columns: string) => {
        const q: Record<string, unknown> = {}
        q.eq = () => q
        q.maybeSingle = async () =>
          columns.includes('deposit_refund_cutoff_days')
            ? { data: options.refundRow ?? null, error: null }
            : {
                data: {
                  id: 'booking-1',
                  customer_id: 'customer-1',
                  booking_reference: 'TB-1',
                  status: options.status,
                  party_size: 4,
                  committed_party_size: 4,
                  special_requirements: null,
                  booking_type: 'regular',
                  booking_purpose: 'food',
                  start_datetime: '2026-06-10T19:00:00.000Z',
                  end_datetime: '2026-06-10T21:00:00.000Z',
                  is_outside_seating: false,
                  event_booking_id: null,
                },
                error: null,
              }
        return q
      },
      update: (values: Record<string, unknown>) => {
        const entry = { values, filters: [] as Filter[] }
        updates.push(entry)
        const q: Record<string, unknown> = {}
        for (const method of ['eq', 'is', 'in', 'or', 'not']) {
          q[method] = (...args: unknown[]) => {
            entry.filters.push([method, ...args])
            return q
          }
        }
        q.select = () => ({
          maybeSingle: async () => ({
            data:
              options.cancelReturns === undefined
                ? { id: 'booking-1', booking_reference: 'TB-1', booking_date: '2026-06-10' }
                : options.cancelReturns,
            error: null,
          }),
        })
        return q
      },
    }
  }

  const assignments: Record<string, unknown> = {}
  assignments.select = () => assignments
  assignments.eq = async () => ({ data: [], error: null })

  return {
    supabase: {
      from: vi.fn((table: string) => {
        if (table === 'guest_tokens') return tokenQuery
        if (table === 'table_bookings') return bookingsTable()
        if (table === 'booking_table_assignments') return assignments
        throw new Error(`Unexpected table: ${table}`)
      }),
    },
    updates,
  }
}

describe('a guest cancelling a booking that is waiting for its deposit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-04T10:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('offers the cancel button but not the change form', async () => {
    const { supabase } = buildSupabase({ status: 'pending_payment' })
    const preview = await getTableManagePreviewByRawToken(supabase as never, 'raw-token')
    expect(preview).toMatchObject({ state: 'ready', can_cancel: true, can_edit: false })
  })

  it('cancels, ends the hold, keeps the PayPal order id and refunds nothing', async () => {
    const { supabase, updates } = buildSupabase({ status: 'pending_payment' })

    const result = await updateTableBookingByRawToken(supabase as never, {
      rawToken: 'raw-token',
      action: 'cancel',
      cancellationReason: 'plans_changed',
    })

    expect(result).toMatchObject({ state: 'cancelled', status: 'cancelled', table_booking_id: 'booking-1' })
    expect(updates).toHaveLength(1)
    const [{ values, filters }] = updates
    expect(values).toMatchObject({ status: 'cancelled', cancelled_by: 'guest', hold_expires_at: null })
    expect(values).not.toHaveProperty('paypal_deposit_order_id')
    expect(filters).toEqual(
      expect.arrayContaining([
        ['eq', 'id', 'booking-1'],
        ['eq', 'status', 'pending_payment'],
        ['is', 'paypal_deposit_capture_id', null],
      ])
    )
    // The shared path, which finds no capture and says so to the guest.
    expect(mocks.refundAndNotifyOnCancel).toHaveBeenCalledWith(supabase, expect.objectContaining({
      bookingId: 'booking-1',
      source: 'guest_manage_link',
    }))
    expect(mocks.recordAnalyticsEvent).toHaveBeenCalledWith(supabase, expect.objectContaining({
      eventType: 'table_booking_cancelled',
      metadata: { cancelled_by: 'guest', deposit_unpaid: true },
    }))
  })

  it('refuses when the deposit was paid while the page was open, so the paid path decides the refund', async () => {
    const { supabase } = buildSupabase({ status: 'pending_payment', cancelReturns: null })
    const result = await updateTableBookingByRawToken(supabase as never, { rawToken: 'raw-token', action: 'cancel' })
    expect(result).toEqual({ state: 'blocked', reason: 'booking_not_confirmed' })
    expect(mocks.refundAndNotifyOnCancel).not.toHaveBeenCalled()
  })

  it('still refuses a change to the booking until the deposit is paid', async () => {
    const { supabase, updates } = buildSupabase({ status: 'pending_payment' })
    const result = await updateTableBookingByRawToken(supabase as never, {
      rawToken: 'raw-token',
      action: 'update',
      newPartySize: 5,
    })
    expect(result).toEqual({ state: 'blocked', reason: 'booking_not_confirmed' })
    expect(updates).toHaveLength(0)
  })

  it('leaves a confirmed booking on its own guard, with no hold field written', async () => {
    const { supabase, updates } = buildSupabase({ status: 'confirmed' })
    await updateTableBookingByRawToken(supabase as never, { rawToken: 'raw-token', action: 'cancel' })
    expect(updates[0].values).not.toHaveProperty('hold_expires_at')
    expect(updates[0].filters).toContainEqual(['eq', 'status', 'confirmed'])
    expect(updates[0].filters.some(([method]) => method === 'is')).toBe(false)
  })

  it('tells the guest at the confirm step that nothing was paid, so nothing comes back', async () => {
    const { supabase } = buildSupabase({
      status: 'pending_payment',
      refundRow: {
        booking_type: 'christmas',
        deposit_refund_cutoff_days: 7,
        status: 'pending_payment',
        paypal_deposit_capture_id: null,
      },
    })
    const notice = await getGuestCancellationRefundNotice(supabase as never, 'booking-1')
    expect(notice).toContain('has not been paid')
  })

  it('still refuses a cancelled booking', async () => {
    const { supabase, updates } = buildSupabase({ status: 'cancelled' })
    const result = await updateTableBookingByRawToken(supabase as never, { rawToken: 'raw-token', action: 'cancel' })
    expect(result).toMatchObject({ state: 'blocked' })
    expect(updates).toHaveLength(0)
  })
})
