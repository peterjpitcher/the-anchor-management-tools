import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'

/**
 * The edit page is titled with its action ("Edit Booking") and goes back to the booking page,
 * naming it as that page is titled: the customer's name, with "Back to Private Booking" only
 * when the booking could not be loaded (docs/standards/UI_UX.md, back labels). The server page
 * loads the booking, so the form arrives filled in.
 */

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
}))

vi.mock('@/app/actions/privateBookingActions', () => ({
  updatePrivateBooking: vi.fn(),
}))

vi.mock('@/components/features/customers/CustomerSearchInput', () => ({ default: () => null }))
vi.mock('@/components/private-bookings/EventDetailsRiskSection', () => ({ EventDetailsRiskSection: () => null }))

import { EditPrivateBookingForm } from '@/app/(authenticated)/private-bookings/[id]/edit/EditPrivateBookingForm'

const booking = {
  id: 'booking-1',
  customer_id: null,
  customer_name: 'Jane Doe',
  customer_full_name: 'Jane Doe',
  customer_first_name: 'Jane',
  customer_last_name: 'Doe',
  contact_phone: '+441234567890',
  contact_email: null,
  event_date: '2026-11-14',
  start_time: '18:00:00',
  end_time: '23:00:00',
  event_type: 'Birthday party',
  guest_count: 30,
  status: 'draft',
  deposit_amount: 250,
  total_amount: 0,
  internal_notes: null,
  items: [],
} as unknown as PrivateBookingWithDetails

describe('edit private booking page header', () => {
  it('names the booking page it goes back to, with the form filled in from the first render', () => {
    render(<EditPrivateBookingForm bookingId="booking-1" initialBooking={booking} />)

    // The title and the back button render in the desktop header and again in the phone header.
    expect(screen.getAllByRole('button', { name: 'Back to Jane Doe' }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('heading', { level: 1, name: 'Edit Booking' }).length).toBeGreaterThan(0)
    expect((screen.getByLabelText(/First Name/) as HTMLInputElement).value).toBe('Jane')
  })

  it('keeps the header and shows the error when the booking could not be loaded', () => {
    render(<EditPrivateBookingForm bookingId="booking-1" initialBooking={null} loadError="Booking not found" />)

    expect(screen.getAllByRole('button', { name: 'Back to Private Booking' }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('heading', { level: 1, name: 'Edit Booking' }).length).toBeGreaterThan(0)
    expect(screen.getAllByText('Booking not found').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull()
  })
})
