import { DEFAULT_CHRISTMAS_STAFF_PARTY_LIMIT, isChristmasBookingType } from './christmas'

/**
 * The table booking party limit's default (owner decision D30, BK-146): what the booking functions
 * fall back to when the `table_booking_max_party_online` setting is missing. Client-safe, so the
 * staff screens and `party-limit.ts` share one number.
 */
export const DEFAULT_TABLE_BOOKING_PARTY_LIMIT = 20

/**
 * The largest party size a staff screen offers when changing a booking's size: the ordinary limit,
 * or the staff Christmas limit for a Christmas booking. One rule for Front of House and the booking
 * page (they said 50 and 20). The server still checks the live setting on every change.
 */
export function staffPartySizeInputMax(bookingType: string | null | undefined): number {
  return isChristmasBookingType(bookingType) ? DEFAULT_CHRISTMAS_STAFF_PARTY_LIMIT : DEFAULT_TABLE_BOOKING_PARTY_LIMIT
}

/** A typed party size checked against that rule, with the sentence to show when it fails. */
export function parseStaffPartySizeInput(
  raw: string | number,
  bookingType: string | null | undefined
): { ok: true; value: number } | { ok: false; message: string } {
  const max = staffPartySizeInputMax(bookingType)
  const value = typeof raw === 'number' ? raw : Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value < 1 || value > max) {
    return { ok: false, message: `Enter a party size between 1 and ${max}.` }
  }
  return { ok: true, value }
}
