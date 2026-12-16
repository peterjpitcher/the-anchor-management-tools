import type { BookingStatus } from '@/types/private-bookings'

/**
 * The private bookings list keeps its filters in the address (owner request, 5 December 2026), so
 * opening a booking and pressing Back returns to the same view. Defaults are left out of the
 * address, so the plain list stays /private-bookings.
 *
 *   ?status=completed&date=past&search=smith&attention=1&page=2
 *
 * The list opens on the active bookings (draft or confirmed) at any date, so cancelled hires are
 * out of the way without anyone hiding them (owner, 16 December 2026). Each status choice works on
 * its own: the date stays "Any date" unless someone narrows it. A search looks across every
 * booking, whatever its status or date, because a search is for finding one booking.
 */

export type ListStatusFilter = BookingStatus | 'active' | 'all'
export type ListDateFilter = 'all' | 'upcoming' | 'past'

export interface ListFilters {
  status: ListStatusFilter
  dateFilter: ListDateFilter
  search: string
  page: number
  /** Only bookings waiting on staff or a manager; replaces the status and date filters. */
  needsAttention: boolean
}

export const DEFAULT_LIST_FILTERS: ListFilters = {
  status: 'active',
  dateFilter: 'all',
  search: '',
  page: 1,
  needsAttention: false,
}

export const STATUS_FILTER_OPTIONS: ReadonlyArray<{ id: ListStatusFilter; label: string }> = [
  { id: 'active', label: 'Active' },
  { id: 'draft', label: 'Draft' },
  { id: 'confirmed', label: 'Confirmed' },
  { id: 'completed', label: 'Completed' },
  { id: 'cancelled', label: 'Cancelled' },
  { id: 'all', label: 'All' },
]

export const DATE_FILTER_OPTIONS: ReadonlyArray<{ value: ListDateFilter; label: string }> = [
  { value: 'all', label: 'Any date' },
  { value: 'upcoming', label: 'Upcoming' },
  { value: 'past', label: 'Past' },
]

const STATUSES: ReadonlyArray<string> = STATUS_FILTER_OPTIONS.map((option) => option.id)
const DATE_FILTERS: ReadonlyArray<string> = DATE_FILTER_OPTIONS.map((option) => option.value)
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
    status: status && STATUSES.includes(status) ? (status as ListStatusFilter) : DEFAULT_LIST_FILTERS.status,
    dateFilter: date && DATE_FILTERS.includes(date) ? (date as ListDateFilter) : DEFAULT_LIST_FILTERS.dateFilter,
    search: (readParam(source, 'search') ?? '').trim().slice(0, MAX_SEARCH_LENGTH),
    page: Number.isInteger(page) && page > 1 ? page : DEFAULT_LIST_FILTERS.page,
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
  }
  if (filters.search.trim()) params.set('search', filters.search.trim())
  if (filters.page > 1) params.set('page', String(filters.page))
  return params.toString()
}

export function sameListFilters(a: ListFilters, b: ListFilters): boolean {
  return serialiseListFilters(a) === serialiseListFilters(b)
}

/** True when a search is typed: it looks across every booking and the other filters stand aside. */
export function isSearching(filters: Pick<ListFilters, 'search'>): boolean {
  return filters.search.trim().length > 0
}

/** What to ask the server for. A search sets aside the status, date and needs-attention filters. */
export function listQueryOptions(filters: ListFilters): {
  status: ListStatusFilter
  dateFilter: ListDateFilter
  search: string
  needsAttention: boolean
  page: number
} {
  const search = filters.search.trim()
  if (search) return { status: 'all', dateFilter: 'all', search, needsAttention: false, page: filters.page }
  return { status: filters.status, dateFilter: filters.dateFilter, search: '', needsAttention: filters.needsAttention, page: filters.page }
}

/** How many filters differ from the opening view (a search counts as one). */
export function activeFilterCount(filters: ListFilters): number {
  if (isSearching(filters)) return 1
  if (filters.needsAttention) return 1
  return [filters.status !== DEFAULT_LIST_FILTERS.status, filters.dateFilter !== DEFAULT_LIST_FILTERS.dateFilter].filter(Boolean).length
}
