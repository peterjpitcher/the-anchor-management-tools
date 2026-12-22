import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * getEventBookings reads payments, check-ins, ticket lines and refund requests for the event's
 * bookings. They are independent, so they run together rather than one after another.
 */

const mocks = vi.hoisted(() => ({
  checkUserPermission: vi.fn(),
  loadBookingItemsWithTypes: vi.fn(),
  getDefaultTicketTypeId: vi.fn(),
  loadOpenEventRefundRequests: vi.fn(),
  started: [] as string[],
  release: null as null | (() => void),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: mocks.checkUserPermission }))
vi.mock('@/services/events', () => ({ EventService: {}, eventSchema: {} }))
vi.mock('@/services/event-bookings', () => ({ EventBookingService: { createBooking: vi.fn(), normalizeBookingMode: vi.fn() } }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/events/ticket-type-queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/events/ticket-type-queries')>()),
  loadBookingItemsWithTypes: mocks.loadBookingItemsWithTypes,
  getDefaultTicketTypeId: mocks.getDefaultTicketTypeId,
}))
vi.mock('@/lib/events/refund-requests', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/events/refund-requests')>()),
  loadOpenEventRefundRequests: mocks.loadOpenEventRefundRequests,
}))

const EVENT_ID = 'event-1'
const bookingRows = [
  { id: 'booking-1', customer_id: 'customer-1', event_id: EVENT_ID, seats: 2, status: 'confirmed', created_at: '2026-12-01T10:00:00Z' },
]

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const method of ['select', 'eq', 'in', 'order']) chain[method] = () => chain
      chain.then = (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => {
        if (table === 'bookings') return Promise.resolve({ data: bookingRows, error: null }).then(resolve, reject)
        mocks.started.push(table)
        if (table === 'payments') {
          // Held until the check-ins read has started: run one after the other, this never settles.
          return new Promise((done) => { mocks.release = () => done({ data: [{ event_booking_id: 'booking-1', amount: 20, status: 'succeeded', charge_type: 'prepaid_event', payment_method: null, payment_provider: 'paypal' }], error: null }) }).then(resolve, reject)
        }
        if (table === 'event_check_ins') {
          mocks.release?.()
          return Promise.resolve({ data: [{ id: 'check-in-1', booking_id: 'booking-1', customer_id: 'customer-1', check_in_method: 'kiosk' }], error: null }).then(resolve, reject)
        }
        return Promise.resolve({ data: [], error: null }).then(resolve, reject)
      }
      return chain
    },
  }),
}))

import { getEventBookings } from '@/app/actions/event-bookings-staff'

describe('getEventBookings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.started = []
    mocks.release = null
    mocks.checkUserPermission.mockResolvedValue(true)
    mocks.loadBookingItemsWithTypes.mockResolvedValue(new Map())
    mocks.loadOpenEventRefundRequests.mockResolvedValue(new Map())
  })

  it('reads payments and check-ins together and joins them onto each booking', async () => {
    const result = await getEventBookings(EVENT_ID)

    expect(mocks.started).toEqual(['payments', 'event_check_ins'])
    expect(mocks.loadBookingItemsWithTypes).toHaveBeenCalledWith(expect.anything(), ['booking-1'])
    expect(mocks.loadOpenEventRefundRequests).toHaveBeenCalledWith(expect.anything(), ['booking-1'])
    expect(result.data?.[0]).toMatchObject({
      id: 'booking-1',
      paid_amount: 20,
      payment_status_summary: 'Paid',
      payment_method_summary: 'PayPal',
      check_in: { id: 'check-in-1', check_in_method: 'kiosk' },
      refund_requests: [],
    })
  })

  it('still lists the bookings when the ticket lines and refund requests cannot be read', async () => {
    mocks.loadBookingItemsWithTypes.mockRejectedValue(new Error('timeout'))
    mocks.loadOpenEventRefundRequests.mockRejectedValue(new Error('timeout'))

    const result = await getEventBookings(EVENT_ID)

    expect(result.error).toBeUndefined()
    expect(result.data?.[0]).toMatchObject({ id: 'booking-1', ticket_breakdown: null, charge_total: null, refund_requests: [] })
  })
})
