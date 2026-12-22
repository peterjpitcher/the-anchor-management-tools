import { DEFAULT_CHRISTMAS_STAFF_PARTY_LIMIT, isChristmasBookingType } from './christmas'

/**
 * The table booking party limit's default (owner decision D30, BK-146): what the booking functions
 * fall back to when the `table_booking_max_party_online` setting is missing. Client-safe, so the
 * staff screens and `party-limit.ts` share one number.
 */
export const DEFAULT_TABLE_BOOKING_PARTY_LIMIT = 20

/**
 * The broad typo guard a staff screen uses when changing a booking's size. Front of House used to
 * allow up to 50, so that is the floor; nothing here is the real limit. The server
 * (party-size-change.ts) checks the live setting, and only on an increase, so a booking already
 * above the limit can always be reduced.
 */
export const STAFF_PARTY_SIZE_TYPO_GUARD = 50

/**
 * The largest party size a staff screen offers when changing a booking's size: the biggest of the
 * typo guard (50), the staff Christmas limit for a Christmas booking (60), the booking's current
 * size (so a booking of 30 can still be edited down), and the configured limit when the screen has
 * it. One rule for Front of House and the booking page. The server stays the authority.
 */
export function staffPartySizeInputMax(
  bookingType: string | null | undefined,
  options: { currentPartySize?: number | null; configuredLimit?: number | null } = {}
): number {
  const candidates = [STAFF_PARTY_SIZE_TYPO_GUARD]
  if (isChristmasBookingType(bookingType)) candidates.push(DEFAULT_CHRISTMAS_STAFF_PARTY_LIMIT)
  for (const extra of [options.currentPartySize, options.configuredLimit]) {
    if (typeof extra === 'number' && Number.isInteger(extra) && extra > 0) candidates.push(extra)
  }
  return Math.max(...candidates)
}

/** A typed party size checked against that rule, with the sentence to show when it fails. */
export function parseStaffPartySizeInput(
  raw: string | number,
  bookingType: string | null | undefined,
  options: { currentPartySize?: number | null; configuredLimit?: number | null } = {}
): { ok: true; value: number } | { ok: false; message: string } {
  const max = staffPartySizeInputMax(bookingType, options)
  const value = typeof raw === 'number' ? raw : Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value < 1 || value > max) {
    return { ok: false, message: `Enter a party size between 1 and ${max}.` }
  }
  return { ok: true, value }
}
