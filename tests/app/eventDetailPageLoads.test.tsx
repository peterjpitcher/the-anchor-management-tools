// The event page reads everything that depends only on the event at once (Promise.allSettled),
// hands the cards their data so they do not read it again after the page loads, and no longer
// reads 500 events for the transfer list (the move dialog reads its own nights when it opens).
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  clientProps: null as Record<string, unknown> | null,
  getEvents: vi.fn(),
  getEventBookings: vi.fn(),
  getEventById: vi.fn(),
  getEventChecklist: vi.fn(),
  getEventGuestsNotReached: vi.fn(),
  getEventChangesAfterFirstBooking: vi.fn(),
  listUnbookedEventReplies: vi.fn(),
  listEventPaymentExceptions: vi.fn(),
  getEventNightNotice: vi.fn(),
  getEventDoorTakings: vi.fn(),
  getEventTicketTypes: vi.fn(),
  getEventMarketingLinks: vi.fn(),
  getEventMarketingMessages: vi.fn(),
  loadKitchenLoadFor: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => { throw new Error('NEXT_NOT_FOUND') }),
  redirect: vi.fn((path: string) => { throw new Error(`NEXT_REDIRECT ${path}`) }),
}))
vi.mock('@/app/actions/rbac', () => ({
  getCurrentUserModuleActions: vi.fn(async () => ({ actions: ['view', 'edit', 'manage'] })),
}))
vi.mock('@/app/actions/events', () => ({
  getEventById: m.getEventById,
  getEvents: m.getEvents,
}))
vi.mock('@/app/actions/event-bookings-staff', () => ({
  getEventBookings: m.getEventBookings,
}))
vi.mock('@/app/actions/eventTicketTypes', () => ({ getEventTicketTypes: m.getEventTicketTypes }))
vi.mock('@/lib/events/ticket-types', () => ({ eventTicketTypesEnabled: () => true }))
vi.mock('@/app/actions/event-categories', () => ({ getActiveEventCategories: vi.fn(async () => ({ data: [] })) }))
vi.mock('@/app/actions/event-marketing-links', () => ({ getEventMarketingLinks: m.getEventMarketingLinks }))
vi.mock('@/app/actions/event-marketing-messages', () => ({ getEventMarketingMessages: m.getEventMarketingMessages }))
vi.mock('@/app/actions/event-lifecycle', () => ({
  getEventGuestsNotReached: m.getEventGuestsNotReached,
  getEventChangesAfterFirstBooking: m.getEventChangesAfterFirstBooking,
}))
vi.mock('@/app/actions/unbooked-event-replies', () => ({ listUnbookedEventReplies: m.listUnbookedEventReplies }))
vi.mock('@/app/actions/event-payment-exceptions', () => ({ listEventPaymentExceptions: m.listEventPaymentExceptions }))
vi.mock('@/app/actions/event-checklist', () => ({ getEventChecklist: m.getEventChecklist }))
vi.mock('@/app/actions/venue-night', () => ({ getEventNightNotice: m.getEventNightNotice }))
vi.mock('@/app/actions/event-outcomes', () => ({ getEventDoorTakings: m.getEventDoorTakings }))
vi.mock('@/services/kitchen-load', () => ({ loadKitchenLoadFor: m.loadKitchenLoadFor }))
vi.mock('@/app/(authenticated)/events/[id]/EventDetailClient', () => ({
  default: (props: Record<string, unknown>) => {
    m.clientProps = props
    return null
  },
}))

import EventDetailPage from '@/app/(authenticated)/events/[id]/page'

const EVENT_ID = '0b9c3f6e-1a2b-4c3d-8e9f-0a1b2c3d4e5f'

async function renderPage() {
  const element = await EventDetailPage({ params: Promise.resolve({ id: EVENT_ID }) })
  // Call the (mocked) client component so its props are captured.
  const Client = element.type as (props: Record<string, unknown>) => null
  Client(element.props as Record<string, unknown>)
  return m.clientProps as Record<string, unknown>
}

describe('event detail page loads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.clientProps = null
    m.getEventById.mockResolvedValue({
      data: { id: EVENT_ID, name: 'Quiz', date: '2027-01-10', time: '19:30', payment_mode: 'free', kitchen_covers: null, kitchen_food_time: null, food_served: false },
    })
    m.getEventBookings.mockResolvedValue({ data: [] })
    m.getEventMarketingLinks.mockResolvedValue({ links: [] })
    m.getEventMarketingMessages.mockResolvedValue({ messages: [] })
    m.getEventTicketTypes.mockResolvedValue({ data: [] })
    m.loadKitchenLoadFor.mockResolvedValue(null)
    m.getEventGuestsNotReached.mockResolvedValue({ data: null })
    m.getEventChangesAfterFirstBooking.mockResolvedValue({ data: [] })
    m.listUnbookedEventReplies.mockResolvedValue({ data: [] })
    m.listEventPaymentExceptions.mockResolvedValue({ data: [] })
    m.getEventChecklist.mockResolvedValue({ success: true, items: [] })
    m.getEventNightNotice.mockResolvedValue({ success: true, data: { hires: [], ticketSalesStopped: false } })
  })

  it('starts every read that needs only the event before any of them finishes', async () => {
    const started: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slow = (name: string, value: unknown) => async () => {
      started.push(name)
      await gate
      return value
    }
    m.getEventBookings.mockImplementation(slow('bookings', { data: [] }))
    m.getEventChecklist.mockImplementation(slow('checklist', { success: true, items: [] }))
    m.getEventNightNotice.mockImplementation(slow('night', { success: true, data: { hires: [], ticketSalesStopped: false } }))

    const pending = renderPage()
    await vi.waitFor(() => expect(started).toEqual(expect.arrayContaining(['bookings', 'checklist', 'night'])))
    release()
    const props = await pending

    expect(props.initialError).toBeNull()
    expect(m.getEvents).not.toHaveBeenCalled()
    expect(props).not.toHaveProperty('transferEvents')
  })

  it('hands each card what the page read, and reports a failed read in the card, not as empty', async () => {
    m.getEventChecklist.mockRejectedValue(new Error('network'))
    const props = await renderPage()
    const cards = props.initialCards as Record<string, unknown>

    expect(cards.checklist).toEqual({ success: false, error: 'Unable to load checklist' })
    expect(cards.nightNotice).toEqual({ success: true, data: { hires: [], ticketSalesStopped: false } })
    // A free event that has not started shows no door money panel, so none is read.
    expect(cards.doorTakings).toBeUndefined()
    expect(m.getEventDoorTakings).not.toHaveBeenCalled()
  })

  it('keeps a failed bookings read in the page banner', async () => {
    m.getEventBookings.mockRejectedValue(new Error('network'))
    const props = await renderPage()
    expect(props.initialError).toContain('Bookings could not be loaded')
  })
})
