import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ updateUpcoming: vi.fn() }))
vi.mock('@/app/actions/customers', () => ({ updateUpcomingPrivateBookingContacts: mocks.updateUpcoming }))

import { UpdateBookingContactsModal } from '@/components/features/customers/UpdateBookingContactsModal'

const OFFERS = [{ bookingId: 'b1', fields: ['contact_phone'] }] as never

describe('UpdateBookingContactsModal', () => {
  beforeEach(() => vi.clearAllMocks())

  it('is a Title Case confirm with a Leave Them option', () => {
    const onClose = vi.fn()
    render(<UpdateBookingContactsModal customerId="c1" offers={OFFERS} onClose={onClose} />)
    expect(screen.getByText('Update Upcoming Private Bookings')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Leave Them' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps the dialog open and shows the failure when the update fails', async () => {
    mocks.updateUpcoming.mockResolvedValue({ error: 'Could not update the bookings' })
    const onClose = vi.fn()
    render(<UpdateBookingContactsModal customerId="c1" offers={OFFERS} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Update Bookings' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not update the bookings')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes after a successful update', async () => {
    mocks.updateUpcoming.mockResolvedValue({ success: true, updated: 1 })
    const onClose = vi.fn()
    render(<UpdateBookingContactsModal customerId="c1" offers={OFFERS} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Update Bookings' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(mocks.updateUpcoming).toHaveBeenCalledWith('c1', OFFERS)
  })

  it('renders nothing with no offers', () => {
    render(<UpdateBookingContactsModal customerId="c1" offers={[]} onClose={vi.fn()} />)
    expect(screen.queryByText('Update Upcoming Private Bookings')).not.toBeInTheDocument()
  })
})
