import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LIST_FILTERS,
  parseListFilters,
  sameListFilters,
  serialiseListFilters,
  type ListFilters,
} from '../list-filters'

describe('the private bookings list filters in the address', () => {
  it('a plain address is the default list, and the default list has a plain address', () => {
    expect(parseListFilters(new URLSearchParams(''))).toEqual(DEFAULT_LIST_FILTERS)
    expect(serialiseListFilters(DEFAULT_LIST_FILTERS)).toBe('')
  })

  it('reads every filter', () => {
    expect(parseListFilters(new URLSearchParams('status=draft&search=smith&date=past&page=3&cancelled=hide'))).toEqual({
      status: 'draft',
      dateFilter: 'past',
      search: 'smith',
      page: 3,
      includeCancelled: false,
      needsAttention: false,
    })
    expect(parseListFilters(new URLSearchParams('attention=1&page=2')).needsAttention).toBe(true)
  })

  it('reads the object a Next page is given as well as a URLSearchParams', () => {
    expect(parseListFilters({ status: 'confirmed', page: ['4', '9'], attention: undefined })).toMatchObject({ status: 'confirmed', page: 4 })
  })

  it('falls back to the default for anything unreadable', () => {
    expect(parseListFilters(new URLSearchParams('status=bogus&date=never&page=-2&attention=yes'))).toEqual(DEFAULT_LIST_FILTERS)
    expect(parseListFilters(new URLSearchParams('page=2.5')).page).toBe(1)
    expect(parseListFilters(new URLSearchParams(`search=${'x'.repeat(300)}`)).search).toHaveLength(100)
  })

  it('round-trips every combination the list can be in', () => {
    const cases: ListFilters[] = [
      { ...DEFAULT_LIST_FILTERS, status: 'confirmed' },
      { ...DEFAULT_LIST_FILTERS, dateFilter: 'all', search: "o'brien & co" },
      { ...DEFAULT_LIST_FILTERS, status: 'draft', dateFilter: 'past', page: 7 },
      { ...DEFAULT_LIST_FILTERS, includeCancelled: false },
      { ...DEFAULT_LIST_FILTERS, needsAttention: true, search: 'smith', page: 2 },
      { ...DEFAULT_LIST_FILTERS, page: 3, search: '50% off' },
    ]
    for (const filters of cases) {
      const query = serialiseListFilters(filters)
      expect(parseListFilters(new URLSearchParams(query))).toEqual(filters)
    }
  })

  it('needs attention replaces the status, date and cancelled filters in the address', () => {
    const query = serialiseListFilters({ ...DEFAULT_LIST_FILTERS, status: 'draft', dateFilter: 'past', includeCancelled: false, needsAttention: true })
    expect(query).toBe('attention=1')
  })

  it('compares filters by what they ask for', () => {
    expect(sameListFilters(DEFAULT_LIST_FILTERS, { ...DEFAULT_LIST_FILTERS })).toBe(true)
    expect(sameListFilters(DEFAULT_LIST_FILTERS, { ...DEFAULT_LIST_FILTERS, page: 2 })).toBe(false)
    expect(sameListFilters({ ...DEFAULT_LIST_FILTERS, needsAttention: true, status: 'draft' }, { ...DEFAULT_LIST_FILTERS, needsAttention: true })).toBe(true)
  })
})
