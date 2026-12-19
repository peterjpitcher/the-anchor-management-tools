'use client'

import { useState, useCallback, useTransition, useEffect, useMemo, useRef, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { Alert, PageLayout, PageLoading, Segmented, Button, Dropdown, DropdownItem } from '@/ds'
import { Icon } from '@/ds/icons'
import { cn } from '@/lib/utils'
import { EventListView } from './EventListView'
import { EventBoardView } from './EventBoardView'
import type { EventDrawerPrefill } from './EventDrawer'
import type { MakeFullEventRequest } from './RepeatingEventsPanel'
import { markEventSeriesDateReplaced } from '@/app/actions/event-series'
import { EventFilterPanel, type EventFilters } from './EventFilterPanel'
import {
  eventsListKey,
  parseEventsFilters,
  parseEventsPage,
  parseEventsView,
  withEventsParams,
  type EventsViewMode,
} from './events-url-state'
import { LiveVenueCalendar, type VenueCalendarMonthData } from '@/components/schedule-calendar'
import type { Event } from '@/types/database'
import type { EventCategory } from '@/types/event-categories'
import { getEvents, deleteEvent } from '@/app/actions/events'
import { toast } from '@/ds'

type ViewMode = EventsViewMode

// The edit drawer and the repeating events tab are only needed once opened, so their code loads then.
const EventDrawer = dynamic(() => import('./EventDrawer').then((mod) => mod.EventDrawer), { ssr: false })
const RepeatingEventsPanel = dynamic(
  () => import('./RepeatingEventsPanel').then((mod) => mod.RepeatingEventsPanel),
  { ssr: false, loading: () => <PageLoading inline label="Loading repeating events" /> },
)

/** How many events the board shows: today's and later, soonest first. */
const BOARD_PAGE_SIZE = 200

const VIEW_OPTIONS = [
  { id: 'list', label: 'List' },
  { id: 'calendar', label: 'Calendar' },
  { id: 'board', label: 'Board' },
  { id: 'repeating', label: 'Repeating events' },
]

function getFilenameFromHeaders(headers: Headers): string | null {
  const disposition = headers.get('content-disposition') ?? ''
  const filenameMatch = disposition.match(/filename="?([^";]+)"?/i)
  return filenameMatch?.[1] ?? null
}

interface EventsClientProps {
  initialEvents: Event[]
  initialPagination?: {
    totalCount: number
    currentPage: number
    pageSize: number
    totalPages: number
  }
  categories: EventCategory[]
  /** The calendar month the page loaded on the server, so the calendar's first paint is not empty. */
  initialCalendarMonth?: VenueCalendarMonthData | null
  canManageCalendarNotes?: boolean
  /** events:manage, for creating, skipping and ending repeating events. */
  canManageEvents?: boolean
  /**
   * Why the first page of the list could not be loaded. A failed load is shown as a failure,
   * never as an empty list.
   */
  initialEventsError?: string | null
  /**
   * Which list query the server loaded `initialEvents` for (see eventsListKey), or null when it
   * loaded none because the page opened on another view. The list loads itself when it is shown
   * and this does not match what the URL asks for.
   */
  initialListKey?: string | null
  todosPanel?: ReactNode
}

export default function EventsClient({
  initialEvents,
  initialPagination,
  categories,
  initialCalendarMonth = null,
  canManageCalendarNotes,
  canManageEvents = false,
  initialEventsError = null,
  initialListKey = null,
  todosPanel,
}: EventsClientProps) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  // The view, the list's filters and its page live in the URL, so Back from an event (or a
  // refresh) opens the same view with the same filters, as the calendar's month already does.
  const todayIso = useMemo(() => getTodayIsoDate(), [])
  const view = parseEventsView(searchParams)
  const filters = useMemo(() => parseEventsFilters(searchParams, todayIso), [searchParams, todayIso])
  const requestedPage = parseEventsPage(searchParams)
  const requestedListKey = eventsListKey(filters, requestedPage)
  const [loadedListKey, setLoadedListKey] = useState<string | null>(initialListKey)
  const [events, setEvents] = useState<Event[]>(initialEvents)
  const [boardEvents, setBoardEvents] = useState<Event[]>([])
  const [listError, setListError] = useState<string | null>(initialEventsError)
  // Bumped after anything the calendar shows is saved here, so the month on screen reloads.
  const [calendarRefreshKey, setCalendarRefreshKey] = useState(0)
  // The board fetches on first open, so until it has an answer it shows a loading state, not
  // five empty columns.
  const [boardLoaded, setBoardLoaded] = useState(false)
  const [boardError, setBoardError] = useState<string | null>(null)

  const [pagination, setPagination] = useState(
    initialPagination ?? { totalCount: 0, currentPage: requestedPage, pageSize: 25, totalPages: 1 }
  )
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [activeEvent, setActiveEvent] = useState<Event | null>(null)
  // "Make this date a full event" on a repeating event: the drawer opens pre-filled, and the
  // date leaves the repeating run once the event is saved.
  const [seriesConversion, setSeriesConversion] = useState<{ seriesId: string; prefill: EventDrawerPrefill } | null>(null)
  const [repeatingRefreshKey, setRepeatingRefreshKey] = useState(0)
  // The repeating event whose night was clicked on the calendar: the Repeating events tab opens on it.
  const [focusSeriesId, setFocusSeriesId] = useState<string | null>(null)
  // Bumped by New Event > Repeating event, which opens the repeating events tab's create form.
  const [createSeriesKey, setCreateSeriesKey] = useState(0)
  const [isExporting, setIsExporting] = useState(false)
  const [isBuildingQrPack, setIsBuildingQrPack] = useState(false)
  const [isPending, startTransition] = useTransition()

  // Writes the view, filters and page into the URL with the browser's own history call (which
  // Next keeps useSearchParams in step with), not router.replace: that would re-render the whole
  // page on the server, re-reading the calendar month, for a change this page loads itself.
  const writeUrlState = useCallback(
    (next: { view?: ViewMode; filters?: EventFilters; page?: number }) => {
      const params = withEventsParams(
        new URLSearchParams(window.location.search),
        { view: next.view ?? view, filters: next.filters ?? filters, page: next.page ?? requestedPage },
        todayIso,
      )
      const query = params.toString()
      window.history.replaceState(null, '', query ? `${pathname}?${query}` : pathname)
    },
    [view, filters, requestedPage, pathname, todayIso],
  )

  const setView = useCallback((next: ViewMode) => writeUrlState({ view: next }), [writeUrlState])

  // The list query asked for last, so an older answer arriving late is dropped.
  const listRequested = useRef<string | null>(initialListKey)

  const fetchEvents = useCallback(
    (page: number, currentFilters: EventFilters) => {
      const key = eventsListKey(currentFilters, page)
      listRequested.current = key
      startTransition(async () => {
        try {
          const result = await getEvents({
            status: currentFilters.status === 'all' ? 'all' : currentFilters.status as 'scheduled' | 'cancelled' | 'postponed' | 'rescheduled' | 'sold_out',
            searchTerm: currentFilters.searchTerm || undefined,
            dateFrom: currentFilters.dateFrom || undefined,
            dateTo: currentFilters.dateTo || undefined,
            categoryId: currentFilters.category === 'all' ? undefined : currentFilters.category,
            page,
            pageSize: 25,
          })
          // A slower answer to an older query never replaces a newer one.
          if (listRequested.current !== key) return
          if (result.data) {
            setEvents(result.data)
            setListError(null)
            setLoadedListKey(key)
          } else if (result.error) {
            setListError(result.error)
          }
          if (result.pagination) {
            setPagination(result.pagination)
          }
        } catch {
          setListError('Could not load events. Refresh the page to try again.')
        }
      })
    },
    []
  )

  // The list loads when it is shown and what is on screen is not what the URL asks for: on first
  // opening it from another view, after Back, or when the filters or page change.
  useEffect(() => {
    if (view !== 'list') return
    if (requestedListKey === loadedListKey || requestedListKey === listRequested.current) return
    fetchEvents(requestedPage, filters)
  }, [view, requestedListKey, loadedListKey, requestedPage, filters, fetchEvents])

  const refreshCalendar = useCallback(() => setCalendarRefreshKey((key) => key + 1), [])

  const fetchBoardEvents = useCallback(() => {
    startTransition(async () => {
      try {
        // Today's and later events, soonest first: without the date the board showed the oldest
        // 200 events ever made.
        const result = await getEvents({
          status: 'all',
          dateFrom: getTodayIsoDate(),
          page: 1,
          pageSize: BOARD_PAGE_SIZE,
        })
        if (result.data) {
          setBoardEvents(result.data)
          setBoardError(null)
          setBoardLoaded(true)
        } else if (result.error) {
          setBoardError(result.error)
        }
      } catch {
        setBoardError('Could not load the board. Refresh the page to try again.')
      }
    })
  }, [])

  // The board loads the first time it is opened; reopening it shows what it already has. A save
  // made while it is open reloads it (handleSave).
  const boardRequested = useRef(false)
  useEffect(() => {
    if (view !== 'board' || boardRequested.current) return
    boardRequested.current = true
    fetchBoardEvents()
  }, [view, fetchBoardEvents])

  const handleFilterChange = useCallback(
    (newFilters: EventFilters) => {
      setSelectedIds(new Set())
      writeUrlState({ filters: newFilters, page: 1 })
    },
    [writeUrlState]
  )

  const handlePageChange = useCallback(
    (page: number) => {
      setSelectedIds(new Set())
      writeUrlState({ page })
    },
    [writeUrlState]
  )

  const handleEventClick = useCallback((event: Event) => {
    router.push(`/events/${event.id}`)
  }, [router])

  const handleEditEvent = useCallback((event: Event) => {
    setActiveEvent(event)
    setDrawerOpen(true)
  }, [])

  const handleNewEvent = useCallback(() => {
    setActiveEvent(null)
    setSeriesConversion(null)
    setDrawerOpen(true)
  }, [])

  const handleNewRepeatingEvent = useCallback(() => {
    setView('repeating')
    setCreateSeriesKey((key) => key + 1)
  }, [setView])

  const handleDrawerClose = useCallback(() => {
    setDrawerOpen(false)
    setActiveEvent(null)
    setSeriesConversion(null)
  }, [])

  const handleMakeFullEvent = useCallback(({ series, date }: MakeFullEventRequest) => {
    setActiveEvent(null)
    setSeriesConversion({
      seriesId: series.id,
      prefill: {
        name: series.name,
        categoryId: series.categoryId,
        date,
        time: series.startTime,
        endTime: series.endTime,
        shortDescription: series.shortDescription,
        brief: series.details.brief,
        performerName: series.details.performerName,
        performerType: series.details.performerType,
        isFree: series.isFree,
        price: series.details.price,
        longDescription: series.details.longDescription,
        highlights: series.details.highlights,
        primaryKeywords: series.details.primaryKeywords,
        secondaryKeywords: series.details.secondaryKeywords,
        localSeoKeywords: series.details.localSeoKeywords,
        imageAltText: series.details.imageAltText,
        accessibilityNotes: series.details.accessibilityNotes,
      },
    })
    setDrawerOpen(true)
  }, [])

  const handleEventCreated = useCallback(
    async (eventId: string) => {
      if (!seriesConversion) return
      const result = await markEventSeriesDateReplaced({
        seriesId: seriesConversion.seriesId,
        date: seriesConversion.prefill.date,
        eventId,
      })
      if (result.error) toast.error(result.error)
      else if (result.data?.warning) toast.warning(result.data.warning)
      setRepeatingRefreshKey((key) => key + 1)
    },
    [seriesConversion]
  )

  // Refresh only. The drawer closes itself, because after creating an event it
  // has to stay open long enough to upload any artwork queued beforehand.
  const handleSave = useCallback(() => {
    if (view === 'calendar') {
      refreshCalendar()
    } else if (view === 'board') {
      fetchBoardEvents()
    } else {
      fetchEvents(requestedPage, filters)
    }
    // A change made in another view leaves the board stale; re-read it when it is next opened.
    if (view !== 'board') boardRequested.current = false
  }, [view, refreshCalendar, fetchBoardEvents, fetchEvents, requestedPage, filters])

  const handleDeleteSelected = useCallback(() => {
    startTransition(async () => {
      const ids = Array.from(selectedIds)
      const nameById = new Map(events.map((event) => [event.id, event.name]))
      let deleted = 0
      const failures: string[] = []
      const failedIds: string[] = []
      for (const id of ids) {
        try {
          const result = await deleteEvent(id)
          if ('success' in result && result.success) {
            deleted++
          } else {
            const reason = 'error' in result && result.error ? result.error : 'it could not be deleted'
            failures.push(`${nameById.get(id) ?? 'An event'}: ${reason}`)
            failedIds.push(id)
          }
        } catch {
          failures.push(`${nameById.get(id) ?? 'An event'}: the request did not reach the server`)
          failedIds.push(id)
        }
      }
      // Say exactly what happened: a partial delete is not a success, and a failed one never
      // reads as "Deleted 0 events".
      if (failures.length === 0) {
        toast.success(`Deleted ${deleted} ${deleted === 1 ? 'event' : 'events'}`)
      } else {
        const summary = deleted > 0
          ? `Deleted ${deleted} of ${ids.length} events. ${failures.length} could not be deleted.`
          : `${failures.length === 1 ? 'The event' : `None of the ${failures.length} events`} could not be deleted.`
        toast.error(`${summary} ${failures.join(' ')}`, { duration: 12000 })
      }
      // Keep the ones that failed selected, so they can be dealt with.
      setSelectedIds(new Set(failedIds))
      fetchEvents(requestedPage, filters)
      if (deleted > 0) boardRequested.current = false
    })
  }, [selectedIds, events, fetchEvents, requestedPage, filters])

  const handleExportQrPack = useCallback(async () => {
    const startDate = filters.dateFrom
    const endDate = filters.dateTo

    if (!startDate || !endDate) {
      toast.error('Select a start and end date first.')
      return
    }
    if (startDate > endDate) {
      toast.error('Start date must be before the end date.')
      return
    }

    setIsBuildingQrPack(true)
    // A pack of 28 codes per event takes a while, and a silent button for a
    // minute reads as broken. The id lets the result replace this rather than
    // stack under it.
    toast.loading('Building the QR pack. This can take a minute.', { id: 'qr-pack' })

    try {
      const response = await fetch('/api/events/qr-pack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startDate, endDate }),
      })

      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        const detail = Array.isArray(payload?.events) ? ` ${payload.events.join(', ')}` : ''
        throw new Error(`${payload?.error ?? 'Could not build the QR pack.'}${detail}`)
      }

      const blob = await response.blob()
      const filename =
        getFilenameFromHeaders(response.headers) ?? `anchor-qr-pack-${startDate}-to-${endDate}.zip`
      const url = window.URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.URL.revokeObjectURL(url)
      toast.success('QR pack downloaded.', { id: 'qr-pack' })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not build the QR pack.', { id: 'qr-pack' })
    } finally {
      setIsBuildingQrPack(false)
    }
  }, [filters.dateFrom, filters.dateTo])

  const handleExportDateRange = useCallback(async () => {
    const startDate = filters.dateFrom
    const endDate = filters.dateTo

    if (!startDate || !endDate) {
      toast.error('Select a start and end date first.')
      return
    }

    if (startDate > endDate) {
      toast.error('Start date must be before the end date.')
      return
    }

    setIsExporting(true)

    try {
      const params = new URLSearchParams({
        start_date: startDate,
        end_date: endDate,
      })
      const response = await fetch(`/api/events/export?${params.toString()}`)

      if (!response.ok) {
        const message = await response.text().catch(() => '')
        throw new Error(message || 'Failed to export events.')
      }

      const blob = await response.blob()
      const filename = getFilenameFromHeaders(response.headers) ?? `events_${startDate}_to_${endDate}.csv`
      const url = window.URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.URL.revokeObjectURL(url)

      toast.success('CSV export downloaded.')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to export events.')
    } finally {
      setIsExporting(false)
    }
  }, [filters.dateFrom, filters.dateTo])

  return (
    <PageLayout
      title="Events"
      subtitle="Manage venue events and bookings"
      headerActions={
        <>
          {view === 'list' && (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={<Icon name="download" size={14} />}
                loading={isExporting}
                onClick={handleExportDateRange}
              >
                Export CSV
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={<Icon name="download" size={14} />}
                loading={isBuildingQrPack}
                aria-busy={isBuildingQrPack || undefined}
                onClick={handleExportQrPack}
              >
                QR Pack for Designer
              </Button>
            </>
          )}
          <Segmented
            options={VIEW_OPTIONS}
            value={view}
            onChange={(id) => setView(id as ViewMode)}
            size="sm"
            aria-label="Events view"
          />
          {canManageEvents ? (
            // A one-off event, or a night that repeats every week (the repeating events form).
            <Dropdown
              width="auto"
              trigger={
                <Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} iconRight={<Icon name="chevronDown" size={14} />}>
                  New Event
                </Button>
              }
            >
              <DropdownItem onClick={handleNewEvent}>Single event</DropdownItem>
              <DropdownItem onClick={handleNewRepeatingEvent}>Repeating event</DropdownItem>
            </Dropdown>
          ) : (
            <Button
              variant="primary"
              size="sm"
              icon={<Icon name="plus" size={14} />}
              onClick={handleNewEvent}
            >
              New Event
            </Button>
          )}
        </>
      }
    >
      {/* Two columns from xl up: the events, and the outstanding todos beside them. */}
      <div className="flex flex-col gap-6 xl:flex-row">
        <div className="min-w-0 flex-1 space-y-6">
          {view === 'list' && (
            <EventFilterPanel
              filters={filters}
              onFilterChange={handleFilterChange}
              categories={categories}
            />
          )}

          <div className={cn('space-y-6', isPending && 'pointer-events-none opacity-50')}>
            {view === 'list' && listError && (
              <Alert
                tone="danger"
                title="Events could not be loaded"
                actions={
                  <Button type="button" variant="secondary" size="sm" onClick={() => fetchEvents(requestedPage, filters)}>
                    Try Again
                  </Button>
                }
              >
                {listError}
              </Alert>
            )}

            {view === 'list' && !listError && loadedListKey === null && (
              <PageLoading inline label="Loading events" />
            )}

            {view === 'list' && !listError && loadedListKey !== null && (
              <EventListView
                events={events}
                pagination={pagination}
                selectedIds={selectedIds}
                onSelectionChange={setSelectedIds}
                onEventClick={handleEventClick}
                onEditEvent={handleEditEvent}
                onPageChange={handlePageChange}
                onDeleteSelected={handleDeleteSelected}
              />
            )}

            {view === 'calendar' && (
              <LiveVenueCalendar
                initialData={initialCalendarMonth}
                refreshKey={calendarRefreshKey}
                onRepeatingEventClick={(seriesId) => {
                  setFocusSeriesId(seriesId)
                  setView('repeating')
                }}
                canManageCalendarNotes={canManageCalendarNotes}
                showFilters
              />
            )}

            {view === 'board' && boardError && (
              <Alert
                tone="danger"
                title="Events could not be loaded"
                actions={
                  <Button type="button" variant="secondary" size="sm" onClick={fetchBoardEvents}>
                    Try Again
                  </Button>
                }
              >
                {boardError}
              </Alert>
            )}

            {view === 'board' && !boardError && !boardLoaded && (
              <PageLoading inline label="Loading events" />
            )}

            {view === 'repeating' && (
              <RepeatingEventsPanel
                categories={categories}
                canManage={canManageEvents}
                onMakeFullEvent={handleMakeFullEvent}
                refreshKey={repeatingRefreshKey}
                focusSeriesId={focusSeriesId}
                onSeriesChanged={refreshCalendar}
                createRequestKey={createSeriesKey}
              />
            )}

            {view === 'board' && !boardError && boardLoaded && (
              <EventBoardView
                events={boardEvents}
                onEventClick={handleEventClick}
              />
            )}
          </div>
        </div>

        {todosPanel ? <aside className="xl:w-80 xl:shrink-0">{todosPanel}</aside> : null}
      </div>

      {drawerOpen && (
      <EventDrawer
        open={drawerOpen}
        onClose={handleDrawerClose}
        event={activeEvent}
        categories={categories}
        onSave={handleSave}
        seatsSold={activeEvent ? (activeEvent as Event & { booked_count?: number }).booked_count : undefined}
        prefill={seriesConversion?.prefill ?? null}
        onCreated={seriesConversion ? handleEventCreated : undefined}
      />
      )}
    </PageLayout>
  )
}
