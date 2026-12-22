import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getEvents } from '@/app/actions/events'
import { getActiveEventCategories } from '@/app/actions/event-categories'
import { getVenueCalendarMonth } from '@/app/actions/venue-calendar'
import { currentCalendarMonth, isCalendarMonth } from '@/lib/calendar/month-window'
import { CAL_MONTH_PARAM } from '@/components/schedule-calendar/url-state'
import { getTodayIsoDate } from '@/lib/dateUtils'
import EventsClient from './_components/EventsClient'
import { eventsListKey, parseEventsFilters, parseEventsPage, parseEventsView, readerFromRecord } from './_components/events-url-state'
import EventTodosPanel, { EventTodosPanelFallback } from './_components/EventTodosPanel'

export const metadata = {
  title: 'Events',
}

// AI SEO generation (generateEventSeoContent, opened from EventDrawer) runs to a ~90s budget; raise past Vercel's 15s default so the function isn't killed mid-generation.
export const maxDuration = 100

export default async function EventsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const [canViewEvents, canManageEvents, canManageCalendarNotes] = await Promise.all([
    checkUserPermission('events', 'view'),
    checkUserPermission('events', 'manage'),
    checkUserPermission('settings', 'manage'),
  ])

  if (!canViewEvents) {
    redirect('/unauthorized')
  }

  // The calendar's month comes from the URL (calMonth). This one is loaded here for the first
  // paint; the calendar loads every other month itself as it is paged to.
  const params = await searchParams
  const requestedMonth = typeof params[CAL_MONTH_PARAM] === 'string' ? params[CAL_MONTH_PARAM] : null
  const calendarMonth = requestedMonth && isCalendarMonth(requestedMonth) ? requestedMonth : currentCalendarMonth()

  // The list is read here only when the page opens on it (the view is in the URL). The calendar,
  // the default, loads its own month, so reading 25 events with their bookings for it was wasted.
  const urlParams = readerFromRecord(params)
  const view = parseEventsView(urlParams)
  const todayIso = getTodayIsoDate()
  const listFilters = parseEventsFilters(urlParams, todayIso)
  const listPage = parseEventsPage(urlParams)

  const [eventsResult, categoriesResult, calendarMonthResult] = await Promise.all([
    view === 'list'
      ? getEvents({
          status: listFilters.status === 'all' ? 'all' : (listFilters.status as 'scheduled' | 'cancelled' | 'postponed' | 'rescheduled' | 'sold_out'),
          searchTerm: listFilters.searchTerm || undefined,
          dateFrom: listFilters.dateFrom || undefined,
          dateTo: listFilters.dateTo || undefined,
          categoryId: listFilters.category === 'all' ? undefined : listFilters.category,
          page: listPage,
          pageSize: 25,
        })
      : Promise.resolve(null),
    getActiveEventCategories(),
    // Only the calendar shows its month on first paint; it loads any month itself when opened later.
    view === 'calendar'
      ? getVenueCalendarMonth({ month: calendarMonth }).catch(() => ({ data: undefined }))
      : Promise.resolve({ data: undefined }),
  ])

  // Same rule as the dashboard: write on events:manage, settings:manage kept as
  // a fallback.
  const canManageCalendarNotesResolved = canManageEvents || canManageCalendarNotes

  return (
    <EventsClient
      initialEvents={eventsResult?.data ?? []}
      initialEventsError={eventsResult && !eventsResult.data ? eventsResult.error ?? null : null}
      initialPagination={eventsResult?.pagination}
      initialListKey={eventsResult?.data ? eventsListKey(listFilters, listPage) : null}
      categories={categoriesResult.data ?? []}
      initialCalendarMonth={calendarMonthResult.data ?? null}
      canManageCalendarNotes={canManageCalendarNotesResolved}
      canManageEvents={canManageEvents}
      todosPanel={
        <Suspense fallback={<EventTodosPanelFallback />}>
          <EventTodosPanel canManage={canManageEvents} />
        </Suspense>
      }
    />
  )
}
