import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

/**
 * "Sorry, I need to cancel" was shown for every confirmed booking, even when the cancel path
 * would refuse it (an event-linked table, or a booking with no start time). The guest tapped it
 * and was told something went wrong. The page now asks the same preview the cancel path uses
 * (12 December 2026 review) and offers the phone number instead when cancelling is not possible.
 * "Yes" is always there.
 */

const mocks = vi.hoisted(() => ({ preview: vi.fn() }))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/table-bookings/manage-booking', () => ({ getTableManagePreviewByRawToken: mocks.preview }))
vi.mock('@/lib/table-bookings/confirm-token', () => ({
  isAnswerable: (status: string) => status === 'confirmed',
  hasBookingStarted: () => false,
  lookupConfirmToken: vi.fn(async () => ({
    ok: true,
    booking: {
      id: 'tb-1',
      bookingReference: 'TB-0001',
      bookingDate: '2026-09-12',
      bookingTime: '19:30:00',
      startDateTime: '2026-09-12T18:30:00.000Z',
      partySize: 4,
      status: 'confirmed',
      guestConfirmedAt: null,
      customerFirstName: 'Jane',
    },
  })),
}))

import ConfirmBookingPage from '@/app/g/[token]/confirm-booking/page'

async function renderPage() {
  const page = await ConfirmBookingPage({
    params: Promise.resolve({ token: 'conf-token' }),
    searchParams: Promise.resolve({}),
  })
  return render(page)
}

describe('the confirm page cancel offer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('offers cancel when the cancel path would accept it, and asks with the confirm token type', async () => {
    mocks.preview.mockResolvedValue({ state: 'ready', can_cancel: true, event_linked: false })

    await renderPage()

    expect(screen.getByRole('button', { name: /Sorry, I need to cancel/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Yes, we.ll be there/ })).toBeInTheDocument()
    expect(mocks.preview).toHaveBeenCalledWith(expect.anything(), 'conf-token', ['booking_confirm'])
  })

  it('replaces cancel with the phone number for an event-linked booking, and keeps Yes', async () => {
    mocks.preview.mockResolvedValue({ state: 'ready', can_cancel: false, event_linked: true })

    await renderPage()

    expect(screen.queryByRole('button', { name: /Sorry, I need to cancel/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Yes, we.ll be there/ })).toBeInTheDocument()
    expect(screen.getByText(/To cancel or change this booking, call us on/)).toBeInTheDocument()
  })

  it('replaces cancel with the phone number when the booking has no start time', async () => {
    mocks.preview.mockResolvedValue({ state: 'blocked', reason: 'booking_time_missing' })

    await renderPage()

    expect(screen.queryByRole('button', { name: /Sorry, I need to cancel/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Yes, we.ll be there/ })).toBeInTheDocument()
    expect(screen.getByText(/To cancel or change this booking, call us on/)).toBeInTheDocument()
  })

  it('does not offer a cancel it cannot vouch for when the preview itself fails', async () => {
    mocks.preview.mockRejectedValue(new Error('database down'))

    await renderPage()

    expect(screen.queryByRole('button', { name: /Sorry, I need to cancel/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Yes, we.ll be there/ })).toBeInTheDocument()
    expect(screen.getByText(/To cancel or change this booking, call us on/)).toBeInTheDocument()
  })
})
