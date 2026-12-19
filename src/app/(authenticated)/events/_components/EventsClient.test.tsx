import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'

// The calendar loads its own month (LiveVenueCalendar, covered by its own tests). Here only what
// the page hands it matters: the month the server loaded, and a way to open a repeating event.

// The picture panel's storage client needs browser env vars; nothing here uploads.
vi.mock('@/components/providers/SupabaseProvider', () => ({ useSupabase: () => ({ storage: { from: () => ({}) } }) }))
// The page keeps its view and filters in the URL through window.history.replaceState, which Next
// keeps useSearchParams in step with. This stand-in does the same for the test.
const urlStore = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let search = ''
  return {
    get: () => search,
    set: (next: string) => {
      search = next
      listeners.forEach((listener) => listener())
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
})
function useMockSearchParams(): URLSearchParams {
  const search = useSyncExternalStore(urlStore.subscribe, urlStore.get, urlStore.get)
  return new URLSearchParams(search)
}
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/events',
  useSearchParams: () => useMockSearchParams(),
}))

vi.mock('@/app/actions/events', () => ({
  getEvents: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/app/actions/event-series', () => ({
  markEventSeriesDateReplaced: vi.fn(async () => ({ success: true })),
}))
vi.mock('./RepeatingEventsPanel', () => ({
  RepeatingEventsPanel: ({ focusSeriesId }: { focusSeriesId: string | null }) => (
    <div data-testid="repeating-panel">{focusSeriesId}</div>
  ),
}))

vi.mock('@/components/schedule-calendar', () => ({
  LiveVenueCalendar: ({
    initialData,
    refreshKey,
    onRepeatingEventClick,
  }: {
    initialData?: { month: string } | null
    refreshKey?: number
    onRepeatingEventClick?: (seriesId: string) => void
  }) => (
    <div data-testid="venue-calendar">
      <span data-testid="calendar-month">{initialData?.month ?? 'none'}</span>
      <span data-testid="calendar-refresh">{refreshKey}</span>
      <button type="button" onClick={() => onRepeatingEventClick?.('series-1')}>
        Open repeating night
      </button>
    </div>
  ),
}))
vi.mock('./EventDrawer', () => ({ EventDrawer: () => null }))

import EventsClient from './EventsClient'
import { getEvents } from '@/app/actions/events'
import type { VenueCalendarMonthData } from '@/components/schedule-calendar'

function monthData(month: string): VenueCalendarMonthData {
  return {
    month,
    startIso: `${month}-01`,
    endIso: `${month}-28`,
    events: [],
    repeatingEvents: [],
    privateBookings: [],
    balanceDueDates: [],
    employeeBirthdays: [],
    specialHours: [],
    calendarNotes: [],
    parkingBookings: [],
    marketingSends: [],
    textMessages: [],
    dailyOps: { coversByDate: {}, staffByDate: {}, hireGuestsByDate: {} },
    warnings: [],
  }
}

// The page header may render its actions more than once (wide and narrow layouts).
function clickView(name: string): void {
  fireEvent.click(screen.getAllByRole('radio', { name })[0])
}

function setUrl(search: string): void {
  window.history.replaceState(null, '', `/events${search ? `?${search}` : ''}`)
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  setUrl('')
  urlStore.set('')
  const original = window.history.replaceState.bind(window.history)
  vi.spyOn(window.history, 'replaceState').mockImplementation((data, unused, url) => {
    original(data, unused, url)
    act(() => urlStore.set(window.location.search.replace(/^\?/, '')))
  })
})

describe('EventsClient calendar', () => {

  it('opens on the calendar with the month the server loaded, and reads no events list for it', () => {
    render(<EventsClient initialEvents={[]} categories={[]} initialCalendarMonth={monthData('2026-03')} />)

    expect(screen.getByTestId('calendar-month')).toHaveTextContent('2026-03')
    expect(screen.getByTestId('calendar-refresh')).toHaveTextContent('0')
    // The calendar never falls back to the heavy list read.
    expect(vi.mocked(getEvents)).not.toHaveBeenCalled()
  })

  it('opens the Repeating events tab on the repeating event whose night was clicked', async () => {
    render(<EventsClient initialEvents={[]} categories={[]} initialCalendarMonth={null} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open repeating night' }))

    // The repeating events tab's code loads when it is first opened.
    expect(await screen.findByTestId('repeating-panel')).toHaveTextContent('series-1')
    expect(screen.queryByTestId('venue-calendar')).not.toBeInTheDocument()
  })
})

describe('EventsClient views in the URL', () => {
  const pagination = { totalCount: 0, currentPage: 1, pageSize: 25, totalPages: 1 }

  it('loads the list only when the list is opened, and writes the view into the URL', async () => {
    vi.mocked(getEvents).mockResolvedValue({ data: [], pagination })
    render(<EventsClient initialEvents={[]} categories={[]} initialCalendarMonth={null} />)
    expect(vi.mocked(getEvents)).not.toHaveBeenCalled()

    clickView('List')

    await waitFor(() => expect(vi.mocked(getEvents)).toHaveBeenCalledTimes(1))
    expect(window.location.search).toContain('view=list')
    expect(vi.mocked(getEvents).mock.calls[0][0]).toMatchObject({ page: 1, pageSize: 25, status: 'all' })
  })

  it('opens on the view, filters and page in the URL', () => {
    urlStore.set('view=list&status=cancelled&page=2')
    render(
      <EventsClient
        initialEvents={[]}
        categories={[]}
        initialListKey={null}
        initialPagination={pagination}
      />,
    )
    // No list was loaded on the server for this query, so the page reads it for the URL's filters.
    return waitFor(() =>
      expect(vi.mocked(getEvents)).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled', page: 2 })),
    )
  })

  it('reads the board from today, soonest first, and does not read it again when reopened', async () => {
    vi.mocked(getEvents).mockResolvedValue({ data: [], pagination })
    render(<EventsClient initialEvents={[]} categories={[]} initialCalendarMonth={null} />)

    clickView('Board')
    await waitFor(() => expect(vi.mocked(getEvents)).toHaveBeenCalledTimes(1))
    expect(vi.mocked(getEvents).mock.calls[0][0]).toMatchObject({ dateFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), pageSize: 200 })

    clickView('Calendar')
    clickView('Board')
    await waitFor(() => expect(screen.queryByText('Loading events')).not.toBeInTheDocument())
    expect(vi.mocked(getEvents)).toHaveBeenCalledTimes(1)
  })
})

describe('EventsClient New Event and bulk delete', () => {
  const pagination = { totalCount: 2, currentPage: 1, pageSize: 25, totalPages: 1 }
  const events = [
    { id: 'e1', name: 'Quiz Night', date: '2027-01-10', time: '19:30', event_status: 'scheduled' },
    { id: 'e2', name: 'Bingo', date: '2027-01-11', time: '19:30', event_status: 'scheduled' },
  ] as never[]

  it('offers a single or a repeating event, and Repeating opens the repeating events tab', async () => {
    render(<EventsClient initialEvents={[]} categories={[]} initialCalendarMonth={null} canManageEvents />)

    fireEvent.click(screen.getAllByRole('button', { name: 'New Event' })[0])
    expect(await screen.findByRole('menuitem', { name: 'Single event' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Repeating event' }))

    expect(await screen.findByTestId('repeating-panel')).toBeInTheDocument()
    expect(window.location.search).toContain('view=repeating')
  })

  it('reports the events that could not be deleted instead of claiming they all were', async () => {
    const { deleteEvent } = await import('@/app/actions/events')
    const { toast } = await import('@/ds')
    const errorSpy = vi.spyOn(toast, 'error')
    const successSpy = vi.spyOn(toast, 'success')
    vi.mocked(deleteEvent)
      .mockResolvedValueOnce({ success: true } as never)
      .mockResolvedValueOnce({ error: 'Cancel its bookings first' } as never)
    vi.mocked(getEvents).mockResolvedValue({ data: events, pagination })
    urlStore.set('view=list')

    render(<EventsClient initialEvents={[]} categories={[]} initialPagination={pagination} />)
    await screen.findAllByText('Quiz Night')

    for (const name of ['Quiz Night', 'Bingo']) {
      fireEvent.click(screen.getAllByRole('checkbox', { name: new RegExp(name) })[0])
    }
    fireEvent.click(screen.getByRole('button', { name: 'Delete Selected' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(vi.mocked(deleteEvent)).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(errorSpy).toHaveBeenCalled())
    expect(String(errorSpy.mock.calls[0][0])).toContain('Deleted 1 of 2 events')
    expect(String(errorSpy.mock.calls[0][0])).toContain('Bingo: Cancel its bookings first')
    expect(successSpy).not.toHaveBeenCalled()
  })
})
