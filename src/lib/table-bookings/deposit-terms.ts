/**
 * What a guest is told about a table booking deposit: what it is, that it comes off the bill, by
 * when it has to be paid, and what comes back if they cancel.
 *
 * One place, because the 11 September email review found the deposit request saying "please pay
 * your £160.00 to secure your table": the amount had replaced the word, so the email never said
 * the money was a deposit, never said it came off the bill, gave no deadline and gave no refund
 * terms. The same four facts are owed by the deposit request, the booking confirmation, the
 * rescheduled notice and the guest cancel page, so they are written once here.
 *
 * Every sentence is either the approved wording from website SSOT section 16 or a statement of
 * the rule the code actually applies:
 *
 *  - The group line is SSOT section 16 verbatim, built from the live threshold and rate.
 *  - The Christmas line is SSOT section 16's Christmas wording, with the refundability from
 *    section 7.
 *  - The group refund rule is `calculateRefundTier` in refunds.ts (owner decision, 6 December
 *    2026: in full 2 or more days before, nothing closer than that).
 *  - A seasonal booking's own cutoff is the promise it was sold on, which is what
 *    `refundTableBookingDeposit` honours, so that wins wherever the booking carries one.
 *
 * Nothing here invents an amount or a policy: when the per-person rate or the seasonal cutoff is
 * unknown, the sentence that would have stated it is left out rather than guessed.
 *
 * Pure: no database, no clock.
 */

import { GROUP_DEPOSIT_REFUND_CUTOFF_DAYS, LARGE_GROUP_DEPOSIT_THRESHOLD } from './deposit'

/** "£10", for a whole-pound rate. Null for anything that is not a positive amount. */
function formatWholePounds(amount: number | null | undefined): string | null {
  const value = Number(amount)
  if (!Number.isFinite(value) || value <= 0) return null
  const whole = Math.round(value * 100) / 100
  return Number.isInteger(whole)
    ? `£${whole}`
    : new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(whole)
}

/** The per-person rate a deposit works out at, or null when either half is unknown. */
export function depositPerPerson(depositAmount: number | null | undefined, partySize: number | null | undefined): number | null {
  const amount = Number(depositAmount)
  const size = Math.floor(Number(partySize))
  if (!Number.isFinite(amount) || amount <= 0) return null
  if (!Number.isFinite(size) || size < 1) return null
  return Math.round((amount / size) * 100) / 100
}

/**
 * What a booking's deposit works out at per person, from the basis and rate the booking function
 * recorded on it.
 *
 * `per_booking` is not a per-person rate, so it answers null and the copy drops the sentence
 * rather than dividing a flat fee by the party and inventing a rate nobody charges. The deposit
 * request and the hold reminder both use this, so the reminder never contradicts the request.
 */
export function depositPerPersonForBooking(
  booking: {
    deposit_basis?: string | null
    deposit_rate?: number | string | null
    /** A Christmas booking with more seats than Christmas dinners pays per diner, not per seat. */
    christmas_diner_count?: number | null
  },
  depositAmount: number,
  partySize: number
): number | null {
  if (booking.deposit_basis === 'per_booking') return null
  const rate = Number(booking.deposit_rate)
  if (Number.isFinite(rate) && rate > 0) return rate
  // Divide by the people paying, never by the seats: 9 diners at GBP 10 on 12 seats is GBP 10 a
  // head, not GBP 7.50.
  const diners = Number(booking.christmas_diner_count)
  const payers = Number.isInteger(diners) && diners >= 1 ? diners : partySize
  return depositPerPerson(depositAmount, payers)
}

/**
 * What the deposit is and where it goes. SSOT section 16, "Group deposit" and "Christmas 2026".
 *
 * `depositRule` is the rule the booking function charged by. A seasonal ('period') deposit is not
 * the group deposit, so it is never described as "Groups of 15 or more" (BK-049): a GBP 15 a head
 * Mother's Day booking for two would otherwise be told a rule that does not apply to it.
 */
export function depositPurposeLine(input: {
  isChristmas: boolean
  perPersonGbp: number | null
  depositRule?: string | null
  /** A Christmas table with more seats than Christmas dinners: the deposit is per dinner, not per seat. */
  perChristmasDinner?: boolean
}): string {
  const rate = formatWholePounds(input.perPersonGbp)

  if (input.isChristmas && input.perChristmasDinner && input.depositRule !== 'group') {
    return rate
      ? `There's a ${rate} deposit for each Christmas dinner, which comes off your bill.`
      : 'The deposit comes off your bill.'
  }

  if (input.isChristmas || input.depositRule === 'period') {
    return rate
      ? `There's a ${rate} per person deposit, which comes off your bill.`
      : 'The deposit comes off your bill.'
  }

  return rate
    ? `Groups of ${LARGE_GROUP_DEPOSIT_THRESHOLD} or more: a ${rate} per person deposit, fully deducted from your bill.`
    : 'The deposit is fully deducted from your bill.'
}

/**
 * What comes back if the guest cancels.
 *
 * `refundCutoffDays` is the booking's own `deposit_refund_cutoff_days`, the seasonal promise it
 * was sold on. Null means the booking carries no seasonal terms, so the group rule applies. A
 * seasonal booking with no readable cutoff gets no sentence at all: that is exactly the case
 * `refundTableBookingDeposit` refuses to decide, and copy must not promise what the refund path
 * will not do.
 */
export function depositRefundLine(input: { isChristmas: boolean; refundCutoffDays: number | null }): string | null {
  // `typeof` first, deliberately: `Number(null)` is 0, which `Number.isFinite` accepts, so a
  // booking with no seasonal terms would have been told its deposit was never refundable.
  const cutoff = input.refundCutoffDays
  const hasCutoff = typeof cutoff === 'number' && Number.isFinite(cutoff) && cutoff >= 0

  if (hasCutoff) {
    if (cutoff === 0) {
      return 'The deposit is not refundable once the booking is made, though a manager may waive that.'
    }
    return (
      `Cancel up to and including ${cutoff} days before your booking date and the deposit is refunded in full. ` +
      `Fewer than ${cutoff} days before, it is not refunded.`
    )
  }

  if (input.isChristmas) return null

  return (
    `Cancel ${GROUP_DEPOSIT_REFUND_CUTOFF_DAYS} or more days before and the deposit is refunded in full. ` +
    `Fewer than ${GROUP_DEPOSIT_REFUND_CUTOFF_DAYS} days before, it is not refunded.`
  )
}

/**
 * The deadline. `payByLabel` is the hold instant as the guest reads it; the booking function sets
 * that hold to the sooner of the booking start and 24 hours from now, so "up to 24 hours" is the
 * honest fallback when the instant is not to hand.
 */
export function depositPayByLine(payByLabel: string | null, options: { stillBooked?: boolean } = {}): string {
  // A confirmed booking that grew to owe a deposit stays booked (owner decision D20, BK-044): there
  // is no hold to run out, so the guest is never told their table goes if they miss a deadline.
  if (options.stillBooked) return 'Your table stays booked. Please pay the deposit before your visit.'
  return payByLabel
    ? `Please pay by ${payByLabel}, which is when the hold on your table runs out.`
    : 'Your table is held while you pay, for up to 24 hours.'
}

/**
 * The deposit facts in the order a guest needs them: what it is, by when, what comes back.
 * Used by every email that asks for a deposit or restates one that is still owed.
 */
export function depositTermsLines(input: {
  isChristmas: boolean
  perPersonGbp: number | null
  refundCutoffDays: number | null
  payByLabel: string | null
  depositRule?: string | null
  /** The booking stays confirmed while the deposit is owed (D20), so there is no hold deadline. */
  stillBooked?: boolean
  /** A Christmas table with more seats than Christmas dinners. */
  perChristmasDinner?: boolean
}): string[] {
  const refund = depositRefundLine(input)
  return [
    depositPurposeLine(input),
    depositPayByLine(input.payByLabel, { stillBooked: input.stillBooked === true }),
    ...(refund ? [refund] : []),
  ]
}

/**
 * What the guest cancel page says about the deposit before they confirm.
 *
 * Deliberately conditional ("if you paid a deposit"): the manage preview carries no payment
 * state, by design, so the page knows the booking type and nothing about the money. Stating the
 * rule without claiming a deposit was taken is the only honest form of this sentence.
 */
export function guestCancellationRefundNotice(input: {
  isChristmas: boolean
  refundCutoffDays: number | null
}): string {
  const refund = depositRefundLine(input)
  return refund
    ? `If you paid a deposit: ${refund.charAt(0).toLowerCase()}${refund.slice(1)}`
    : 'If you paid a deposit, call us and we will sort it out with you.'
}
