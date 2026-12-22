import { beforeEach, describe, expect, it, vi } from 'vitest'

// The booking page reads the booking, its items, audit trail and refunds at once, and tells a
// missing booking (404) from a database failure (the error page, with a retry).

const notFoundMock = vi.hoisted(() => vi.fn(() => { throw new Error('NEXT_NOT_FOUND') }))
vi.mock('next/navigation', () => ({
  notFound: notFoundMock,
  redirect: vi.fn(() => { throw new Error('NEXT_REDIRECT') }),
}))
vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(async () => true),
  getUserPermissions: vi.fn(async () => ({ success: true, data: [] })),
}))
vi.mock('@/lib/messaging/staff-email-option', () => ({ resolveCustomerStaffEmailOption: vi.fn(async () => undefined) }))
vi.mock('@/lib/table-bookings/preorder', () => ({
  isPreorderEnabled: vi.fn(),
  isPreorderSelectionCourse: vi.fn(),
  loadPreorderOrder: vi.fn(),
}))
vi.mock('@/components/features/table-bookings/preorder/SeasonalPreorderSection', () => ({ default: () => null }))
vi.mock('@/app/(authenticated)/table-bookings/[id]/BookingDetailClient', () => ({ default: () => null }))

type Result = { data: unknown; error: { code?: string; message: string } | null }
const order: string[] = []
let bookingResult: Promise<Result>

function chain(table: string, result: () => Promise<Result>) {
  const proxy: unknown = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') {
        order.push(table)
        const promise = result()
        return promise.then.bind(promise)
      }
      return () => proxy
    },
  })
  return proxy
}

const empty = () => Promise.resolve({ data: [], error: null })

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => chain(table, table === 'table_bookings' ? () => bookingResult : empty),
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({ from: (table: string) => chain(table, empty) })),
}))

import BookingDetailPage from '@/app/(authenticated)/table-bookings/[id]/page'

const params = Promise.resolve({ id: 'booking-1' })

describe('the table booking page load', () => {
  beforeEach(() => {
    order.length = 0
    vi.clearAllMocks()
  })

  it('starts the items, audit trail and refunds reads before the booking has answered', async () => {
    let answer: (value: Result) => void = () => {}
    bookingResult = new Promise((resolve) => { answer = resolve })
    const page = BookingDetailPage({ params })
    await vi.waitFor(() => expect(order).toEqual(expect.arrayContaining(['table_bookings', 'table_booking_items', 'audit_logs', 'payment_refunds'])))
    answer({ data: { id: 'booking-1', customer: null, table_booking_tables: [] }, error: null })
    await expect(page).resolves.toBeTruthy()
  })

  it('answers a missing booking with not found', async () => {
    bookingResult = Promise.resolve({ data: null, error: { code: 'PGRST116', message: 'no rows' } })
    await expect(BookingDetailPage({ params })).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('answers a database failure with the error page, not not found', async () => {
    bookingResult = Promise.resolve({ data: null, error: { code: '57014', message: 'statement timeout' } })
    await expect(BookingDetailPage({ params })).rejects.toThrow('This booking could not be loaded')
    expect(notFoundMock).not.toHaveBeenCalled()
  })
})
