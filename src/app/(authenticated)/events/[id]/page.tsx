import { notFound, redirect } from 'next/navigation'
import { getCurrentUserModuleActions } from '@/app/actions/rbac'
import { getEventById, getEventBookings, getEvents } from '@/app/actions/events'
import { getEventTicketTypes } from '@/app/actions/eventTicketTypes'
import { eventTicketTypesEnabled, type EventTicketTypeRow } from '@/lib/events/ticket-types'
import { getActiveEventCategories } from '@/app/actions/event-categories'
import { getEventMarketingLinks } from '@/app/actions/event-marketing-links'
import type { EventMarketingLink } from '@/app/actions/event-marketing-links'
import { getEventMarketingMessages } from '@/app/actions/event-marketing-messages'
import type { EventMarketingMessage } from '@/app/actions/event-marketing-messages'
import type { EventBookingRow } from '@/app/actions/events'
import type { Event } from '@/types/database'
import EventDetailClient from './EventDetailClient'
import { loadKitchenLoadFor } from '@/services/kitchen-load'
import type { KitchenLoadSummary } from '@/components/kitchen/KitchenLoadEditor'

export const dynamic = 'force-dynamic'

// AI SEO generation (generateEventSeoContent, opened from EventDrawer) runs to a ~90s budget; raise past Vercel's 15s default so the function isn't killed mid-generation.
export const maxDuration = 100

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

  // Each of these is non-fatal: the page still renders without it. A failure is reported in
  // the page's error banner, though, so an empty section is never a failed load in disguise.

  // Fetch bookings (non-fatal)
  let bookings: EventBookingRow[] = []
  if (eventData) {
    try {
      const bookingsResult = await getEventBookings(eventId)
      if (bookingsResult.data) {
        bookings = bookingsResult.data
      } else {
        errors.push('Bookings could not be loaded, so the attendee list may be incomplete.')
      }
    } catch {
      errors.push('Bookings could not be loaded, so the attendee list may be incomplete.')
    }
  }

  // Marketing links and sent messages load together (both non-fatal). Sent messages carry
  // guests' phones and SMS bodies, so they need messages.view as well; without it the card is
  // hidden rather than reported as a failed load.
  let marketingLinks: EventMarketingLink[] = []
  let marketingMessages: EventMarketingMessage[] | null = null
  if (eventData) {
    const messagesPermission = await getCurrentUserModuleActions('messages')
    const canViewMessages =
      !('error' in messagesPermission) && messagesPermission.actions.includes('view')

    const [linksOutcome, messagesOutcome] = await Promise.allSettled([
      getEventMarketingLinks(eventId),
      canViewMessages ? getEventMarketingMessages(eventId) : Promise.resolve(null),
    ])

    if (linksOutcome.status === 'fulfilled' && linksOutcome.value.links) {
      marketingLinks = linksOutcome.value.links
    } else {
      errors.push('Marketing links could not be loaded.')
    }

    if (canViewMessages) {
      if (messagesOutcome.status === 'fulfilled' && messagesOutcome.value?.messages) {
        marketingMessages = messagesOutcome.value.messages
      } else {
        marketingMessages = []
        errors.push('Sent marketing messages could not be loaded.')
      }
    }
  }

  // Fetch event categories for the edit drawer (non-fatal)
  const categoriesResult = await getActiveEventCategories()
  const categories = categoriesResult.data ?? []

  let transferEvents: Event[] = []
  if (eventData && canManage) {
    try {
      const transferEventsResult = await getEvents({ status: 'all', page: 1, pageSize: 500 })
      transferEvents = transferEventsResult.data ?? []
    } catch {
      transferEvents = []
    }
  }

  if (!eventData && errors.length === 0) {
    errors.push('We could not load this event.')
  }

  const ticketTypesEnabled = eventTicketTypesEnabled()
  let ticketTypes: EventTicketTypeRow[] = []
  if (canView && eventData) {
    const ticketTypesResult = await getEventTicketTypes(eventId)
    if (ticketTypesResult.data) {
      ticketTypes = ticketTypesResult.data
    } else if (ticketTypesResult.error) {
      errors.push('Ticket prices could not be loaded. Refresh this page before changing tickets.')
    }
  }

  // The covers the kitchen counts for this event against online food bookings (D29, BK-072).
  let kitchen: KitchenLoadSummary | null = null
  let kitchenError = false
  if (eventData && canView) {
    try {
      const load = await loadKitchenLoadFor('event', eventData.id, eventData.date)
      kitchen = {
        load: load ? { covers: load.covers, foodTime: load.foodTime } : null,
        covers: eventData.kitchen_covers ?? null,
        foodTime: eventData.kitchen_food_time ? String(eventData.kitchen_food_time).slice(0, 5) : null,
        foodServed: eventData.food_served === true,
      }
    } catch (error) {
      console.error('Failed to load the kitchen covers for an event', error)
      kitchenError = true
    }
  }

  const initialError = errors.length > 0 ? errors.join(' ') : null

  return (
    <EventDetailClient
      event={eventData}
      bookings={bookings}
      marketingLinks={marketingLinks}
      marketingMessages={marketingMessages}
      categories={categories}
      transferEvents={transferEvents}
      permissions={{ canEdit, canDelete, canManage }}
      ticketTypesEnabled={ticketTypesEnabled}
      initialTicketTypes={ticketTypes}
      kitchen={kitchen}
      kitchenError={kitchenError}
      initialError={initialError}
    />
  )
}
