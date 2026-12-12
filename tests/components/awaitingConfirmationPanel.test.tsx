import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AwaitingConfirmationPanel } from '@/components/features/table-bookings/AwaitingConfirmationPanel'

const item = (id: string, name: string) => ({
  bookingId: id, bookingReference: `TB-${id}`, bookingDate: '2026-12-13', bookingTime: '19:00:00',
  partySize: 2, customerId: null, guestName: name, phone: '07700 900123', reminderSentAt: null, calledAt: null,
})

const fetchMock = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (!init?.method) return new Response(JSON.stringify({ data: [item('a', 'Ada'), item('b', 'Bea')] }), { status: 200 })
    return new Response(JSON.stringify({ success: true }), { status: 200 })
  })
})

describe('AwaitingConfirmationPanel: Confirmed by phone', () => {
  it('sends the outcome and takes a guest confirmed by phone off the call list', async () => {
    render(<AwaitingConfirmationPanel canEdit />)
    await screen.findByText('Ada')
    await userEvent.click(screen.getAllByRole('button', { name: 'Confirmed by phone' })[0])

    await waitFor(() => expect(screen.queryByText('Ada')).toBeNull())
    expect(screen.getByText('Bea')).toBeInTheDocument()
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
    expect(JSON.parse(post![1].body)).toEqual({ booking_id: 'a', outcome: 'confirmed_by_phone' })
  })

  it('keeps the guest on the list and shows the refusal message when it is refused', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method) return new Response(JSON.stringify({ data: [item('a', 'Ada')] }), { status: 200 })
      return new Response(JSON.stringify({ error: 'This booking is already confirmed by the guest.' }), { status: 409 })
    })
    render(<AwaitingConfirmationPanel canEdit />)
    await screen.findByText('Ada')
    await userEvent.click(screen.getByRole('button', { name: 'Confirmed by phone' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('already confirmed')
    expect(screen.getByText('Ada')).toBeInTheDocument()
  })

  it('offers no button without edit permission', async () => {
    render(<AwaitingConfirmationPanel canEdit={false} />)
    await screen.findByText('Ada')
    expect(screen.queryByRole('button', { name: 'Confirmed by phone' })).toBeNull()
  })
})
