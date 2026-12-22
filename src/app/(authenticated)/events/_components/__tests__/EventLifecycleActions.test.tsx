import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { EventLifecycleActions } from '../EventLifecycleActions'
import { cancelEvent, getEventLifecycleImpact } from '@/app/actions/event-lifecycle'

vi.mock('@/app/actions/event-lifecycle', () => ({
  getEventLifecycleImpact: vi.fn(),
  cancelEvent: vi.fn(),
  postponeEvent: vi.fn(),
  undoEventCancellation: vi.fn(),
}))

describe('EventLifecycleActions in the event page header', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('cancels only after showing who is affected and what is refunded', async () => {
    vi.mocked(getEventLifecycleImpact).mockResolvedValue({
      success: true,
      data: {
        lines: ['3 bookings (7 seats) will be cancelled.', '1 booking was paid online, and £40.00 will be refunded in full.'],
        impact: {} as never,
        allowed: true,
        blockedReason: null,
        pendingCancellation: null,
        cancellationNotQueued: false,
      },
    })
    vi.mocked(cancelEvent).mockResolvedValue({ success: true, data: { scheduledFor: '2026-09-20T10:10:00Z', impact: {} as never } })
    const onChanged = vi.fn()
    render(<EventLifecycleActions layout="header" eventId="event-1" status="scheduled" onChanged={onChanged} />)

    expect(screen.getByRole('button', { name: 'Postpone Event' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel Event' }))
    expect(await screen.findByText('1 booking was paid online, and £40.00 will be refunded in full.')).toBeInTheDocument()
    expect(cancelEvent).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel Event and Refund' }))
    await waitFor(() => expect(cancelEvent).toHaveBeenCalledWith('event-1', { confirmed: true }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
  })

  it('offers only the undo check on a cancelled event, with no explanation panel', () => {
    render(<EventLifecycleActions layout="header" eventId="event-1" status="cancelled" onChanged={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Check Whether It Can Be Undone' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel Event' })).not.toBeInTheDocument()
    expect(screen.queryByText(/This event is cancelled/)).not.toBeInTheDocument()
  })
})
