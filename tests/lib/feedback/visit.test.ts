import { describe, expect, it, vi } from 'vitest'
import { hashGuestToken } from '@/lib/guest/tokens'
import { FEEDBACK_BOOKER_SELECT, FEEDBACK_VISIT_SELECT, findFeedbackVisitLink, sanitizeVisitToken, withVisitToken } from '@/lib/feedback/visit'
import { describeFeedbackVisit, mapFeedbackBooker, mapFeedbackVisit } from '@/lib/feedback/visit-format'

const TOKEN = 'abcDEF_123-abcDEF_123-abcDEF_123-abcDEF_123'

function tokenClient(result: { data: unknown; error: unknown }) {
  const builder: Record<string, ReturnType<typeof vi.fn>> = {}
  builder.select = vi.fn(() => builder)
  builder.eq = vi.fn(() => builder)
  builder.maybeSingle = vi.fn().mockResolvedValue(result)
  return { client: { from: vi.fn(() => builder) } as any, builder }
}

describe('visit token', () => {
  it('accepts a guest token and refuses anything else', () => {
    expect(sanitizeVisitToken(TOKEN)).toBe(TOKEN)
    for (const bad of [undefined, null, 5, '', 'short', `${TOKEN}<script>`, 'a'.repeat(129)]) {
      expect(sanitizeVisitToken(bad)).toBeNull()
    }
  })

  it('is added to our own feedback address only, keeping what is there', () => {
    expect(withVisitToken('https://management.orangejelly.co.uk/feedback?src=review-ask', TOKEN))
      .toBe(`https://management.orangejelly.co.uk/feedback?src=review-ask&v=${TOKEN}`)
    expect(withVisitToken('https://l.the-anchor.pub/review', TOKEN)).toBe(`https://l.the-anchor.pub/review?v=${TOKEN}`)
    expect(withVisitToken('https://search.google.com/local', TOKEN)).toBe('https://search.google.com/local')
    expect(withVisitToken('https://evil-the-anchor.pub/x', TOKEN)).toBe('https://evil-the-anchor.pub/x')
  })

  it('finds the booking by the hashed token, review links only', async () => {
    const { client, builder } = tokenClient({ data: { table_booking_id: 'tb-1', event_booking_id: null, private_booking_id: null }, error: null })
    await expect(findFeedbackVisitLink(client, TOKEN)).resolves.toEqual({
      table_booking_id: 'tb-1', event_booking_id: null, private_booking_id: null,
    })
    expect(builder.eq).toHaveBeenCalledWith('hashed_token', hashGuestToken(TOKEN))
    expect(builder.eq).toHaveBeenCalledWith('action_type', 'review_redirect')
  })

  it('answers null for an unknown token or a failed lookup, never throwing', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(findFeedbackVisitLink(tokenClient({ data: null, error: null }).client, TOKEN)).resolves.toBeNull()
    await expect(findFeedbackVisitLink(tokenClient({ data: null, error: new Error('down') }).client, TOKEN)).resolves.toBeNull()
    errorSpy.mockRestore()
  })
})

describe('the visit staff see', () => {
  it('keeps contact details out of the visit, which the manager email is built from', () => {
    expect(FEEDBACK_VISIT_SELECT).not.toMatch(/customer|first_name|last_name|email|phone|mobile|event_type/)
  })

  it('reads a table booking in London wall-clock time with its tables in order', () => {
    const visit = mapFeedbackVisit({
      booking_match: 'likely',
      table_booking: {
        booking_date: '2026-12-13',
        booking_time: '17:30:00',
        party_size: 8,
        assignments: [
          { table: { name: 'Dining Room 6a', table_number: '6a' } },
          { table: { name: 'Dining Room 4a', table_number: '4a' } },
        ],
      },
    })
    expect(visit?.certain).toBe(false)
    expect(describeFeedbackVisit(visit!)).toEqual({
      when: 'Sun, 13 Dec 2026, 17:30',
      detail: 'Party of 8, Dining Room 4a, Dining Room 6a',
    })
  })

  it('reads event and private bookings', () => {
    const event = mapFeedbackVisit({
      booking_match: 'link',
      event_booking: { seats: 2, event: { name: 'Music Bingo', date: '2026-07-10', time: '19:00' } },
    })
    expect(event?.certain).toBe(true)
    expect(describeFeedbackVisit(event!)).toEqual({ when: 'Fri, 10 Jul 2026, 19:00', detail: 'Party of 2, Music Bingo' })

    const party = mapFeedbackVisit({
      booking_match: 'link',
      private_booking: { event_date: '2026-07-11', start_time: '18:00:00', guest_count: null },
    })
    expect(describeFeedbackVisit(party!)).toEqual({ when: 'Sat, 11 Jul 2026, 18:00', detail: 'Private booking' })
  })

  it('has no visit when the booking is unknown or has been deleted', () => {
    expect(mapFeedbackVisit({ booking_match: null })).toBeNull()
    expect(mapFeedbackVisit({ booking_match: 'link', table_booking: null })).toBeNull()
  })
})

describe('who booked, for the staff inbox', () => {
  it('reads the customer behind each kind of booking', () => {
    expect(FEEDBACK_BOOKER_SELECT).toContain('table_bookings_customer_id_fkey')
    expect(FEEDBACK_BOOKER_SELECT).toContain('bookings_customer_id_fkey')
    expect(FEEDBACK_BOOKER_SELECT).toContain('private_bookings_customer_id_fkey')
    expect(mapFeedbackBooker({
      booker_table: { customer: { first_name: 'Pat', last_name: 'Taylor', mobile_number: '+447700900123', email: 'pat@example.com' } },
    })).toEqual({ name: 'Pat Taylor', mobile: '+447700900123', email: 'pat@example.com' })
    expect(mapFeedbackBooker({
      booker_event: [{ customer: [{ first_name: 'Sam', last_name: null, mobile_number: null, email: ' ' }] }],
    })).toEqual({ name: 'Sam', mobile: null, email: null })
  })

  it('is empty when there is no booking or nothing to show', () => {
    expect(mapFeedbackBooker({})).toBeNull()
    expect(mapFeedbackBooker({ booker_table: null })).toBeNull()
    expect(mapFeedbackBooker({
      booker_private: { customer: { first_name: ' ', last_name: null, mobile_number: null, email: null } },
    })).toBeNull()
  })
})

