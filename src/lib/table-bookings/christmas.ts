/**
 * Christmas table-booking constants and helpers.
 *
 * Christmas is a distinct `table_booking_type` (alongside `regular` and
 * `sunday_lunch`). The database function `create_table_booking_v05` accepts
 * `p_booking_purpose = 'christmas'`, stamps `booking_type = 'christmas'` and
 * then maps the purpose internally to `'food'`, so `booking_purpose` on the
 * stored row is `'food'` and the Christmas signal lives in `booking_type`.
 *
 * Business rules (owner-confirmed):
 *   - Service window 10 November to 20 December 2026 inclusive.
 *   - Minimum 4 guests on every day of the window (lowered from 6 on 6 September 2026).
 *   - Online, a sit-down Christmas dinner is for up to 26 guests (setting
 *     table_booking_max_party_christmas_online, owner decision of 10 November 2026); a bigger
 *     group calls us. Staff can book up to 60 (christmas_staff_max_party), and a party of 27 or
 *     more sits across tables that are not joined. Ordinary table bookings stay at 20.
 *   - A deposit of GBP 10 per person is ALWAYS taken, at any party size.
 *   - At least the period's min_notice_hours of notice online (192 hours, 8 days, owner decision
 *     of 6 November 2026), unless staff override the cut-off. The database falls back to 24 hours
 *     only when no Christmas period applies.
 *
 * The party-size minimum, both ceilings and the notice rule are enforced in the
 * database. The service window is NOT enforced
 * anywhere yet: nothing currently stops a Christmas booking being taken for a
 * date outside 10 November to 20 December 2026. Whoever adds the customer-
 * facing Christmas form must restrict the date picker, or the window needs
 * adding to the database function.
 *
 * This module only carries the values the UI needs to show and the type helpers
 * the application layer needs to route deposits correctly.
 */

import { GUEST_CONTACT } from '@/lib/guest-contact'

export const CHRISTMAS_BOOKING_TYPE = 'christmas'

/**
 * What a Christmas organiser reads in place of "choose everyone's food" when the food deadline
 * has already passed by the time their deposit lands. A booking taken with exactly the minimum
 * notice for the food link has a cutoff a few hours later, and the deposit hold lasts 24 hours,
 * so the deposit can arrive after the form has locked.
 */
export const CHRISTMAS_FOOD_DEADLINE_PASSED_LINE =
  `The deadline to choose food online has passed for this booking. Call us on ${GUEST_CONTACT.phoneDisplay} and we'll take everyone's choices with you.`

/**
 * True when the food deadline (an ISO instant, from getPreorderCutoff) is at or before `now`.
 * An unknown or unreadable deadline answers false, so the message keeps its usual wording.
 */
export function isChristmasFoodDeadlinePassed(closesAtIso: string | null | undefined, now: Date = new Date()): boolean {
  if (!closesAtIso) return false
  const closesAt = Date.parse(closesAtIso)
  return Number.isFinite(closesAt) && closesAt <= now.getTime()
}

/**
 * Minimum party size for a Christmas booking. The database enforces it in three places: the
 * gates in create_table_booking_core_v06 and create_table_booking_v05, and the christmas-2026
 * booking period's min_party_size. christmas-minimum.test.ts holds all three to this value.
 */
export const CHRISTMAS_MIN_PARTY_SIZE = 4

/**
 * The largest sit-down Christmas dinner a guest can book online, or grow their own booking to, when
 * the setting `table_booking_max_party_christmas_online` cannot be read; the booking functions use
 * the same default. Read the setting with readChristmasOnlinePartyLimit (party-limit.ts) wherever
 * the server can; this number is for client screens and fallbacks.
 */
export const DEFAULT_CHRISTMAS_ONLINE_PARTY_LIMIT = 26

/**
 * The largest Christmas party staff may book in the management app when the setting
 * `christmas_staff_max_party` cannot be read; create_table_booking_staff_v06 uses the same default.
 */
export const DEFAULT_CHRISTMAS_STAFF_PARTY_LIMIT = 60

/**
 * True when a stored booking row (or an RPC result) is a Christmas booking.
 * Accepts the raw `booking_type` value, which may be null on partial selects.
 */
export function isChristmasBookingType(bookingType: string | null | undefined): boolean {
  return bookingType === CHRISTMAS_BOOKING_TYPE
}

/**
 * "2 x 3 courses, 1 x 1 course": how many guests are on each Christmas tier, for staff screens and
 * the kitchen sheet. Empty when the booking recorded no tiers.
 */
export function formatChristmasCourseTally(counts?: readonly number[] | null): string {
  if (!counts?.length) return ''
  return [3, 2, 1]
    .map((course) => {
      const guests = counts.filter((count) => Number(count) === course).length
      return guests ? `${guests} x ${course} course${course === 1 ? '' : 's'}` : null
    })
    .filter(Boolean)
    .join(', ')
}

/**
 * "12 seats, 9 Christmas dinners": a Christmas booking where some seats are on the normal menu.
 * Empty when either number is missing.
 */
export function formatChristmasSeatsAndDiners(
  seats: number | null | undefined,
  diners: number | null | undefined
): string {
  const seatCount = Math.trunc(Number(seats))
  const dinerCount = Math.trunc(Number(diners))
  if (!Number.isFinite(seatCount) || seatCount < 1 || !Number.isFinite(dinerCount) || dinerCount < 1) return ''
  return `${seatCount} seat${seatCount === 1 ? '' : 's'}, ${dinerCount} Christmas dinner${dinerCount === 1 ? '' : 's'}`
}

/** " 9 of you are having Christmas dinner." for a table with more seats than Christmas dinners, else "". */
export function christmasDinersSentence(partySize: number, diners: number | null | undefined): string {
  const count = Number(diners)
  if (!Number.isInteger(count) || count < 1 || count >= partySize) return ''
  return ` ${count} of you ${count === 1 ? 'is' : 'are'} having Christmas dinner.`
}

/**
 * True when a create-booking request purpose asks for a Christmas booking.
 * The public and FOH APIs both accept `'christmas'` as a booking purpose.
 */
export function isChristmasPurpose(purpose: string | null | undefined): boolean {
  return purpose === CHRISTMAS_BOOKING_TYPE
}

/**
 * The value that ends up in the `booking_purpose` column for a given request
 * purpose. Christmas maps to `'food'` (kitchen hours, duration and pacing all
 * behave exactly as for a food booking); everything else passes through.
 */
export function toStoredBookingPurpose<T extends string>(
  purpose: T,
): Exclude<T, typeof CHRISTMAS_BOOKING_TYPE> | 'food' {
  return isChristmasPurpose(purpose)
    ? 'food'
    : (purpose as Exclude<T, typeof CHRISTMAS_BOOKING_TYPE>)
}

/**
 * The `booking_type` a given request purpose produces.
 */
export function toBookingType(purpose: string): 'christmas' | 'regular' {
  return isChristmasPurpose(purpose) ? CHRISTMAS_BOOKING_TYPE : 'regular'
}

/**
 * The database raises customer-appropriate exceptions for Christmas rule
 * breaches (party size below the minimum, insufficient notice). Those messages
 * are safe to show verbatim, so surface them rather than a generic 500.
 * Returns the message when the error is one of ours, otherwise null.
 */
export function extractChristmasRuleErrorMessage(
  error: { message?: string | null } | null | undefined,
): string | null {
  const message = error?.message?.trim()
  if (!message) return null
  return message.startsWith('Christmas bookings ') ? message : null
}
