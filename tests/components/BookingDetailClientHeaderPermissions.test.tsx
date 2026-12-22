import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import BookingDetailClient, { type Booking } from '@/app/(authenticated)/table-bookings/[id]/BookingDetailClient'

const requestTableBookingActionMock = vi.hoisted(() => vi.fn())
const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}))

vi.mock('@/lib/table-bookings/client-actions', () => ({
  requestTableBookingAction: requestTableBookingActionMock,
}))

vi.mock('@/ds/primitives/Toast', () => ({
  toast: toast,
}))

vi.mock('@/components/features/customers/CustomerSearchInput', () => ({
  __esModule: true,
  default: () => <input aria-label="Customer" />,
}))

vi.mock('@/components/features/invoices/RefundDialog', () => ({
  RefundDialog: () => null,
}))

vi.mock('@/components/features/invoices/RefundHistoryTable', () => ({
  RefundHistoryTable: () => null,
}))

const BOOKING_ID = '00000000-0000-4000-8000-000000000001'
const LARGE_TABLE_ID = '11111111-1111-4111-8111-111111111111'

function makeBooking(): Booking {
  return {
    id: BOOKING_ID,
    booking_reference: 'TB-6C6B6AD',
    booking_date: '2026-07-01',
    booking_time: '19:30:00',
    party_size: 6,
    committed_party_size: 6,
    high_chair_count: null,
    is_outside_seating: null,
    booking_type: 'regular',
    booking_purpose: 'food',
    status: 'confirmed',
    source: null,
    special_requirements: null,
    dietary_requirements: null,
    allergies: null,
    celebration_type: null,
    internal_notes: null,
    cancellation_reason: null,
    created_at: null,
    updated_at: null,
    seated_at: null,
    left_at: null,
    no_show_at: null,
    no_show_marked_at: null,
    confirmed_at: null,
    cancelled_at: null,
    completed_at: null,
    start_datetime: '2026-07-01T18:30:00.000Z',
    end_datetime: '2026-07-01T20:00:00.000Z',
    duration_minutes: 90,
    deposit_waived: false,
    hold_expires_at: null,
    reminder_sent: false,
    review_sms_sent_at: null,
    review_clicked_at: null,
    sunday_preorder_completed_at: null,
    sunday_preorder_cutoff_at: null,
    payment_status: null,
    payment_method: null,
    paypal_deposit_capture_id: null,
    deposit_amount: null,
    deposit_amount_locked: null,
    card_capture_completed_at: null,
    customer: {
      id: 'customer-1',
      first_name: 'Benjamin',
      last_name: 'Ledoux',
      mobile_number: '+447700900000',
    },
    table_booking_tables: [
      {
        id: 'assignment-1',
        start_datetime: null,
        end_datetime: null,
        table: {
          id: 'small-table',
          name: 'Big Bay',
          table_number: null,
          capacity: 6,
        },
      },
    ],
    table_booking_items: [],
    audit_trail: [],
  }
}



/**
 * Review 19 December 2026: the booking page's header matches the routes behind it. The sheet is for
 * anyone who can see the booking, No-Show and Cancel need edit (as on FOH and BOH), Delete needs
 * manage. The move-table list reloads when the booking changes, and "Reminder sent" never borrows
 * the time of the last change.
 */

function renderPage(booking: Booking, permissions: { canEdit: boolean; canManage: boolean }) {
  return render(
    <BookingDetailClient
      booking={booking}
      canEdit={permissions.canEdit}
      canManage={permissions.canManage}
      canRefund={false}
      depositRefunds={[]}
    />
  )
}

const fetchMock = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { tables: [] } }) })
  vi.stubGlobal('fetch', fetchMock)
})

describe('the booking page header', () => {
  it('gives staff with edit No-Show and Cancel, but not Delete', () => {
    renderPage(makeBooking(), { canEdit: true, canManage: false })
    expect(screen.getAllByRole('button', { name: 'Mark No-Show' }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: 'Cancel Booking' }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('gives a manager Delete too', () => {
    renderPage(makeBooking(), { canEdit: true, canManage: true })
    expect(screen.getAllByRole('button', { name: 'Delete' }).length).toBeGreaterThan(0)
  })

  it('shows the booking sheet links to view-only staff, and no actions', () => {
    renderPage(makeBooking(), { canEdit: false, canManage: false })
    const sheets = screen.getAllByRole('link', { name: 'Booking sheet' })
    expect(sheets[0]).toHaveAttribute('href', `/table-bookings/${BOOKING_ID}/sheet`)
    expect(screen.getAllByRole('link', { name: 'Print sheet' })[0]).toHaveAttribute('href', `/table-bookings/${BOOKING_ID}/sheet?print=1`)
    expect(screen.queryByRole('button', { name: 'Mark No-Show' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel Booking' })).toBeNull()
  })
})

describe('the move-table list', () => {
  const moveTableCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/move-table')).length

  it('loads again when the booking is moved or changed', async () => {
    const booking = makeBooking()
    const { rerender } = renderPage(booking, { canEdit: true, canManage: false })
    await waitFor(() => expect(moveTableCalls()).toBe(1))

    // The same booking re-rendered with nothing changed: no reload.
    rerender(<BookingDetailClient booking={{ ...booking }} canEdit canManage={false} canRefund={false} depositRefunds={[]} />)
    expect(moveTableCalls()).toBe(1)

    // Moved to another table.
    const moved: Booking = {
      ...booking,
      updated_at: '2026-07-01T17:00:00.000Z',
      table_booking_tables: [{ ...booking.table_booking_tables[0], table: { id: 'other-table', name: 'Snug', table_number: null, capacity: 4 } }],
    }
    rerender(<BookingDetailClient booking={moved} canEdit canManage={false} canRefund={false} depositRefunds={[]} />)
    await waitFor(() => expect(moveTableCalls()).toBe(2))
  })
})

describe('Reminder sent', () => {
  it('says a reminder went without inventing a time for it', () => {
    renderPage({ ...makeBooking(), reminder_sent: true, updated_at: '2026-07-01T15:42:00.000Z' }, { canEdit: false, canManage: false })
    expect(screen.getByText('Reminder sent')).toBeInTheDocument()
    expect(screen.getByText('Yes (time not recorded)')).toBeInTheDocument()
  })
})
