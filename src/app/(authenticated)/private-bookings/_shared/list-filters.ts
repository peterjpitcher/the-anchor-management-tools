import type { BookingStatus } from '@/types/private-bookings'

/**
 * The private bookings list keeps its filters in the address (owner request, 5 December 2026), so
 * opening a booking and pressing Back returns to the same view. Defaults are left out of the
 * address, so the plain list stays /private-bookings.
 *
 *   ?status=draft&search=smith&date=all&attention=1&page=2&cancelled=hide
 */

export type ListDateFilter = 'all' | 'upcoming' | 'past'

export interface ListFilters {
  status: BookingStatus | 'all'
  dateFilter: ListDateFilter
  search: string
  page: number
  includeCancelled: boolean
  /** Only bookings waiting on staff or a manager; replaces the status, date and cancelled filters. */
  needsAttention: boolean
}

export const DEFAULT_LIST_FILTERS: ListFilters = {
  status: 'all',
  dateFilter: 'upcoming',
  search: '',
  page: 1,
  includeCancelled: true,
  needsAttention: false,
}

const STATUSES: ReadonlyArray<BookingStatus> = ['draft', 'confirmed', 'completed', 'cancelled']
const DATE_FILTERS: ReadonlyArray<ListDateFilter> = ['all', 'upcoming', 'past']
/** A search longer than this is not a search a person typed. */
const MAX_SEARCH_LENGTH = 100

type ParamSource = { get(name: string): string | null } | Record<string, string | string[] | undefined>

function readParam(source: ParamSource, name: string): string | null {
  if (typeof (source as { get?: unknown }).get === 'function') return (source as { get(name: string): string | null }).get(name)
  const value = (source as Record<string, string | string[] | undefined>)[name]
  const first = Array.isArray(value) ? value[0] : value
  return typeof first === 'string' ? first : null
}

/** The filters an address asks for. Anything unreadable falls back to the default for that filter. */
export function parseListFilters(source: ParamSource): ListFilters {
  const status = readParam(source, 'status')
  const date = readParam(source, 'date')
  const page = Number(readParam(source, 'page'))
  return {
    status: STATUSES.includes(status as BookingStatus) ? (status as BookingStatus) : DEFAULT_LIST_FILTERS.status,
    dateFilter: DATE_FILTERS.includes(date as ListDateFilter) ? (date as ListDateFilter) : DEFAULT_LIST_FILTERS.dateFilter,
    search: (readParam(source, 'search') ?? '').trim().slice(0, MAX_SEARCH_LENGTH),
    page: Number.isInteger(page) && page > 1 ? page : DEFAULT_LIST_FILTERS.page,
    includeCancelled: readParam(source, 'cancelled') !== 'hide',
    needsAttention: readParam(source, 'attention') === '1',
  }
}

/** The query string for these filters, without the leading "?", with every default left out. */
export function serialiseListFilters(filters: ListFilters): string {
  const params = new URLSearchParams()
  if (filters.needsAttention) params.set('attention', '1')
  else {
    if (filters.status !== DEFAULT_LIST_FILTERS.status) params.set('status', filters.status)
    if (filters.dateFilter !== DEFAULT_LIST_FILTERS.dateFilter) params.set('date', filters.dateFilter)
    if (!filters.includeCancelled) params.set('cancelled', 'hide')
  }
  if (filters.search.trim()) params.set('search', filters.search.trim())
  if (filters.page > 1) params.set('page', String(filters.page))
  return params.toString()
}

export function sameListFilters(a: ListFilters, b: ListFilters): boolean {
  return serialiseListFilters(a) === serialiseListFilters(b)
}
