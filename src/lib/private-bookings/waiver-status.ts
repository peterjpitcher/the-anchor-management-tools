/**
 * The self-catering and outside food agreement ("the waiver"): one rule for whether a booking
 * needs it, used by everything that shows or acts on it.
 *
 * A booking needs the waiver when outside food is coming. There are two ways the app learns
 * that: the "Outside food" tick on the booking, and a catering package flagged as needing the
 * waiver. Until 13 October 2026 only the package counted, so a booking with the tick and no
 * package printed a contract with no waiver, showed "not required" on the booking, and told
 * staff on the event sheet that no waiver was needed. The tick now counts everywhere, and since
 * 19 December 2026 so does the package (bookingNeedsWaiver).
 *
 * Pure, with no server imports, so client components can use it.
 */

export type BookingWaiverStatus = 'not_required' | 'required' | 'sent' | 'signed' | 'overdue'

const KNOWN_STATUSES: readonly BookingWaiverStatus[] = ['not_required', 'required', 'sent', 'signed', 'overdue']

/** What the rule reads from a booking. `items` is optional: callers that have them pass them. */
export interface WaiverRuleInput {
  outside_food?: boolean | null
  waiver_status?: string | null
  items?: ReadonlyArray<{
    item_type?: string | null
    package?: { requires_waiver?: boolean | null } | null
  }> | null
}

/**
 * True when outside food is coming, from either input: the "Outside food" tick, or a catering
 * package flagged requires_waiver. The contract's annex (bookingRequiresWaiverAnnex) starts from
 * this same rule. Until 19 December 2026 the status and chasing read only the tick, so a booking
 * whose package needed the waiver, with the tick never set, printed the annex but was never
 * chased for it.
 */
export function bookingNeedsWaiver(booking: Pick<WaiverRuleInput, 'outside_food' | 'items'>): boolean {
  if (booking.outside_food === true) return true
  return (booking.items ?? []).some(
    (item) => item.item_type === 'catering' && item.package?.requires_waiver === true,
  )
}

/**
 * The waiver status to show and act on. The stored `waiver_status` wins once it says anything
 * other than "not required"; a booking that needs the waiver (bookingNeedsWaiver) with a stored
 * "not required" is out of date, and reads as "required".
 */
export function effectiveWaiverStatus(booking: WaiverRuleInput): BookingWaiverStatus {
  const stored = KNOWN_STATUSES.includes(booking.waiver_status as BookingWaiverStatus)
    ? (booking.waiver_status as BookingWaiverStatus)
    : 'not_required'
  if (stored === 'not_required' && bookingNeedsWaiver(booking)) return 'required'
  return stored
}

/** True while the waiver is owed and not yet signed. */
export function waiverIsOutstanding(booking: WaiverRuleInput): boolean {
  const status = effectiveWaiverStatus(booking)
  return status === 'required' || status === 'sent' || status === 'overdue'
}
