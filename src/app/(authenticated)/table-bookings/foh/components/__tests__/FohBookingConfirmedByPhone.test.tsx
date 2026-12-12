// The Confirmed by phone button on the floor iPad's booking panel.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { FohBooking } from '../../types'
import type { FohPanelNotice, FohRunAction } from '../../hooks/useFohBookingActions'

vi.mock('../../utils', async (importActual) => ({
  ...(await importActual<typeof import('../../utils')>()),
  postBookingAction: vi.fn(async () => ({ success: true })),
}))

import { FohBookingDetailModal } from '../FohBookingDetailModal'
import { postBookingAction } from '../../utils'

// Booked 7pm to 9pm on 21 November 2026.
const START = '2026-11-21T19:00:00.000Z'
const BEFORE = new Date('2026-11-21T18:30:00.000Z')
const AFTER = new Date('2026-11-21T19:20:00.000Z')

function makeBooking(overrides: Partial<FohBooking> = {}): FohBooking {
  return {
    id: 'booking-1',
    booking_reference: 'TB-0001',
    guest_name: 'Jo Bloggs',
    guest_phone: '+447700900123',
    booking_time: '19:00',
    party_size: 4,
    booking_type: 'regular',
    booking_purpose: 'food',
    status: 'confirmed',
    notes: null,
    start_datetime: START,
    end_datetime: '2026-11-21T21:00:00.000Z',
    ...overrides,
  }
}

function renderPanel(booking: FohBooking, options: { now?: Date; notice?: FohPanelNotice | null; onRunAction?: FohRunAction } = {}) {
  const onRunAction = options.onRunAction ?? vi.fn<FohRunAction>(async (action) => { await action(); return true })
  const onClose = vi.fn()
  render(
    <FohBookingDetailModal
      selectedBookingContext={{ booking, laneTableId: 'table-1', laneTableName: 'Table 1' }}
      canEdit
      bookingActionInFlight={null}
      showCancelBookingConfirmation={false}
      selectedMoveTarget=""
      selectedMoveOptions={[]}
      loadingSelectedMoveOptions={false}
      onClose={onClose}
      onRunAction={onRunAction}
      onMoveTargetChange={vi.fn()}
      onSetShowCancelBookingConfirmation={vi.fn()}
      onOpenPartySizeEdit={vi.fn()}
      onOpenWalkoutModal={vi.fn()}
      onOpenChangeTime={vi.fn()}
      notice={options.notice ?? null}
      onDismissNotice={vi.fn()}
      now={options.now ?? AFTER}
    />
  )
  return { onRunAction, onClose }
}

const button = (name: string | RegExp) => screen.queryByRole('button', { name })

beforeEach(() => vi.clearAllMocks())

describe('Confirmed by phone on the FOH booking panel', () => {
  it('is offered on a confirmed booking the guest has not answered', () => {
    renderPanel(makeBooking(), { now: BEFORE })
    expect(button('Confirmed by phone')).toBeInTheDocument()
  })

  it('is hidden once the guest has confirmed, and on a cancelled booking', () => {
    renderPanel(makeBooking({ guest_confirmed_at: '2026-11-21T10:00:00.000Z' }), { now: BEFORE })
    expect(button('Confirmed by phone')).toBeNull()
  })

  it('is hidden on a cancelled booking', () => {
    renderPanel(makeBooking({ status: 'cancelled' }), { now: BEFORE })
    expect(button('Confirmed by phone')).toBeNull()
  })

  it('posts the outcome to the awaiting-confirmation route on one tap', async () => {
    const { onClose } = renderPanel(makeBooking(), { now: BEFORE })
    await userEvent.click(screen.getByRole('button', { name: 'Confirmed by phone' }))
    await waitFor(() =>
      expect(postBookingAction).toHaveBeenCalledWith('/api/foh/awaiting-confirmation', {
        booking_id: 'booking-1',
        outcome: 'confirmed_by_phone',
      })
    )
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })
})
