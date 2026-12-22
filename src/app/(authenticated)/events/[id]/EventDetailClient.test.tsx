import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { Event } from '@/types/database'
import type { EventBookingRow } from '@/app/actions/event-bookings-staff'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}))
vi.mock('@/contexts/PermissionContext', () => ({ usePermissions: () => ({ hasPermission: () => true }) }))
vi.mock('@/app/actions/events', () => ({
  getEventById: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/app/actions/event-bookings-staff', () => ({
  getEventBookings: vi.fn(),
  updateEventManualBookingSeats: vi.fn(),
  cancelEventManualBooking: vi.fn(),
}))
vi.mock('@/app/actions/event-booking-payments', () => ({
  decideNoEventRefund: vi.fn(),
  getEventBookingRefundInfo: vi.fn(() => new Promise(() => {})),
  markEventBookingPaidManually: vi.fn(),
  getEventBookingDoorCharge: vi.fn(),
}))
vi.mock('@/app/actions/event-marketing-links', () => ({ regenerateEventMarketingLinks: vi.fn() }))
vi.mock('@/app/actions/kitchen-load', () => ({ setEventKitchenLoad: vi.fn() }))
vi.mock('@/app/actions/event-booking-delete', () => ({ deleteExpiredEventBooking: vi.fn() }))
vi.mock('@/app/actions/event-lifecycle', () => ({
  getEventLifecycleImpact: vi.fn(),
  cancelEvent: vi.fn(),
  postponeEvent: vi.fn(),
  undoEventCancellation: vi.fn(),
  getEventGuestsNotReached: vi.fn(),
  getEventChangesAfterFirstBooking: vi.fn(),
}))
// Cards with their own reads and tests: here only the page's own layout and actions matter.
vi.mock('./EventGuestAnswersCard', () => ({ EventGuestAnswersCard: () => null }))
vi.mock('./EventOutcomesCard', () => ({ EventOutcomesCard: () => null }))
vi.mock('./AddManualBookingForm', () => ({ AddManualBookingForm: () => <div>Manual booking form</div> }))
vi.mock('@/components/features/events/EventChecklistCard', () => ({ EventChecklistCard: () => <div>Checklist card</div> }))
vi.mock('@/components/features/bookings/BookingContactEmailNotice', () => ({ BookingContactEmailNotice: () => null }))
vi.mock('@/components/kitchen/KitchenLoadEditor', () => ({ KitchenLoadEditor: () => null }))
vi.mock('../_components/EventNightNotice', () => ({ EventNightNotice: () => null }))
vi.mock('./PaidNeedsActionCard', () => ({ PaidNeedsActionCard: () => null }))
vi.mock('./EventUnbookedRepliesCard', () => ({ EventUnbookedRepliesCard: () => null }))
vi.mock('./EventGuestsNotReachedCard', () => ({ EventGuestsNotReachedCard: () => null }))
vi.mock('./EventChangesAfterBookingCard', () => ({ EventChangesAfterBookingCard: () => null }))
vi.mock('@/ds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/ds')>()
  // The page header renders its actions for wide and narrow layouts; one copy is enough here.
  return {
    ...actual,
    PageLayout: ({ headerActions, children }: { headerActions?: ReactNode; children?: ReactNode }) => (
      <div>
        <div data-testid="header">{headerActions}</div>
        {children}
      </div>
    ),
  }
})

import EventDetailClient from './EventDetailClient'
import { getTodayIsoDate } from '@/lib/dateUtils'

const EVENT = {
  id: 'event-1',
  name: 'Quiz Night',
  date: '2099-01-10',
  time: '19:30',
  event_status: 'scheduled',
  payment_mode: 'cash_only',
  booking_mode: 'general',
  capacity: 60,
  booking_questions: [],
} as unknown as Event

function booking(overrides: Partial<EventBookingRow>): EventBookingRow {
  return {
    id: 'b1',
    seats: 2,
    status: 'confirmed',
    is_reminder_only: false,
    created_at: '2026-12-01T10:00:00Z',
    customer: { id: 'c1', first_name: 'Sam', last_name: 'Guest', mobile_number: '07700900123', email: null },
    ...overrides,
  } as unknown as EventBookingRow
}

function renderPage(bookings: EventBookingRow[] = [booking({})], event: Event = EVENT) {
  return render(
    <EventDetailClient
      event={event}
      bookings={bookings}
      marketingLinks={[]}
      marketingMessages={[]}
      categories={[]}
      permissions={{ canEdit: true, canDelete: true, canManage: true }}
      ticketTypesEnabled={false}
      initialTicketTypes={[]}
      initialError={null}
    />,
  )
}

describe('EventDetailClient', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('offers Cancel Event and Postpone Event in the page header', () => {
    renderPage()
    const header = screen.getByTestId('header')
    expect(within(header).getByRole('button', { name: 'Cancel Event' })).toBeInTheDocument()
    expect(within(header).getByRole('button', { name: 'Postpone Event' })).toBeInTheDocument()
  })

  it('keeps the manual booking form behind Add Booking', () => {
    renderPage()
    expect(screen.queryByText('Manual booking form')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add Booking' }))
    expect(screen.getByText('Manual booking form')).toBeInTheDocument()
  })

  it('opens check-in in its own tab, saying so', () => {
    renderPage()
    const link = screen.getByRole('link', { name: 'Open Check-In Kiosk' })
    expect(link).toHaveAttribute('href', '/events/event-1/check-in')
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('shows one action on a row and puts the rest in its menu, Cancel Booking last', async () => {
    renderPage([booking({ status: 'pending_payment' })])
    const table = screen.getAllByRole('table').at(-1) as HTMLElement
    expect(within(table).getByRole('button', { name: 'Cash Paid' })).toBeInTheDocument()
    expect(within(table).queryByRole('button', { name: 'Cancel Booking' })).not.toBeInTheDocument()

    fireEvent.click(within(table).getByRole('button', { name: 'More booking actions' }))
    const items = await screen.findAllByRole('menuitem')
    const labels = items.map((item) => item.textContent?.trim())
    expect(labels).toContain('Card Paid')
    expect(labels).toContain('Comp')
    expect(labels.at(-1)).toBe('Cancel Booking')
  })

  it('opens the move dialog from the row menu rather than an inline picker', async () => {
    renderPage([booking({ status: 'confirmed' })])
    const table = screen.getAllByRole('table').at(-1) as HTMLElement
    expect(within(table).queryByRole('combobox', { name: 'Transfer to event' })).not.toBeInTheDocument()
    fireEvent.click(within(table).getByRole('button', { name: 'More booking actions' }))
    expect(await screen.findByRole('menuitem', { name: 'Move to Another Night…' })).toBeInTheDocument()
  })
  it('puts the attendees above the event details on the night itself', () => {
    const { container, unmount } = renderPage([booking({})], { ...EVENT, date: getTodayIsoDate() } as Event)
    const text = container.textContent ?? ''
    expect(text.indexOf('Attendees')).toBeLessThan(text.indexOf('Event Details'))
    unmount()

    const later = renderPage()
    const laterText = later.container.textContent ?? ''
    expect(laterText.indexOf('Event Details')).toBeLessThan(laterText.indexOf('Attendees'))
  })
})
