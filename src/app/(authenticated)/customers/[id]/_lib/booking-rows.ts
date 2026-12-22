import {
  eventBookingReference,
  eventBookingSeatsCounted,
  eventBookingStatus,
  privateBookingCountsTowardValue,
  splitEventTableBookings,
} from '@/lib/customers/booking-history'
import { parseLondonDateTimeLocalToIso } from '@/lib/dateUtils'
import { formatLabel, formatLondonDateTime } from './format'
import type {
  BookingInsights,
  BookingSource,
  CategoryPreference,
  UnifiedBookingRow,
} from './types'

/**
 * Turns the customer's four kinds of booking into the one list the profile shows, and works out
 * the Guest Profile Insights from it. Pure functions, so the rules have tests and the page can
 * run them on the server.
 */

export interface CustomerTableBooking {
  id: string
  bookingReference: string | null
  bookingDate: string | null
  bookingTime: string | null
  startDatetime: string | null
  partySize: number | null
  bookingType: string | null
  bookingPurpose: string | null
  status: string | null
  source: string | null
  createdAt: string | null
  highChairCount: number | null
  isOutsideSeating: boolean | null
  /** Set when this table was booked as part of an event booking (BK-092). */
  eventBookingId: string | null
  tableNames: string[]
}

export interface CustomerEventBooking {
  id: string
  eventId: string | null
  status: string | null
  seats: number | null
  isReminderOnly: boolean | null
  createdAt: string | null
  event: {
    id: string
    name: string
    date: string | null
    time: string | null
    eventStatus: string | null
    categoryName: string | null
  } | null
}

export interface CustomerPrivateBooking {
  id: string
  eventDate: string | null
  startTime: string | null
  status: string | null
  eventType: string | null
  guestCount: number | null
  // totalAmount is the legacy NET total; calculatedTotal is NET, grossTotal is VAT-inclusive.
  // Customer-facing values must prefer grossTotal (stored prices are net).
  totalAmount: number | null
  calculatedTotal: number | null
  grossTotal: number | null
  source: string | null
  createdAt: string | null
}

export interface CustomerParkingBooking {
  id: string
  reference: string | null
  startAt: string | null
  endAt: string | null
  status: string | null
  paymentStatus: string | null
  vehicleRegistration: string | null
  createdAt: string | null
}

export interface CustomerBookings {
  table: CustomerTableBooking[]
  event: CustomerEventBooking[]
  private: CustomerPrivateBooking[]
  parking: CustomerParkingBooking[]
}

// Stored dates and times are London wall time with no zone. This runs on the server (UTC), so
// they must be read as London explicitly, or a 19:00 booking shows as 20:00 in summer.
function toDateTimeIso(date: string | null | undefined, time: string | null | undefined): string | null {
  if (!date) return null
  return parseLondonDateTimeLocalToIso(time ? `${date}T${time}` : `${date}T00:00:00`)
}

function toTimestamp(value: string | null | undefined): number {
  if (!value) return 0
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : 0
}

function formatDateTimeWithFallback(
  isoValue: string | null | undefined,
  fallbackDate?: string | null,
  fallbackTime?: string | null
): string {
  if (isoValue) return formatLondonDateTime(isoValue)
  if (fallbackDate || fallbackTime) {
    return [fallbackDate || 'Unknown date', fallbackTime || 'Unknown time'].join(' ')
  }
  return 'Unknown time'
}

function privateBookingValue(booking: CustomerPrivateBooking): number | null {
  return booking.grossTotal ?? booking.calculatedTotal ?? booking.totalAmount ?? null
}

export function buildUnifiedBookings(bookings: CustomerBookings): UnifiedBookingRow[] {
  const rows: UnifiedBookingRow[] = []
  // A table booked as part of an event booking is shown on the event's row, not again (BK-092).
  const { standalone, byEventBooking } = splitEventTableBookings(
    bookings.table.map((booking) => ({ ...booking, event_booking_id: booking.eventBookingId })),
    new Set(bookings.event.map((booking) => booking.id))
  )

  for (const booking of standalone) {
    const bookingDatetime = booking.startDatetime || toDateTimeIso(booking.bookingDate, booking.bookingTime)
    rows.push({
      key: `table-${booking.id}`,
      id: booking.id,
      source: 'table',
      sourceLabel: 'Table',
      title: formatLabel(booking.bookingType, 'Table Booking'),
      reference: booking.bookingReference || booking.id.slice(0, 8).toUpperCase(),
      status: formatLabel(booking.status, 'Unknown'),
      statusKey: (booking.status || 'unknown').toLowerCase(),
      href: `/table-bookings/${booking.id}`,
      interest: formatLabel(booking.bookingPurpose || booking.bookingType, 'Dining'),
      partySize: booking.partySize ?? null,
      amount: null,
      bookingDatetime,
      bookingTimestamp: toTimestamp(bookingDatetime || booking.createdAt),
      bookingDisplay: formatDateTimeWithFallback(bookingDatetime, booking.bookingDate, booking.bookingTime),
      summary: [
        formatLabel(booking.bookingPurpose, 'No purpose set'),
        formatLabel(booking.source, 'Internal'),
        ...(booking.isOutsideSeating ? ['Outside'] : []),
        ...((booking.highChairCount ?? 0) > 0 ? [`High chair ×${booking.highChairCount}`] : []),
      ].join(' · '),
    })
  }

  for (const booking of bookings.event) {
    const bookingDatetime = toDateTimeIso(booking.event?.date, booking.event?.time)
    const reminderOnly = Boolean(booking.isReminderOnly) || (booking.seats ?? 0) <= 0
    // The booking's own status and reference, not 'Booked' and the event's id (BK-092).
    const eventStatus = eventBookingStatus(booking.status, reminderOnly)
    const tableNames = (byEventBooking.get(booking.id) ?? []).flatMap((table) => table.tableNames)
    rows.push({
      key: `event-${booking.id}`,
      id: booking.id,
      source: 'event',
      sourceLabel: 'Event',
      title: booking.event?.name || 'Event Booking',
      reference: eventBookingReference(booking.id),
      status: eventStatus.label,
      statusKey: eventStatus.key,
      href: booking.eventId ? `/events/${booking.eventId}` : null,
      interest: booking.event?.categoryName || 'Live Event',
      partySize: booking.seats ?? null,
      amount: null,
      bookingDatetime,
      bookingTimestamp: toTimestamp(bookingDatetime || booking.createdAt),
      bookingDisplay: formatDateTimeWithFallback(bookingDatetime, booking.event?.date, booking.event?.time),
      summary: [
        `${booking.seats ?? 0} seat${(booking.seats ?? 0) === 1 ? '' : 's'}`,
        tableNames.length > 0 ? `Table: ${Array.from(new Set(tableNames)).join(', ')}` : null,
        booking.event?.eventStatus ? `Event ${formatLabel(booking.event.eventStatus)}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
    })
  }

  for (const booking of bookings.private) {
    const bookingDatetime = toDateTimeIso(booking.eventDate, booking.startTime)
    rows.push({
      key: `private-${booking.id}`,
      id: booking.id,
      source: 'private',
      sourceLabel: 'Private',
      title: formatLabel(booking.eventType, 'Private Booking'),
      reference: booking.id.slice(0, 8).toUpperCase(),
      status: formatLabel(booking.status, 'Unknown'),
      statusKey: (booking.status || 'unknown').toLowerCase(),
      href: `/private-bookings/${booking.id}`,
      interest: formatLabel(booking.eventType, 'Private Event'),
      partySize: booking.guestCount ?? null,
      amount: privateBookingValue(booking),
      bookingDatetime,
      bookingTimestamp: toTimestamp(bookingDatetime || booking.createdAt),
      bookingDisplay: formatDateTimeWithFallback(bookingDatetime, booking.eventDate, booking.startTime),
      summary: [
        `${booking.guestCount ?? 0} guest${(booking.guestCount ?? 0) === 1 ? '' : 's'}`,
        booking.source ? `Source ${formatLabel(booking.source)}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
    })
  }

  for (const booking of bookings.parking) {
    rows.push({
      key: `parking-${booking.id}`,
      id: booking.id,
      source: 'parking',
      sourceLabel: 'Parking',
      title: booking.vehicleRegistration ? `Parking ${booking.vehicleRegistration}` : 'Parking Booking',
      reference: booking.reference || booking.id.slice(0, 8).toUpperCase(),
      status: booking.paymentStatus
        ? `${formatLabel(booking.status, 'Unknown')} / ${formatLabel(booking.paymentStatus)}`
        : formatLabel(booking.status, 'Unknown'),
      statusKey: (booking.status || 'unknown').toLowerCase(),
      href: null,
      interest: 'Parking',
      partySize: null,
      amount: null,
      bookingDatetime: booking.startAt,
      bookingTimestamp: toTimestamp(booking.startAt || booking.createdAt),
      bookingDisplay: formatDateTimeWithFallback(booking.startAt),
      summary: booking.endAt ? `Ends ${formatLondonDateTime(booking.endAt)}` : 'No end time',
    })
  }

  return rows.sort((a, b) => b.bookingTimestamp - a.bookingTimestamp)
}

function topEntry(counts: Map<string, number>): [string, number] | null {
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0] ?? null
}

export function computeBookingInsights(
  bookings: CustomerBookings,
  rows: UnifiedBookingRow[],
  categoryPreferences: CategoryPreference[],
  now: number = Date.now()
): BookingInsights {
  const sourceCounts: Record<BookingSource, number> = { event: 0, table: 0, private: 0, parking: 0 }
  const statusCounts = new Map<string, number>()
  const interestCounts = new Map<string, number>()
  const datedBookings = rows.filter((booking) => booking.bookingTimestamp > 0)

  for (const booking of rows) {
    sourceCounts[booking.source] += 1
    statusCounts.set(booking.status, (statusCounts.get(booking.status) || 0) + 1)
    interestCounts.set(booking.interest, (interestCounts.get(booking.interest) || 0) + 1)
  }

  const partySizes = rows
    .map((booking) => booking.partySize)
    .filter((value): value is number => typeof value === 'number' && value > 0)
  const averagePartySize =
    partySizes.length > 0 ? partySizes.reduce((sum, value) => sum + value, 0) / partySizes.length : null

  // Cancelled and expired bookings are not seats taken; they count as disrupted below (BK-092).
  const totalEventSeats = bookings.event.reduce(
    (sum, booking) =>
      sum +
      eventBookingSeatsCounted({
        seats: booking.seats,
        is_reminder_only: booking.isReminderOnly,
        status: booking.status,
      }),
    0
  )
  const reminderOnlyEvents = bookings.event.filter(
    (booking) => booking.isReminderOnly || (booking.seats ?? 0) <= 0
  ).length
  // A cancelled hire is not part of the customer's lifetime value (BK-092).
  const totalPrivateValue = bookings.private
    .filter((booking) => privateBookingCountsTowardValue(booking.status))
    .reduce((sum, booking) => sum + (privateBookingValue(booking) ?? 0), 0)

  const tablePurposeCounts = new Map<string, number>()
  for (const booking of bookings.table) {
    const key = formatLabel(booking.bookingPurpose || booking.bookingType, 'Dining')
    tablePurposeCounts.set(key, (tablePurposeCounts.get(key) || 0) + 1)
  }

  const dayFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long' })
  const bookingDayCounts = new Map<string, number>()
  for (const booking of datedBookings) {
    const day = dayFormatter.format(new Date(booking.bookingTimestamp))
    bookingDayCounts.set(day, (bookingDayCounts.get(day) || 0) + 1)
  }

  let firstBooking: UnifiedBookingRow | null = null
  let latestBooking: UnifiedBookingRow | null = null
  for (const booking of datedBookings) {
    if (!firstBooking || booking.bookingTimestamp < firstBooking.bookingTimestamp) firstBooking = booking
    if (!latestBooking || booking.bookingTimestamp > latestBooking.bookingTimestamp) latestBooking = booking
  }

  return {
    sourceCounts,
    totalBookings: rows.length,
    upcomingCount: datedBookings.filter((booking) => booking.bookingTimestamp >= now).length,
    firstBookingAt: firstBooking?.bookingDatetime ?? null,
    latestBookingAt: latestBooking?.bookingDatetime ?? null,
    averagePartySize,
    totalEventSeats,
    reminderOnlyEvents,
    totalPrivateValue,
    topCategory: categoryPreferences[0] ?? null,
    topTablePurpose: topEntry(tablePurposeCounts),
    topInterest: topEntry(interestCounts),
    preferredDay: topEntry(bookingDayCounts),
    disruptedBookings: rows.filter((booking) => /(cancel|no show|expired|failed|rejected)/i.test(booking.status))
      .length,
    statusMix: Array.from(statusCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6),
  }
}
