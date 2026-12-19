import { describe, expect, it } from 'vitest'
import { safeCustomersReturnTo } from '@/app/(authenticated)/customers/[id]/_lib/return-to'
import { mergeNewestPage } from '@/app/(authenticated)/customers/[id]/_lib/thread-merge'
import { buildUnifiedBookings, computeBookingInsights } from '@/app/(authenticated)/customers/[id]/_lib/booking-rows'
import type { CustomerCommunication } from '@/types/communications'

describe('safeCustomersReturnTo', () => {
  it('keeps a path inside the customer section', () => {
    expect(safeCustomersReturnTo('/customers?page=2&search=ann')).toBe('/customers?page=2&search=ann')
    expect(safeCustomersReturnTo('/customers')).toBe('/customers')
    expect(safeCustomersReturnTo('/customers/insights')).toBe('/customers/insights')
  })

  it('falls back to the list for anything else', () => {
    for (const value of [
      undefined,
      '',
      '//evil.example',
      '//evil.example/customers',
      '/\\evil.example',
      'https://evil.example/customers',
      '/customersevil',
      '/dashboard',
      '/customers//evil.example',
      '/customers\n',
    ]) {
      expect(safeCustomersReturnTo(value)).toBe('/customers')
    }
  })

  it('reads the first value when the parameter is repeated', () => {
    expect(safeCustomersReturnTo(['/customers?page=4', '/dashboard'])).toBe('/customers?page=4')
  })
})

function message(id: string, createdAt: string): CustomerCommunication {
  return { id, created_at: createdAt } as CustomerCommunication
}

describe('mergeNewestPage', () => {
  it('keeps older pages already loaded and replaces the newest page', () => {
    const current = [
      message('a', '2026-01-01T10:00:00.000Z'),
      message('b', '2026-01-02T10:00:00.000Z'),
      message('c', '2026-01-03T10:00:00.000Z'),
    ]
    const newest = [message('b', '2026-01-02T10:00:00.000Z'), message('c', '2026-01-03T10:00:00.000Z'), message('d', '2026-01-04T10:00:00.000Z')]
    expect(mergeNewestPage(current, newest).map((m) => m.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('shows nothing when the thread is now empty', () => {
    expect(mergeNewestPage([message('a', '2026-01-01T10:00:00.000Z')], [])).toEqual([])
  })
})

describe('booking rows and insights', () => {
  const bookings = {
    table: [
      {
        id: 'table-1',
        bookingReference: 'TB-1',
        bookingDate: '2026-05-01',
        bookingTime: '19:00',
        startDatetime: '2026-05-01T18:00:00.000Z',
        partySize: 4,
        bookingType: 'regular',
        bookingPurpose: 'food',
        status: 'confirmed',
        source: 'website',
        createdAt: null,
        highChairCount: 0,
        isOutsideSeating: false,
        eventBookingId: 'event-1',
        tableNames: ['Table 3'],
      },
    ],
    event: [
      {
        id: 'event-1',
        eventId: 'evt',
        status: 'confirmed',
        seats: 2,
        isReminderOnly: false,
        createdAt: null,
        event: { id: 'evt', name: 'Quiz', date: '2026-05-01', time: '19:00', eventStatus: null, categoryName: 'Quiz Night' },
      },
    ],
    private: [
      {
        id: 'private-1',
        eventDate: '2026-06-01',
        startTime: '18:00',
        status: 'cancelled',
        eventType: 'birthday',
        guestCount: 20,
        totalAmount: 100,
        calculatedTotal: 100,
        grossTotal: 120,
        source: 'phone',
        createdAt: null,
      },
    ],
    parking: [],
  }

  it('shows a table booked with an event on the event row, and values a hire at its gross total', () => {
    const rows = buildUnifiedBookings(bookings)
    expect(rows.map((row) => row.key)).toEqual(['private-private-1', 'event-event-1'])
    expect(rows.find((row) => row.source === 'event')?.summary).toContain('Table: Table 3')
    expect(rows.find((row) => row.source === 'private')?.amount).toBe(120)
  })

  it('leaves a cancelled hire out of the private booking value', () => {
    const rows = buildUnifiedBookings(bookings)
    const insights = computeBookingInsights(bookings, rows, [], Date.parse('2026-01-01T00:00:00.000Z'))
    expect(insights.totalPrivateValue).toBe(0)
    expect(insights.totalEventSeats).toBe(2)
    expect(insights.upcomingCount).toBe(2)
    expect(insights.disruptedBookings).toBe(1)
  })

  it('reads stored event and hire times as London wall time, whatever the server zone', () => {
    // The display must say 19:00 too.
    const rows = buildUnifiedBookings(bookings)
    // 19:00 on 1 May is BST, so the instant is 18:00 UTC and it must display as 19:00.
    expect(rows.find((row) => row.source === 'event')?.bookingTimestamp).toBe(Date.parse('2026-05-01T18:00:00.000Z'))
    expect(rows.find((row) => row.source === 'private')?.bookingTimestamp).toBe(Date.parse('2026-06-01T17:00:00.000Z'))
  })
})
