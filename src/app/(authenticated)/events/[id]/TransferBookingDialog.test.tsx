import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const actions = vi.hoisted(() => ({
  getEventTransferTargets: vi.fn(),
  getEventTransferPreview: vi.fn(),
  transferEventBooking: vi.fn(),
}))

vi.mock('@/app/actions/event-transfer-targets', () => ({ getEventTransferTargets: actions.getEventTransferTargets }))
vi.mock('@/app/actions/event-booking-transfer', () => ({
  getEventTransferPreview: actions.getEventTransferPreview,
  transferEventBooking: actions.transferEventBooking,
}))

import { TransferBookingDialog, filterTransferTargets } from './TransferBookingDialog'

const target = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: `Night ${id}`,
  date: '2027-01-10',
  time: '19:30:00',
  event_status: 'scheduled',
  ...overrides,
})

describe('filterTransferTargets', () => {
  it('offers only today-or-later nights that are not cancelled, draft or the current event', () => {
    const result = filterTransferTargets(
      [
        target('current'),
        target('past', { date: '2026-12-01' }),
        target('cancelled', { event_status: 'cancelled' }),
        target('draft', { event_status: 'draft' }),
        target('today', { date: '2026-12-19' }),
        target('later'),
      ],
      'current',
      '2026-12-19',
    )
    expect(result.map((row) => row.id)).toEqual(['today', 'later'])
  })
})

describe('TransferBookingDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('loads the nights when it opens, then the chosen night’s questions, then moves the booking', async () => {
    actions.getEventTransferTargets.mockResolvedValue({ data: [target('next')] })
    actions.getEventTransferPreview.mockResolvedValue({ success: true, data: { questions: [], guests: [], prefill: {} } })
    actions.transferEventBooking.mockResolvedValue({ success: true, data: { state: 'transferred', overpayment: 0, answers_to_follow: 0 } })
    const onDone = vi.fn()

    render(<TransferBookingDialog request={{ bookingId: 'booking-1', eventId: 'current' }} onClose={vi.fn()} onDone={onDone} />)

    expect(actions.getEventTransferTargets).toHaveBeenCalledWith('current')
    const picker = await screen.findByLabelText('Move to')
    await waitFor(() => expect(picker).not.toBeDisabled())
    expect(actions.getEventTransferPreview).not.toHaveBeenCalled()

    fireEvent.change(picker, { target: { value: 'next' } })
    await waitFor(() => expect(actions.getEventTransferPreview).toHaveBeenCalledWith('booking-1', 'next'))

    fireEvent.click(await screen.findByRole('button', { name: 'Move booking' }))
    await waitFor(() =>
      expect(actions.transferEventBooking).toHaveBeenCalledWith({ bookingId: 'booking-1', targetEventId: 'next', answers: {} }),
    )
    await waitFor(() => expect(onDone).toHaveBeenCalled())
  })

  it('asks for a night before moving anything', async () => {
    actions.getEventTransferTargets.mockResolvedValue({ data: [target('next')] })
    render(<TransferBookingDialog request={{ bookingId: 'booking-1', eventId: 'current' }} onClose={vi.fn()} onDone={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Move booking' }))

    expect(await screen.findByText('Choose the night to move the booking to.')).toBeInTheDocument()
    expect(actions.transferEventBooking).not.toHaveBeenCalled()
  })
})
