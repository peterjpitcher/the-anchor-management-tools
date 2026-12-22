import type { EventFilters } from './EventFilterPanel'

/**
 * The events page's own state in the URL: which view is open (list, calendar, board or repeating
 * events) and the list's filters and page. Kept there so Back from an event, a refresh or a pasted
 * link opens the same view with the same filters. The calendar keeps its own month and filters
 * under `cal*` names (see components/schedule-calendar/url-state.ts), so the two never collide.
 *
 * Filters only: never anything personal, because a URL gets pasted into messages.
 */
export type EventsViewMode = 'list' | 'calendar' | 'board' | 'repeating'

export const EVENTS_VIEW_PARAM = 'view'
export const EVENTS_SEARCH_PARAM = 'q'
export const EVENTS_CATEGORY_PARAM = 'category'
export const EVENTS_STATUS_PARAM = 'status'
export const EVENTS_FROM_PARAM = 'from'
export const EVENTS_TO_PARAM = 'to'
export const EVENTS_PAGE_PARAM = 'page'

/** The view the page opens on when the URL names none. */
export const DEFAULT_EVENTS_VIEW: EventsViewMode = 'calendar'

const VIEWS: EventsViewMode[] = ['list', 'calendar', 'board', 'repeating']
const STATUSES = ['all', 'scheduled', 'cancelled', 'postponed', 'rescheduled', 'sold_out']
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** Anything with a `get`, so the server's plain object and the browser's URLSearchParams both fit. */
type ParamReader = { get(name: string): string | null }

/** Reads a page's searchParams object (string or string[] values) as a ParamReader. */
export function readerFromRecord(record: Record<string, string | string[] | undefined>): ParamReader {
  return {
    get(name) {
      const value = record[name]
      if (Array.isArray(value)) return value[0] ?? null
      return value ?? null
    },
  }
}

export function parseEventsView(params: ParamReader): EventsViewMode {
  const value = params.get(EVENTS_VIEW_PARAM)
  return VIEWS.includes(value as EventsViewMode) ? (value as EventsViewMode) : DEFAULT_EVENTS_VIEW
}

/**
 * The list's filters. "From" defaults to today; an empty `from=` means no lower date, so a cleared
 * date survives Back. Unknown or malformed values fall back rather than throwing.
 */
export function parseEventsFilters(params: ParamReader, todayIso: string): EventFilters {
  const from = params.get(EVENTS_FROM_PARAM)
  const to = params.get(EVENTS_TO_PARAM)
  const status = params.get(EVENTS_STATUS_PARAM)
  return {
    searchTerm: (params.get(EVENTS_SEARCH_PARAM) ?? '').slice(0, 200),
    category: params.get(EVENTS_CATEGORY_PARAM) || 'all',
    status: status && STATUSES.includes(status) ? status : 'all',
    dateFrom: from === null ? todayIso : ISO_DATE.test(from) ? from : '',
    dateTo: to && ISO_DATE.test(to) ? to : '',
  }
}

export function parseEventsPage(params: ParamReader): number {
  const page = Number(params.get(EVENTS_PAGE_PARAM))
  return Number.isInteger(page) && page > 1 ? page : 1
}

/**
 * Writes the view, filters and page into `params`, leaving every other parameter (the calendar's
 * among them) alone. Defaults are left out so a plain /events stays plain.
 */
export function withEventsParams(
  params: URLSearchParams,
  state: { view: EventsViewMode; filters: EventFilters; page: number },
  todayIso: string,
): URLSearchParams {
  const next = new URLSearchParams(params.toString())
  const set = (name: string, value: string | null) => {
    if (value === null) next.delete(name)
    else next.set(name, value)
  }
  set(EVENTS_VIEW_PARAM, state.view === DEFAULT_EVENTS_VIEW ? null : state.view)
  set(EVENTS_SEARCH_PARAM, state.filters.searchTerm.trim() ? state.filters.searchTerm : null)
  set(EVENTS_CATEGORY_PARAM, state.filters.category && state.filters.category !== 'all' ? state.filters.category : null)
  set(EVENTS_STATUS_PARAM, state.filters.status && state.filters.status !== 'all' ? state.filters.status : null)
  set(EVENTS_FROM_PARAM, state.filters.dateFrom === todayIso ? null : state.filters.dateFrom)
  set(EVENTS_TO_PARAM, state.filters.dateTo || null)
  set(EVENTS_PAGE_PARAM, state.page > 1 ? String(state.page) : null)
  return next
}

/** One string per list query, to tell whether the list on screen is the one the URL asks for. */
export function eventsListKey(filters: EventFilters, page: number): string {
  return JSON.stringify([filters.searchTerm, filters.category, filters.status, filters.dateFrom, filters.dateTo, page])
}
