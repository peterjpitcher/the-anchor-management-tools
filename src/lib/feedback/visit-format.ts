import { formatDateInLondon } from '@/lib/dateUtils'

/**
 * How the visit behind a piece of feedback is read from the database and worded for staff. Kept
 * apart from `visit.ts`, which hashes tokens and so is server only: the feedback inbox uses this
 * in the browser.
 */

export interface FeedbackVisit {
  kind: 'table' | 'event' | 'private'
  /** YYYY-MM-DD, the London date of the visit. */
  date: string | null
  /** HH:mm, London time. */
  time: string | null
  partySize: number | null
  tables: string[]
  eventName: string | null
  /** False when the booking was worked out from timing rather than from the guest's own link. */
  certain: boolean
}

type Embedded<T> = T | T[] | null | undefined

export interface FeedbackVisitRow {
  booking_match?: string | null
  table_booking?: Embedded<{
    booking_date: string | null
    booking_time: string | null
    party_size: number | null
    assignments?: Array<{ table: Embedded<{ name: string | null; table_number: string | null }> }> | null
  }>
  event_booking?: Embedded<{
    seats: number | null
    event: Embedded<{ name: string | null; date: string | null; time: string | null }>
  }>
  private_booking?: Embedded<{
    event_date: string | null
    start_time: string | null
    guest_count: number | null
  }>
}

function one<T>(value: Embedded<T>): T | null {
  if (Array.isArray(value)) return value[0] ?? null
  return value ?? null
}

function clock(value: string | null | undefined): string | null {
  return value && /^\d{2}:\d{2}/.test(value) ? value.slice(0, 5) : null
}

export function mapFeedbackVisit(row: FeedbackVisitRow): FeedbackVisit | null {
  const certain = row.booking_match !== 'likely'

  const table = one(row.table_booking)
  if (table) {
    const tables = (table.assignments ?? [])
      .map((assignment) => one(assignment.table))
      .map((entry) => entry?.name?.trim() || entry?.table_number?.trim() || '')
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b, 'en-GB', { numeric: true }))
    return {
      kind: 'table',
      date: table.booking_date,
      time: clock(table.booking_time),
      partySize: table.party_size,
      tables: [...new Set(tables)],
      eventName: null,
      certain,
    }
  }

  const eventBooking = one(row.event_booking)
  if (eventBooking) {
    const event = one(eventBooking.event)
    return {
      kind: 'event',
      date: event?.date ?? null,
      time: clock(event?.time),
      partySize: eventBooking.seats,
      tables: [],
      eventName: event?.name ?? null,
      certain,
    }
  }

  const privateBooking = one(row.private_booking)
  if (privateBooking) {
    return {
      kind: 'private',
      date: privateBooking.event_date,
      time: clock(privateBooking.start_time),
      partySize: privateBooking.guest_count,
      tables: [],
      // Staff type the occasion by hand and it can name the guest ("Sam's 40th"), so it is left out.
      eventName: null,
      certain,
    }
  }

  return null
}

/** "Mon, 14 Dec 2026, 12:30", then the party, table or event on the second line. */
export function describeFeedbackVisit(visit: FeedbackVisit): { when: string; detail: string } {
  const day = visit.date
    ? formatDateInLondon(`${visit.date}T12:00:00Z`, {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
    : 'Date not recorded'
  const what = visit.kind === 'private'
    ? ['Private booking']
    : visit.kind === 'event'
      ? [visit.eventName ?? 'Event']
      : [visit.tables.length > 0 ? visit.tables.join(', ') : 'No table recorded']
  const detail = [
    visit.partySize ? `Party of ${visit.partySize}` : null,
    ...what,
  ].filter(Boolean).join(', ')

  return { when: visit.time ? `${day}, ${visit.time}` : day, detail }
}

type BookerCustomer = Embedded<{
  first_name: string | null
  last_name: string | null
  mobile_number: string | null
  email: string | null
}>

export interface FeedbackBookerRow {
  booker_table?: Embedded<{ customer: BookerCustomer }>
  booker_event?: Embedded<{ customer: BookerCustomer }>
  booker_private?: Embedded<{ customer: BookerCustomer }>
}

/** The guest who made the booking. Staff inbox only (see `FEEDBACK_BOOKER_SELECT`). */
export interface FeedbackBooker {
  name: string | null
  mobile: string | null
  email: string | null
}

export function mapFeedbackBooker(row: FeedbackBookerRow): FeedbackBooker | null {
  const holder = one(row.booker_table) ?? one(row.booker_event) ?? one(row.booker_private)
  const customer = holder ? one(holder.customer) : null
  if (!customer) return null
  const name = [customer.first_name, customer.last_name].map((part) => part?.trim()).filter(Boolean).join(' ')
  const booker = {
    name: name || null,
    mobile: customer.mobile_number?.trim() || null,
    email: customer.email?.trim() || null,
  }
  return booker.name || booker.mobile || booker.email ? booker : null
}
