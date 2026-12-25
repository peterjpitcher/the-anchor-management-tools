/**
 * Which table bookings back of house counts, and how it adds up their covers. Shared by the BOH
 * screen's figures and GET /api/widget/bookings-today, so the two cannot disagree. No server
 * imports: the BOH screen is a client component.
 */

export type BohCountedBooking = {
  status?: string | null
  visual_status?: string | null
  party_size?: number | null
}

/** A no-show or a cancellation: listed by back of house, but never counted in covers. */
export function isLostBooking(booking: BohCountedBooking): boolean {
  const status = (booking.visual_status || booking.status || '').toLowerCase()
  return status === 'no_show' || status === 'cancelled'
}

/** Party sizes added up. Pass bookings that are not lost. */
export function sumCovers(bookings: BohCountedBooking[]): number {
  return bookings.reduce((sum, booking) => sum + Math.max(0, Number(booking.party_size || 0)), 0)
}
