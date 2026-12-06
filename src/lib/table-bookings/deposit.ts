/**
 * Centralised deposit helper for table bookings.
 *
 * Single source of truth for the 7+ deposit threshold and £10/person rate. Any
 * code path that decides "does this booking require a deposit" or "what amount"
 * MUST go through these helpers: duplicating the rule elsewhere is a footgun
 * (the threshold has changed three times already).
 *
 * Spec ref: docs/superpowers/specs/2026-04-28-sunday-walk-in-launch-and-wizard-overhaul-design.md
 *           §7.3 (deposit helper design), §7.4 (lock-amount design).
 *
 * The rules, in precedence order:
 *   1. A manager waiver (`depositWaived`) always wins. No deposit, any size.
 *   2. A Christmas booking (`isChristmas`, i.e. `booking_type = 'christmas'`)
 *      always takes a deposit, at ANY party size, so a Christmas party of 4
 *      owes £40, not £0.
 *   3. Otherwise a deposit is due from 7 guests upwards.
 * The per-person rate is £10 in every case.
 *
 * A Christmas booking may seat more people than are having Christmas dinner (owner requirement,
 * 26 November 2026): `christmasDiners` says how many are. The Christmas deposit is for those
 * guests only, so 6 seats with 4 Christmas dinners owe £40. The 7-or-more rule still counts
 * seats, and the larger of the two is owed, never both: 12 seats with 9 Christmas dinners owed £90
 * while the group rule began at 15, and owe £120 now that it begins at 7. Left out, every seat is
 * a diner.
 *
 * The threshold went from 10 to 15 on 2026-08-09 (a party of ten read as an ordinary family
 * Sunday, not a risk worth a payment screen) and from 15 to 7 on 2026-12-06, an owner decision
 * to stop larger groups not turning up: with 49 seats, a table of 8 that does not come is a
 * sixth of the room. The SQL side lives in `resolve_table_booking_deposit_v02`; the two are
 * pinned together by the parity test in `create-path-deposit.test.ts`, which reads the
 * migration text directly.
 *
 * BOOKINGS TAKEN BEFORE THE MOVE ARE LEFT ALONE (owner decision, 6 December 2026). Nothing goes
 * back over a booking that was taken without a deposit: the rule is applied when a booking is
 * made, and when a party grows across the line (staff-deposit-transitions.ts). A screen must
 * therefore never decide "a deposit is owed" from the party size alone; it reads what was
 * recorded on the booking (ui.ts).
 */

import { isChristmasBookingType } from './christmas';

export const LARGE_GROUP_DEPOSIT_PER_PERSON_GBP = 10;
export const LARGE_GROUP_DEPOSIT_THRESHOLD = 7;

/**
 * The group deposit's refund cutoff, in whole Europe/London calendar days before the booking date
 * (owner decision, 6 December 2026). Cancel this many days before, or more, and the whole deposit
 * goes back; closer than that, none of it does. It replaced the sliding bands (7 or more days in
 * full, 3 to 6 days half, inside 3 days none): most groups book inside a week, so the bands took
 * half a deposit back the moment it was paid. Seasonal bookings keep the cutoff they were sold on.
 */
export const GROUP_DEPOSIT_REFUND_CUTOFF_DAYS = 2;

export type DepositOptions = {
  depositWaived?: boolean;
  /**
   * Set for `booking_type = 'christmas'` bookings, which always take a deposit
   * regardless of party size. Prefer passing the booking row to
   * `getCanonicalDeposit`, which derives this from `booking_type` for you.
   */
  isChristmas?: boolean;
  /**
   * Christmas bookings only: how many of the seats are having Christmas dinner
   * (`table_bookings.christmas_diner_count`). Null or left out means every seat is.
   */
  christmasDiners?: number | null;
};

/**
 * Returns true when a deposit must be charged for a booking of the given party size.
 * Preserves the existing `p_deposit_waived` semantics: a manager-level waiver
 * always wins regardless of party size or booking type.
 */
export function requiresDeposit(partySize: number, opts: DepositOptions = {}): boolean {
  if (opts.depositWaived === true) return false;
  if (opts.isChristmas === true) return true;
  return partySize >= LARGE_GROUP_DEPOSIT_THRESHOLD;
}

/**
 * Computes a fresh deposit amount from party size only. Returns 0 when no deposit is required.
 * Use this only when there is no prior amount (locked or stored) on the booking.
 */
export function computeDepositAmount(partySize: number, opts: DepositOptions = {}): number {
  if (!requiresDeposit(partySize, opts)) return 0;
  const diners = opts.isChristmas === true ? opts.christmasDiners ?? null : null;
  if (diners !== null && Number.isFinite(diners) && diners >= 1 && diners < partySize) {
    // As resolve_table_booking_deposit_v02: the Christmas deposit on the diners, the group rule on
    // the seats, and the larger of the two.
    const christmas = Math.floor(diners) * LARGE_GROUP_DEPOSIT_PER_PERSON_GBP;
    const group = partySize >= LARGE_GROUP_DEPOSIT_THRESHOLD ? partySize * LARGE_GROUP_DEPOSIT_PER_PERSON_GBP : 0;
    return Math.max(christmas, group);
  }
  return partySize * LARGE_GROUP_DEPOSIT_PER_PERSON_GBP;
}

/**
 * Booking shape for the canonical-deposit reader. Intentionally narrow — accepts any object
 * with the relevant fields so it works for partial selects.
 */
export type BookingForDeposit = {
  party_size: number;
  deposit_amount?: number | string | null;
  deposit_amount_locked?: number | string | null;
  status?: string | null;
  payment_status?: string | null;
  deposit_waived?: boolean | null;
  /**
   * Include `booking_type` in the select wherever a deposit is read. When it is
   * `'christmas'` the fresh-compute branch below charges a deposit at any party
   * size. Omitting it silently degrades to the 7+ rule, which would return a
   * zero deposit for a Christmas party of 6 and make PayPal refuse the order.
   */
  booking_type?: string | null;
  /**
   * How many of the seats are having Christmas dinner. Include it wherever a deposit is read for a
   * Christmas booking, or the fresh-compute branch below charges every seat.
   */
  christmas_diner_count?: number | null;
};

const PAYMENT_REQUIRED_STATES = new Set(['pending_payment']);
const PAYMENT_REQUIRED_PAYMENT_STATUSES = new Set(['pending', 'completed']);

function toNumberOrNull(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Returns the canonical deposit amount for a booking. Read priority:
 *   1. deposit_amount_locked (always wins — paid bookings are immutable)
 *   2. stored deposit_amount when the booking is in a payment-required state
 *   3. fresh compute via requiresDeposit + party size, or 0 if not required
 */
export function getCanonicalDeposit(
  booking: BookingForDeposit,
  partySizeOverride?: number,
): number {
  const locked = toNumberOrNull(booking.deposit_amount_locked);
  if (locked !== null) return locked;

  const stored = toNumberOrNull(booking.deposit_amount);
  const status = booking.status ?? '';
  const paymentStatus = booking.payment_status ?? '';
  const isPaymentRequiredState =
    PAYMENT_REQUIRED_STATES.has(status) ||
    PAYMENT_REQUIRED_PAYMENT_STATUSES.has(paymentStatus);

  if (stored !== null && isPaymentRequiredState) {
    return stored;
  }

  const partySize = partySizeOverride ?? booking.party_size;
  return computeDepositAmount(partySize, {
    depositWaived: booking.deposit_waived === true,
    isChristmas: isChristmasBookingType(booking.booking_type),
    christmasDiners: booking.christmas_diner_count ?? null,
  });
}

/**
 * Convenience helper used by capture surfaces that need to write the lock.
 * Callers pass the actually-captured amount from the payment provider.
 */
type LockDepositArgs = {
  bookingId: string;
  amount: number;
};
