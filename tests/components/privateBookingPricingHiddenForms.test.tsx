import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'

/**
 * Staff without private_bookings.view_pricing do not see private hire money (owner decision,
 * 19 December 2026): the edit form leaves out the deposit and bar tab amounts (so it does not
 * post them back), and the Change Status dialog shows the cancellation outcome without amounts.
 */

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }))
const actions = vi.hoisted(() => ({
  updatePrivateBooking: vi.fn(),
  updateBookingStatus: vi.fn(),
  cancelPrivateBooking: vi.fn(),
  getCancellationPreview: vi.fn(),
  getCompletionPreview: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
}))

vi.mock('@/app/actions/privateBookingActions', () => actions)
vi.mock('@/components/features/customers/CustomerSearchInput', () => ({ default: () => null }))

import { EditPrivateBookingForm } from '@/app/(authenticated)/private-bookings/[id]/edit/EditPrivateBookingForm'
import { EventDetailsRiskSection } from '@/components/private-bookings/EventDetailsRiskSection'
import { StatusModal } from '@/app/(authenticated)/private-bookings/[id]/_sections/StatusModal'

const booking = {
  id: 'booking-1',
  customer_id: null,
  customer_name: 'Jane Doe',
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
  bar_tab_required: true,
  bar_tab_limit: 500,
  bar_tab_prepaid_amount: 200,
  bar_tab_preauth_reference: 'PA-1',
  items: [],
} as unknown as PrivateBookingWithDetails

beforeEach(() => {
  vi.clearAllMocks()
})

describe('edit form without view_pricing', () => {
  it('shows the deposit and bar tab amounts with pricing access', () => {
    const { container } = render(<EditPrivateBookingForm bookingId="booking-1" initialBooking={booking} />)

    expect(container.querySelector('input[name="deposit_amount"]')).not.toBeNull()
    expect(container.querySelector('input[name="bar_tab_limit"]')).not.toBeNull()
    expect(container.querySelector('input[name="bar_tab_prepaid_amount"]')).not.toBeNull()
  })

  it('leaves the money fields out, so the form cannot post them, and keeps the rest', () => {
    const { container } = render(
      <EditPrivateBookingForm bookingId="booking-1" initialBooking={booking} canViewPricing={false} />,
    )

    expect(container.querySelector('input[name="deposit_amount"]')).toBeNull()
    expect(container.querySelector('input[name="bar_tab_limit"]')).toBeNull()
    expect(container.querySelector('input[name="bar_tab_prepaid_amount"]')).toBeNull()
    expect(container.querySelector('input[name="balance_due_date"]')).not.toBeNull()
    expect(container.querySelector('input[name="bar_tab_preauth_reference"]')).not.toBeNull()
    expect(screen.getByText(/set by someone with pricing access/)).toBeTruthy()
  })
})

describe('event details section', () => {
  it('shows the bar tab amounts by default', () => {
    const { container } = render(
      <EventDetailsRiskSection defaults={{ barTabRequired: true, barTabLimit: 500 }} />,
    )
    expect((container.querySelector('input[name="bar_tab_limit"]') as HTMLInputElement).value).toBe('500')
  })
})

describe('Change Status cancellation without view_pricing', () => {
  const renderModal = () =>
    render(
      <StatusModal open onClose={() => {}} bookingId="booking-1" currentStatus="confirmed" onSuccess={() => {}} />,
    )

  it('shows the outcome without amounts or a message that names one', async () => {
    actions.getCancellationPreview.mockResolvedValue({
      outcome: 'refundable',
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 0,
      preview_body: null,
      pricing_hidden: true,
    })
    renderModal()

    fireEvent.click(screen.getByLabelText('Cancelled'))

    await waitFor(() => expect(screen.getByText(/shown only to staff with pricing access/)).toBeTruthy())
    expect(screen.queryByText(/Refund:/)).toBeNull()
    expect(screen.queryByText(/Customer will receive/)).toBeNull()
    expect(screen.queryByLabelText(/Costs already committed/)).toBeNull()
  })

  it('sends a cancellation that needs a deposit decision to a manager, with Cancel Booking off', async () => {
    actions.getCancellationPreview.mockResolvedValue({
      outcome: 'gm_review_required',
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 0,
      preview_body: null,
      pricing_hidden: true,
    })
    renderModal()

    fireEvent.click(screen.getByLabelText('Cancelled'))

    await waitFor(() => expect(screen.getByText(/ask one to cancel this booking/)).toBeTruthy())
    expect(screen.queryByLabelText(/Deposit to retain/)).toBeNull()
    expect(screen.queryByText(/up to £/)).toBeNull()
    expect((screen.getByRole('button', { name: 'Cancel Booking' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
