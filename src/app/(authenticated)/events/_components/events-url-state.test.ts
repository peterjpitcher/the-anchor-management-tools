import { describe, expect, it } from 'vitest'
import { eventsListKey, parseEventsFilters, parseEventsPage, parseEventsView, readerFromRecord, withEventsParams } from './events-url-state'

const TODAY = '2026-12-19'

describe('events URL state', () => {
  it('defaults to the calendar, today onwards, page 1', () => {
    const params = new URLSearchParams('')
    expect(parseEventsView(params)).toBe('calendar')
    expect(parseEventsFilters(params, TODAY)).toEqual({ searchTerm: '', category: 'all', status: 'all', dateFrom: TODAY, dateTo: '' })
    expect(parseEventsPage(params)).toBe(1)
  })

  it('round-trips a view, filters and page, leaving the calendar params alone', () => {
    const filters = { searchTerm: 'quiz', category: 'cat-1', status: 'cancelled', dateFrom: '', dateTo: '2027-01-31' }
    const next = withEventsParams(new URLSearchParams('calMonth=2027-01'), { view: 'list', filters, page: 3 }, TODAY)
    expect(next.get('calMonth')).toBe('2027-01')
    expect(parseEventsView(next)).toBe('list')
    expect(parseEventsFilters(next, TODAY)).toEqual(filters)
    expect(parseEventsPage(next)).toBe(3)
  })

  it('leaves defaults out of the URL and ignores nonsense', () => {
    const plain = withEventsParams(
      new URLSearchParams(''),
      { view: 'calendar', filters: { searchTerm: '', category: 'all', status: 'all', dateFrom: TODAY, dateTo: '' }, page: 1 },
      TODAY,
    )
    expect(plain.toString()).toBe('')
    const odd = readerFromRecord({ view: 'nope', status: 'weird', page: '-4', from: 'tomorrow' })
    expect(parseEventsView(odd)).toBe('calendar')
    expect(parseEventsFilters(odd, TODAY)).toMatchObject({ status: 'all', dateFrom: '' })
    expect(parseEventsPage(odd)).toBe(1)
  })

  it('gives one key per list query', () => {
    const filters = parseEventsFilters(new URLSearchParams(''), TODAY)
    expect(eventsListKey(filters, 1)).toBe(eventsListKey({ ...filters }, 1))
    expect(eventsListKey(filters, 1)).not.toBe(eventsListKey(filters, 2))
  })
})
