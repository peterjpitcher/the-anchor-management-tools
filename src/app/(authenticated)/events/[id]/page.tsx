import { notFound, redirect } from 'next/navigation'
import { getCurrentUserModuleActions } from '@/app/actions/rbac'
import { getEventById } from '@/app/actions/events'
import { getEventBookings } from '@/app/actions/event-bookings-staff'
import { getEventTicketTypes } from '@/app/actions/eventTicketTypes'
import { eventTicketTypesEnabled, type EventTicketTypeRow } from '@/lib/events/ticket-types'
import { getActiveEventCategories } from '@/app/actions/event-categories'
import { getEventMarketingLinks } from '@/app/actions/event-marketing-links'
import type { EventMarketingLink } from '@/app/actions/event-marketing-links'
import { getEventMarketingMessages } from '@/app/actions/event-marketing-messages'
import type { EventMarketingMessage } from '@/app/actions/event-marketing-messages'
import type { EventBookingRow } from '@/app/actions/event-bookings-staff'
import { getEventChangesAfterFirstBooking, getEventGuestsNotReached } from '@/app/actions/event-lifecycle'
import { listUnbookedEventReplies } from '@/app/actions/unbooked-event-replies'
import { listEventPaymentExceptions } from '@/app/actions/event-payment-exceptions'
import { getEventChecklist } from '@/app/actions/event-checklist'
import { getEventNightNotice } from '@/app/actions/venue-night'
import { getEventDoorTakings } from '@/app/actions/event-outcomes'
import { resolveEventStartIso } from '@/lib/events/event-when'
import { resolveEventPaymentMode } from '@/lib/events/pricing'
import EventDetailClient, { type EventDetailInitialCards } from './EventDetailClient'
import { loadKitchenLoadFor } from '@/services/kitchen-load'
import type { KitchenLoadSummary } from '@/components/kitchen/KitchenLoadEditor'

export const dynamic = 'force-dynamic'

// AI SEO generation (generateEventSeoContent, opened from EventDrawer) runs to a ~90s budget; raise past Vercel's 15s default so the function isn't killed mid-generation.
export const maxDuration = 100

/** The value of a settled read, or undefined when it threw (or was not needed). */
function settledValue<T>(settled: PromiseSettledResult<T>): T | undefined {
  return settled.status === 'fulfilled' ? settled.value : undefined
}

/** The value of a settled read, or the given failure when it threw. */
function settledOr<T>(settled: PromiseSettledResult<T | undefined>, failure: NonNullable<T>): NonNullable<T> {
  return settled.status === 'fulfilled' && settled.value !== undefined ? (settled.value as NonNullable<T>) : failure
}

interface PageProps {
  params: Promise<{
    id: string
  }>
}

export default async function EventDetailPage({ params }: PageProps) {
  const resolvedParams = await Promise.resolve(params)
  const eventId = resolvedParams?.id

  if (!eventId) {
    notFound()
  }

  const errors: string[] = []

  let canView = false
  let canEdit = false
  let canDelete = false
  let canManage = false

  const permissionsResult = await getCurrentUserModuleActions('events')

  if ('error' in permissionsResult) {
    if (permissionsResult.error === 'Not authenticated') {
      redirect('/login')
    }

    console.error('Unable to verify events permissions', permissionsResult.error)
    errors.push('We could not verify your access to events; some actions may be limited.')
  } else {
    const actions = new Set(permissionsResult.actions)
    canView = actions.has('view')
    canEdit = actions.has('edit')
    canDelete = actions.has('delete')
    canManage = actions.has('manage')
  }

  if (!canView && errors.length === 0) {
    redirect('/unauthorized')
  }

  // Fetch event data
  let eventData = null
  const eventResult = await getEventById(eventId)

  if (!eventResult || eventResult.error) {
    const message = eventResult?.error ?? 'Failed to load event details.'

    if (message.toLowerCase().includes('permission')) {
      redirect('/unauthorized')
    }

    if (message.toLowerCase().includes('not found')) {
      notFound()
    }

    errors.push(message)
  } else {
    eventData = eventResult.data ?? null
  }

  if (!eventData && errors.length === 0) {
    errors.push('We could not load this event.')
  }

  // Everything below depends only on the event, so it is read at once rather than one after
  // another. Each read is non-fatal: the page still renders without it. A failure is reported in
  // the page's error banner (or by the card it belongs to), so an empty section is never a failed
  // load in disguise. The cards that used to read their own data after the page loaded get it
  // from here, and keep their own refresh.
  const ticketTypesEnabled = eventTicketTypesEnabled()
  const event = eventData
  const startIso = event ? resolveEventStartIso(event) : null
  const started = startIso ? Date.parse(startIso) <= Date.now() : false
  const needsDoorTakings = Boolean(event && started && resolveEventPaymentMode(event) === 'cash_only')

  const skip = Promise.resolve(undefined)
  // Sent marketing texts carry customer names and numbers, so they need messages.view as well.
  const messagesPermission = event ? await getCurrentUserModuleActions('messages') : null
  const canViewMessages = Boolean(
    messagesPermission && !('error' in messagesPermission) && messagesPermission.actions.includes('view'),
  )
  const [
    bookingsSettled,
    linksSettled,
    messagesSettled,
    categoriesSettled,
    ticketTypesSettled,
    kitchenSettled,
    guestsNotReachedSettled,
    changesAfterBookingSettled,
    unbookedRepliesSettled,
    paymentExceptionsSettled,
    checklistSettled,
    nightNoticeSettled,
    doorTakingsSettled,
  ] = await Promise.allSettled([
    event ? getEventBookings(eventId) : skip,
    event ? getEventMarketingLinks(eventId) : skip,
    event && canViewMessages ? getEventMarketingMessages(eventId) : skip,
    getActiveEventCategories(),
    event && canView ? getEventTicketTypes(eventId) : skip,
    event && canView ? loadKitchenLoadFor('event', event.id, event.date) : skip,
    event ? getEventGuestsNotReached(eventId) : skip,
    event ? getEventChangesAfterFirstBooking(eventId) : skip,
    event ? listUnbookedEventReplies({ eventId }) : skip,
    event ? listEventPaymentExceptions({ eventId }) : skip,
    event ? getEventChecklist(eventId) : skip,
    event ? getEventNightNotice(event.date, event.id) : skip,
    needsDoorTakings ? getEventDoorTakings(eventId) : skip,
  ])

  // Fetch bookings (non-fatal)
  let bookings: EventBookingRow[] = []
  if (event) {
    const bookingsResult = settledValue(bookingsSettled)
    if (bookingsResult?.data) {
      bookings = bookingsResult.data
    } else {
      errors.push('Bookings could not be loaded, so the attendee list may be incomplete.')
    }
  }

  // Fetch marketing links (non-fatal)
  let marketingLinks: EventMarketingLink[] = []
  if (event) {
    const linksResult = settledValue(linksSettled)
    if (linksResult?.links) {
      marketingLinks = linksResult.links
    } else {
      errors.push('Marketing links could not be loaded.')
    }
  }

  // Fetch sent marketing messages (non-fatal). Null hides the card for someone without messages.view.
  let marketingMessages: EventMarketingMessage[] | null = null
  if (event && canViewMessages) {
    marketingMessages = []
    const messagesResult = settledValue(messagesSettled)
    if (messagesResult?.messages) {
      marketingMessages = messagesResult.messages
    } else {
      errors.push('Sent marketing messages could not be loaded.')
    }
  }

  // Event categories for the edit drawer (non-fatal)
  const categories = settledValue(categoriesSettled)?.data ?? []

  let ticketTypes: EventTicketTypeRow[] = []
  if (canView && event) {
    const ticketTypesResult = settledValue(ticketTypesSettled)
    if (ticketTypesResult?.data) {
      ticketTypes = ticketTypesResult.data
    } else if (ticketTypesResult?.error || ticketTypesSettled.status === 'rejected') {
      errors.push('Ticket prices could not be loaded. Refresh this page before changing tickets.')
    }
  }

  // The covers the kitchen counts for this event against online food bookings (D29, BK-072).
  let kitchen: KitchenLoadSummary | null = null
  let kitchenError = false
  if (event && canView) {
    if (kitchenSettled.status === 'fulfilled') {
      const load = kitchenSettled.value
      kitchen = {
        load: load ? { covers: load.covers, foodTime: load.foodTime } : null,
        covers: event.kitchen_covers ?? null,
        foodTime: event.kitchen_food_time ? String(event.kitchen_food_time).slice(0, 5) : null,
        foodServed: event.food_served === true,
      }
    } else {
      console.error('Failed to load the kitchen covers for an event', kitchenSettled.reason)
      kitchenError = true
    }
  }

  // The cards' own reads. A read that threw is handed over as the card's own failure, so the card
  // shows it as it would have after reading for itself.
  const initialCards: EventDetailInitialCards | undefined = event
    ? {
        guestsNotReached: settledOr(guestsNotReachedSettled, { error: 'Could not load.' }),
        changesAfterBooking: settledOr(changesAfterBookingSettled, { error: 'Could not load.' }),
        // The replies card is a prompt only; a failed read leaves it hidden, as before.
        unbookedReplies: settledOr(unbookedRepliesSettled, { data: [] }),
        paymentExceptions: settledOr(paymentExceptionsSettled, {
          error: 'Could not load the payments that need action. Refresh the page to try again.',
        }),
        checklist: settledOr(checklistSettled, { success: false, error: 'Unable to load checklist' }),
        nightNotice: settledOr(nightNoticeSettled, { success: false, error: 'Could not load.' }),
        doorTakings: needsDoorTakings
          ? settledOr(doorTakingsSettled, { error: 'Door money could not be loaded.' })
          : undefined,
      }
    : undefined

  const initialError = errors.length > 0 ? errors.join(' ') : null

  return (
    <EventDetailClient
      event={eventData}
      bookings={bookings}
      marketingLinks={marketingLinks}
      marketingMessages={marketingMessages}
      categories={categories}
      permissions={{ canEdit, canDelete, canManage }}
      ticketTypesEnabled={ticketTypesEnabled}
      initialTicketTypes={ticketTypes}
      kitchen={kitchen}
      kitchenError={kitchenError}
      initialError={initialError}
      initialCards={initialCards}
    />
  )
}
