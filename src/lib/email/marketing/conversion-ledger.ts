/**
 * Typed conversion ledger for marketing reporting (Email 2027 brief, A05).
 *
 * Two stores hold facts that a campaign report reads:
 *
 *   - `analytics_events`: one row per thing that happened to a customer. Some rows are bookings
 *     (`table_booking_created`, `event_booking_created`, `private_booking_confirmed`), one is an
 *     enquiry (`private_booking_enquiry_created`), and many are neither (deposit started,
 *     payment failed, review texts). The old booking reader counted EVERY row carrying the UTM
 *     tag, whatever its type.
 *   - `marketing_conversions`: enquiries posted by the website (`christmas_enquiry`,
 *     `private_booking_enquiry`, `contact_form`, `other`) and, since 2 November 2026, a
 *     `table_booking` row written by `recordTableBookingMarketingConversion`. The old enquiry
 *     reader counted EVERY row, so a table booking showed up as an enquiry, and the same
 *     booking was also counted again from `analytics_events`.
 *
 * This module turns raw rows from both stores into typed facts keyed by (object type, id), so:
 *
 *   - a booking counts only when it has a recognised booking type AND the booking's own id;
 *   - an enquiry counts only when it has a recognised enquiry type AND an id;
 *   - the same booking written to both stores, or written twice, counts once;
 *   - bookings and enquiries are never summed into one "conversions" figure;
 *   - covers are reported separately from bookings, and a cancelled booking drops out of the
 *     active count while staying in the original count.
 *
 * Pure: no database access. `attribution.ts` reads the rows and the booking states and passes
 * them in, so every rule here is unit-tested without a client.
 */

/** The kinds of booking a campaign can be credited with, named after the record they point at. */
export type ConversionBookingObject = 'table_booking' | 'event_booking' | 'private_booking'

/**
 * The kinds of enquiry. A private-hire enquiry is a `private_bookings` row in draft, so it keys
 * on that id; the other forms produce only an email and key on the conversion row itself.
 */
export type ConversionEnquiryObject = 'private_booking_enquiry' | 'christmas_enquiry' | 'contact_form'

/** `analytics_events.event_type` values that are a booking, and which id column names it. */
const ANALYTICS_BOOKING_TYPES: Record<string, ConversionBookingObject> = {
  table_booking_created: 'table_booking',
  event_booking_created: 'event_booking',
  private_booking_confirmed: 'private_booking',
}

/** `analytics_events.event_type` values that are an enquiry. */
const ANALYTICS_ENQUIRY_TYPES: Record<string, ConversionEnquiryObject> = {
  private_booking_enquiry_created: 'private_booking_enquiry',
}

/**
 * Every `analytics_events.event_type` the ledger recognises. Readers filter on this list so a
 * deposit, payment or review row carrying the campaign tag is never even fetched.
 */
export const RECOGNISED_ANALYTICS_EVENT_TYPES: readonly string[] = [
  ...Object.keys(ANALYTICS_BOOKING_TYPES),
  ...Object.keys(ANALYTICS_ENQUIRY_TYPES),
]

const CONVERSION_ENQUIRY_TYPES: ReadonlySet<string> = new Set<ConversionEnquiryObject>([
  'christmas_enquiry',
  'private_booking_enquiry',
  'contact_form',
])

/** Booking states that mean the booking is no longer going ahead. A no-show still happened. */
const INACTIVE_BOOKING_STATUSES: ReadonlySet<string> = new Set(['cancelled', 'expired'])

/**
 * Keys an event might carry the booking's value under, in the order we trust them. A deposit
 * is deliberately absent: it is a payment taken, may be refunded, and is not the booking value.
 */
const CONVERSION_VALUE_KEYS = ['value', 'amount', 'total_amount'] as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface AnalyticsConversionRow {
  event_type: string | null
  table_booking_id: string | null
  event_booking_id: string | null
  private_booking_id: string | null
  created_at: string | null
  metadata: Record<string, unknown> | null
}

export interface MarketingConversionRow {
  id: string
  conversion_type: string | null
  occurred_at: string | null
  party_size: number | null
  metadata: Record<string, unknown> | null
}

/** The current state of a booking, read from its own table. */
export interface BookingState {
  status: string | null
  /** Covers booked: party size, seats or guest count. Null when the record does not say. */
  covers: number | null
}

export interface BookingFact {
  kind: 'booking'
  object: ConversionBookingObject
  id: string
  at: string | null
  value: number | null
}

export interface EnquiryFact {
  kind: 'enquiry'
  object: ConversionEnquiryObject
  id: string
  at: string | null
}

export type ConversionFact = BookingFact | EnquiryFact

export interface ClassifiedConversions {
  bookings: Map<string, BookingFact>
  enquiries: Map<string, EnquiryFact>
  /**
   * Rows that carried the campaign's tag but could not be typed: an `other` conversion, or a
   * booking event without its booking id. Reported so a gap is visible, never counted.
   */
  unclassified: number
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function readValue(metadata: Record<string, unknown> | null): number | null {
  if (!metadata) return null
  for (const key of CONVERSION_VALUE_KEYS) {
    const raw = metadata[key]
    const parsed =
      typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function bookingKey(object: ConversionBookingObject, id: string): string {
  return `${object}:${id.toLowerCase()}`
}

function enquiryKey(object: ConversionEnquiryObject, id: string): string {
  return `${object}:${id.toLowerCase()}`
}

/** The booking an analytics row names, or null when it is not a booking with an id. */
function analyticsBooking(row: AnalyticsConversionRow): { object: ConversionBookingObject; id: string } | null {
  const object = row.event_type ? ANALYTICS_BOOKING_TYPES[row.event_type] : undefined
  if (!object) return null

  if (object === 'table_booking') {
    // A table reserved alongside an event booking is the same visit as the event booking.
    const linkedEvent = text(row.metadata?.linked_event_booking_id)
    if (linkedEvent) return { object: 'event_booking', id: linkedEvent }
    const id = text(row.table_booking_id)
    return id ? { object, id } : null
  }
  if (object === 'event_booking') {
    const id = text(row.event_booking_id)
    return id ? { object, id } : null
  }
  const id = text(row.private_booking_id)
  return id ? { object, id } : null
}

/** The booking or enquiry a `marketing_conversions` row names, or null when it cannot be typed. */
function conversionFact(row: MarketingConversionRow): ConversionFact | null {
  const type = row.conversion_type ?? ''

  if (type === 'table_booking') {
    const id = text(row.metadata?.table_booking_id)
    return id ? { kind: 'booking', object: 'table_booking', id, at: row.occurred_at, value: null } : null
  }

  if (!CONVERSION_ENQUIRY_TYPES.has(type)) return null
  const object = type as ConversionEnquiryObject

  // A private-hire enquiry that names its draft booking keys on it, so the same enquiry seen
  // through analytics_events is the same fact. Any other enquiry keys on a stable id the
  // website sent, or on the conversion row's own id: one form submission, one row.
  const businessId =
    object === 'private_booking_enquiry'
      ? text(row.metadata?.private_booking_id) ?? text(row.metadata?.enquiry_id)
      : text(row.metadata?.enquiry_id)
  const id = businessId ?? text(row.id)
  return id ? { kind: 'enquiry', object, id, at: row.occurred_at } : null
}

function laterOf(a: string | null, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  return a > b ? a : b
}

function addBooking(out: ClassifiedConversions, fact: BookingFact): void {
  const key = bookingKey(fact.object, fact.id)
  const existing = out.bookings.get(key)
  if (!existing) {
    out.bookings.set(key, fact)
    return
  }
  // The first moment the booking was seen is when it was made; a repeat write is not a new one.
  existing.at = existing.at && fact.at ? (fact.at < existing.at ? fact.at : existing.at) : existing.at ?? fact.at
  existing.value = existing.value ?? fact.value
}

function addEnquiry(out: ClassifiedConversions, fact: EnquiryFact): void {
  const key = enquiryKey(fact.object, fact.id)
  if (!out.enquiries.has(key)) out.enquiries.set(key, fact)
}

/** Type and deduplicate rows from both stores. Order of the input never changes the result. */
export function classifyConversions(
  analyticsRows: AnalyticsConversionRow[],
  conversionRows: MarketingConversionRow[],
): ClassifiedConversions {
  const out: ClassifiedConversions = { bookings: new Map(), enquiries: new Map(), unclassified: 0 }

  for (const row of analyticsRows) {
    const booking = analyticsBooking(row)
    if (booking) {
      addBooking(out, { kind: 'booking', ...booking, at: row.created_at, value: readValue(row.metadata) })
      continue
    }

    const enquiryObject = row.event_type ? ANALYTICS_ENQUIRY_TYPES[row.event_type] : undefined
    if (enquiryObject) {
      const id = text(row.private_booking_id)
      if (id) addEnquiry(out, { kind: 'enquiry', object: enquiryObject, id, at: row.created_at })
      else out.unclassified += 1
      continue
    }

    // A booking type without its id is a gap worth showing; any other event type (deposit,
    // payment, review) is simply not a conversion and is not a gap.
    if (row.event_type && ANALYTICS_BOOKING_TYPES[row.event_type]) out.unclassified += 1
  }

  for (const row of conversionRows) {
    const fact = conversionFact(row)
    if (!fact) {
      out.unclassified += 1
      continue
    }
    if (fact.kind === 'booking') addBooking(out, fact)
    else addEnquiry(out, fact)
  }

  return out
}

/** Booking ids to look up, grouped by the table each lives in. Only UUIDs are worth a query. */
export function bookingIdsByObject(classified: ClassifiedConversions): Record<ConversionBookingObject, string[]> {
  const out: Record<ConversionBookingObject, string[]> = { table_booking: [], event_booking: [], private_booking: [] }
  for (const fact of classified.bookings.values()) {
    if (UUID.test(fact.id)) out[fact.object].push(fact.id)
  }
  return out
}

/** Where a figure could not be read. The page shows these as unavailable rather than zero. */
export type ConversionSource = 'marketing_conversions' | 'booking_states'

export interface ConversionReport {
  /** Distinct bookings ever credited, including any since cancelled. */
  bookings: number
  /** Bookings still going ahead. Null when their current state could not be read. */
  activeBookings: number | null
  /** Covers on the active bookings. Null when any of them does not say, or states are unread. */
  bookedCovers: number | null
  /**
   * Covers who actually attended. Always null for now: attendance is not linked to campaigns
   * yet, and a booking is not a visit. Present so nothing downstream invents a figure.
   */
  attendedCovers: null
  /** Distinct enquiries. Null when the enquiry store could not be read. */
  enquiries: number | null
  /** Rows that carried the tag but could not be typed (see `ClassifiedConversions`). */
  unclassified: number
  /** Money on the active bookings, or null when none of them carried an amount. */
  value: number | null
  lastAt: string | null
  /** Sources that could not be read, so the figures that depend on them are null. */
  unavailable: ConversionSource[]
}

export interface BuildReportOptions {
  /** Current states, keyed by `bookingKey`. Null when the lookup failed. */
  states: Map<string, BookingState> | null
  /** True when `marketing_conversions` could not be read. */
  enquiriesUnavailable?: boolean
}

export function buildConversionReport(classified: ClassifiedConversions, options: BuildReportOptions): ConversionReport {
  const unavailable: ConversionSource[] = []
  if (options.enquiriesUnavailable) unavailable.push('marketing_conversions')
  if (options.states === null) unavailable.push('booking_states')

  let active = 0
  let covers = 0
  let coversKnown = true
  let value = 0
  let sawValue = false
  let lastAt: string | null = null

  for (const [key, fact] of classified.bookings) {
    lastAt = laterOf(lastAt, fact.at)
    if (options.states === null) continue

    const state = options.states.get(key)
    // A booking whose record cannot be found is not counted as going ahead.
    if (!state || (state.status && INACTIVE_BOOKING_STATUSES.has(state.status))) continue

    active += 1
    if (state.covers === null) coversKnown = false
    else covers += state.covers
    if (fact.value !== null) {
      value += fact.value
      sawValue = true
    }
  }

  for (const fact of classified.enquiries.values()) lastAt = laterOf(lastAt, fact.at)

  const statesKnown = options.states !== null
  return {
    bookings: classified.bookings.size,
    activeBookings: statesKnown ? active : null,
    bookedCovers: statesKnown && coversKnown ? covers : null,
    attendedCovers: null,
    enquiries: options.enquiriesUnavailable ? null : classified.enquiries.size,
    unclassified: classified.unclassified,
    // Rounded to pennies because summing floats produces the classic 0.30000000000000004.
    value: statesKnown && sawValue ? Math.round(value * 100) / 100 : null,
    lastAt,
    unavailable,
  }
}

export const EMPTY_CONVERSION_REPORT: ConversionReport = {
  bookings: 0,
  activeBookings: 0,
  bookedCovers: 0,
  attendedCovers: null,
  enquiries: 0,
  unclassified: 0,
  value: null,
  lastAt: null,
  unavailable: [],
}

/** The figures a campaign or contact page shows, from a report. */
export function toCampaignConversions(report: ConversionReport): {
  bookings: number
  activeBookings: number | null
  bookedCovers: number | null
  enquiries: number | null
  unclassified: number
  unavailable: ConversionSource[]
} {
  return {
    bookings: report.bookings,
    activeBookings: report.activeBookings,
    bookedCovers: report.bookedCovers,
    enquiries: report.enquiries,
    unclassified: report.unclassified,
    unavailable: [...report.unavailable],
  }
}

/**
 * "3" when every booking is still going ahead, "3, 2 active" when some were cancelled, and
 * "3, active unknown" when their states could not be read.
 */
export function formatBookingCount(conversions: { bookings: number; activeBookings: number | null }): string {
  if (conversions.activeBookings === null) return conversions.bookings === 0 ? '0' : `${conversions.bookings}, active unknown`
  if (conversions.activeBookings === conversions.bookings) return String(conversions.bookings)
  return `${conversions.bookings}, ${conversions.activeBookings} active`
}

/** An enquiry figure, or "Unavailable" when the enquiry store could not be read. */
export function formatEnquiryCount(enquiries: number | null): string {
  return enquiries === null ? 'Unavailable' : String(enquiries)
}
