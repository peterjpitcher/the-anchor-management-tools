/**
 * The words of the table booking texts that go by email first and can come back as a text when
 * the email bounces.
 *
 * Each builder is the one place its text lives. The sender builds the text with it, and the bounce
 * fallback (src/lib/table-bookings/fallback-renderer.ts) rebuilds the same text with it from the
 * booking as it is now, so the two cannot drift apart. The flag-off paths use the same builders,
 * so every route to the guest's phone says the same thing.
 *
 * Pure: no database, no provider and no clock. Dates are formatted in Europe/London whatever zone
 * the server runs in.
 */

import { formatDateWithTimeForSms } from '@/lib/dateUtils'
import { ensureReplyInstruction } from '@/lib/sms/support'
import {
  CHRISTMAS_FOOD_DEADLINE_PASSED_LINE,
  isChristmasBookingType,
  isChristmasFoodDeadlinePassed,
  christmasDinersSentence,
} from '@/lib/table-bookings/christmas'
import { buildConfirmReminderMessage } from '@/lib/table-bookings/confirm-reminder'
import {
  GROUP_DEPOSIT_REFUND_CUTOFF_DAYS,
  LARGE_GROUP_DEPOSIT_PER_PERSON_GBP,
  LARGE_GROUP_DEPOSIT_THRESHOLD,
} from '@/lib/table-bookings/deposit'
import { GUEST_CONTACT } from '@/lib/guest-contact'

/** The number the reply instruction names, read exactly as the table booking texts always have. */
function supportPhone(): string | undefined {
  return process.env.NEXT_PUBLIC_CONTACT_PHONE_NUMBER || process.env.TWILIO_PHONE_NUMBER || undefined
}

/** "Sat 17 Oct, 7:00 pm": a booking's start as the table booking texts show it. */
export function formatLondonDateTime(isoDateTime?: string | null): string {
  if (!isoDateTime) return 'your booking time'

  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London',
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: 'h12'
    }).format(new Date(isoDateTime))
  } catch {
    return 'your booking time'
  }
}

/**
 * "Christmas courses: 2 x 3 courses, 1 x 1 course."
 *
 * It used to close with "Guests on one course have nothing to pre-order.", which stopped being true
 * on 6 November 2026: under owner decision D4 every guest, on 1, 2 or 3 courses, chooses their
 * dishes in advance on the food page (1 course is a main). A Christmas deposit-received message
 * prints no summary at all and points to the food link and its deadline instead.
 */
export function describeChristmasCourseCounts(counts?: number[] | null): string {
  if (!counts?.length) return ''
  const summary = [1, 2, 3].map(course => {
    const guests = counts.filter(count => count === course).length
    return guests ? `${guests} x ${course} course${course === 1 ? '' : 's'}` : null
  }).filter(Boolean).join(', ')
  // A booking taken with no courses has every seat on 0, "not chosen yet" (food link, 6 November
  // 2026). There is nothing to summarise, and "Christmas courses: ." must never reach a guest.
  if (!summary) return ''
  return `Christmas courses: ${summary}.`
}

// ---------------------------------------------------------------------------
// Cancellation (table_booking_cancelled)
// ---------------------------------------------------------------------------

export type TableBookingCancellationRefundResult =
  | {
      refunded: false
      reason: string
      depositOwed?: boolean
      amountOwedPence?: number
      cutoffDays?: number
      /** 'venue' when the pub cancelled (BK-046): the message apologises and says so. */
      cancelledBy?: 'guest' | 'venue'
    }
  | {
      refunded: true
      amountPence: number
      tier: string
      /** Pence already returned before this refund (a staff part refund), when any had been. */
      alreadyReturnedPence?: number
      /** 'venue' when the pub cancelled (BK-046): the message apologises and says so. */
      cancelledBy?: 'guest' | 'venue'
    }

function formatGbpFromPence(pence: number): string {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(pence / 100)
}

/**
 * What the cancellation message says about the deposit: the sentence after "has been cancelled."
 * The text and the email both use it, so the amount and the refund timing the guest reads are the
 * same on either channel.
 */
export function describeTableBookingCancellationRefund(refundResult: TableBookingCancellationRefundResult): string {
  const byVenue = refundResult.cancelledBy === 'venue'

  if (refundResult.refunded) {
    const amountGbp = formatGbpFromPence(refundResult.amountPence)

    // Part of the deposit had already gone back, so this refund is only the rest of what is due.
    // Say so: a bare "your £25.00 refund" to someone who paid £150 looks like a mistake.
    if (refundResult.alreadyReturnedPence && refundResult.alreadyReturnedPence > 0) {
      const alreadyGbp = formatGbpFromPence(refundResult.alreadyReturnedPence)
      if (byVenue) {
        return `You've already had ${alreadyGbp} of the deposit back, so the remaining ${amountGbp} will land within 5-10 days.`
      }
      return refundResult.tier === 'half'
        ? `As it's within a week, half the deposit is refundable. You've already had ${alreadyGbp} back, so the remaining ${amountGbp} will land within 5-10 days.`
        : `You've already had ${alreadyGbp} of the deposit back, so the remaining ${amountGbp} will land within 5-10 days. Hope to see you again soon!`
    }

    // The pub cancelled, so the whole deposit goes back (owner decision D7).
    if (byVenue && refundResult.tier === 'full') {
      return `We're refunding your ${amountGbp} deposit in full. It will land within 5-10 days.`
    }
    if (byVenue) {
      return `Your ${amountGbp} refund will land within 5-10 days.`
    }

    // Name the half tier. Saying only "your £75 refund" to someone who paid £150 reads as a
    // full refund of a £75 deposit, so the one number they can check looks wrong.
    return refundResult.tier === 'half'
      ? `As it's within a week, half the deposit is refundable: your ${amountGbp} refund will land within 5-10 days.`
      : `Your ${amountGbp} refund will land within 5-10 days. Hope to see you again soon!`
  }

  // A deposit paid in cash at the bar goes back the same way (BK-041, owner decision D19).
  if (refundResult.reason === 'cash_refund_due') {
    const owed = refundResult.amountOwedPence
    const deposit = owed ? `your ${formatGbpFromPence(owed)} cash deposit` : 'your cash deposit'
    return `We owe you ${deposit}. Collect it from the bar, or call us on ${GUEST_CONTACT.phoneDisplay} and we'll sort it out.`
  }

  if (refundResult.reason === 'zero_tier') {
    return `As it's fewer than ${GROUP_DEPOSIT_REFUND_CUTOFF_DAYS} days before your booking, the deposit can't be refunded. Hope to see you another time!`
  }

  // A seasonal booking (Christmas) is refunded in full up to its own cutoff and not after. Name that
  // rule, as the cancel page did, never the group rule's 2 days (BK-003, 24 October review).
  if (refundResult.reason === 'seasonal_cutoff') {
    const cutoff = refundResult.cutoffDays
    if (cutoff === 0) {
      return "This booking's deposit wasn't refundable, so it can't be returned. Hope to see you another time!"
    }
    if (typeof cutoff === 'number' && cutoff > 0) {
      return `As it's fewer than ${cutoff} days before your booking, the deposit can't be refunded. Hope to see you another time!`
    }
    return "As it's inside the cancellation deadline for this booking, the deposit can't be refunded. Hope to see you another time!"
  }

  if (refundResult.reason === 'refund_failed' || refundResult.depositOwed) {
    // Never go quiet about money we still hold. Silence here is what made a failed refund
    // indistinguishable from a booking that never had a deposit.
    const owed = refundResult.amountOwedPence
    return owed
      ? `We couldn't process your ${formatGbpFromPence(owed)} deposit refund automatically, so we'll sort it by hand and be in touch.`
      : "We couldn't process your deposit refund automatically, so we'll sort it by hand and be in touch."
  }

  if (refundResult.reason === 'terms_unreadable') {
    return "We'll check your deposit and be in touch about it shortly."
  }

  // The payment hold ran out before the deposit was paid (BK-113). Without this the guest was told
  // only "Hope to see you again soon!" and never why their table had gone.
  if (refundResult.reason === 'hold_expired') {
    return `The deposit wasn't paid in time, so the table has been released. If you'd still like to come, call us on ${GUEST_CONTACT.phoneDisplay}.`
  }

  // The pub cancelled a booking that held no deposit: say how to book again.
  if (byVenue) {
    return `If you'd like to book another time, call us on ${GUEST_CONTACT.phoneDisplay}.`
  }

  return 'Hope to see you again soon!'
}

/** "Sat 14 Mar 2026", as the cancellation text has always shown the date. */
function formatCancellationTextDate(bookingDate: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London',
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(new Date(`${bookingDate}T12:00:00`))
  } catch {
    // fall back to raw date string
    return bookingDate
  }
}

/** The cancellation text, ready to send. A guest's cancellation reads as it always has. */
export function buildTableBookingCancelledText(input: {
  /** As the text shows it (getSmartFirstName). */
  firstName: string
  /** The booking's London date, YYYY-MM-DD. */
  bookingDate: string
  refundResult: TableBookingCancellationRefundResult
}): string {
  const date = formatCancellationTextDate(input.bookingDate)
  // The pub cancelled (BK-046): say sorry and say it was us, not "has been cancelled" as if the
  // guest had asked.
  const opening = input.refundResult.cancelledBy === 'venue'
    ? `The Anchor: ${input.firstName}, we're sorry, but we've had to cancel your booking on ${date}.`
    : `The Anchor: ${input.firstName}, your booking on ${date} has been cancelled.`
  const body = `${opening} ${describeTableBookingCancellationRefund(input.refundResult)}`
  return ensureReplyInstruction(body, supportPhone())
}

// ---------------------------------------------------------------------------
// Deposit confirmation (table_booking_deposit_confirmed)
// ---------------------------------------------------------------------------

/** The booking fields the deposit confirmation states. */
export type DepositConfirmedTextBooking = {
  start_datetime: string | null
  party_size: number | null
  is_outside_seating: boolean | null
  high_chair_count: number | null
  christmas_course_counts?: number[] | null
  /** 'christmas' switches to the food-link wording (D3). */
  booking_type?: string | null
  /** Christmas only: how many of the seats are having Christmas dinner, when fewer than all. */
  christmas_diner_count?: number | null
}


/**
 * The deposit-confirmed text, word for word as it has always read, ready to send. `manageLink` is
 * left out when there is none.
 *
 * A Christmas booking is the exception (owner decision D3, 6 November 2026): it thanks the organiser
 * for the booking and the deposit and leads with choosing everyone's food, with the deadline when it
 * is known. It goes only when the guest has no usable email, which carries the full detail.
 */
export function buildDepositConfirmedText(input: {
  booking: DepositConfirmedTextBooking
  /** As the text shows it (getSmartFirstName). */
  firstName: string
  manageLink: string | null
  /** Christmas only: when everyone's choices close, as an ISO instant. Left out when unknown. */
  foodDeadlineIso?: string | null
  /** When the text is sent. Defaults to now; a deadline at or before it has passed. */
  now?: Date
}): string {
  // The same test the sender uses for the email, so the text and the email always agree.
  if (isChristmasBookingType(input.booking.booking_type)) return buildChristmasDepositConfirmedText(input)

  const partySize = Math.max(1, Number(input.booking.party_size ?? 1))
  const seatWord = partySize === 1 ? 'person' : 'people'
  // Outside bookings hold no indoor table: booking/outside wording and the granted chair count.
  const isOutside = Boolean(input.booking.is_outside_seating)
  const grantedHighChairs = Math.max(0, Number(input.booking.high_chair_count ?? 0))
  const highChairSuffix = grantedHighChairs > 0 ? ` High chair reserved x${grantedHighChairs}.` : ''
  const outsideSuffix = isOutside ? ' Outside seating (weather permitting).' : ''
  const bookingNoun = isOutside ? 'outside booking' : 'table'
  const bookingMoment = formatLondonDateTime(input.booking.start_datetime)
  const christmasCourseSummary = describeChristmasCourseCounts(input.booking.christmas_course_counts)

  // Calm and exact, as SSOT section 1 asks of money messages (BK-171, owner decision D15).
  const body = `The Anchor: ${input.firstName}, we've received your deposit. Your ${bookingNoun} for ${partySize} ${seatWord} on ${bookingMoment} is confirmed.${highChairSuffix}${outsideSuffix}${input.manageLink ? ` ${input.manageLink}` : ''}${christmasCourseSummary ? ` ${christmasCourseSummary}` : ''}`
  return ensureReplyInstruction(body, supportPhone())
}

function buildChristmasDepositConfirmedText(input: {
  booking: DepositConfirmedTextBooking
  firstName: string
  manageLink: string | null
  foodDeadlineIso?: string | null
  now?: Date
}): string {
  const partySize = Math.max(1, Number(input.booking.party_size ?? 1))
  const seatWord = partySize === 1 ? 'person' : 'people'
  const bookingMoment = formatLondonDateTime(input.booking.start_datetime)
  const deadline = input.foodDeadlineIso && Number.isFinite(Date.parse(input.foodDeadlineIso))
    ? formatLondonDateTime(input.foodDeadlineIso)
    : null
  // The deposit can land after the food form has locked: then the text gives the phone number
  // rather than a form the organiser can no longer use. The manage link still goes, for the booking.
  const deadlinePassed = isChristmasFoodDeadlinePassed(input.foodDeadlineIso, input.now ?? new Date())
  const food = deadlinePassed
    ? `${CHRISTMAS_FOOD_DEADLINE_PASSED_LINE}${input.manageLink ? ` Your booking: ${input.manageLink}` : ''}`
    : input.manageLink
    ? `Choose everyone's food${deadline ? ` by ${deadline}` : ''}: ${input.manageLink}`
    : `Call us on ${GUEST_CONTACT.phoneDisplay} for your link to choose everyone's food${deadline ? ` by ${deadline}` : ''}.`
  const body =
    `The Anchor: ${input.firstName}, thanks for booking Christmas with us and for your deposit. ` +
    `Your table for ${partySize} ${seatWord} on ${bookingMoment} is confirmed.` +
    `${christmasDinersSentence(partySize, input.booking.christmas_diner_count)} ${food}` +
    (deadlinePassed ? '' : " We'll remind you if anyone's choices are missing.")
  return ensureReplyInstruction(body, supportPhone())
}

// ---------------------------------------------------------------------------
// Deposit request after the party grows past the threshold (table_booking_pending_payment)
// ---------------------------------------------------------------------------

export type PartySizeDepositWording = {
  newPartySize: number
  seatWord: string
  depositKindLabel: string
  depositLabel: string
  breakdownNote: string
  /**
   * Set only on a Christmas booking with more seats than Christmas dinners (staff converted a
   * regular booking): how many of the party are having Christmas dinner. The wording then says the
   * table is now booked for Christmas dinner rather than that the party size changed.
   */
  christmasDiners?: number | null
}

/** The parts of the deposit request both the text and the email say, worded as the text has always said them. */
export function describePartySizeDeposit(input: {
  newPartySize: number
  depositAmount: number
  isChristmas: boolean
  bookingType: string | null
  /** Christmas bookings with more seats than Christmas dinners only. */
  christmasDiners?: number | null
}): PartySizeDepositWording {
  const diners = Number(input.christmasDiners)
  const christmasDiners =
    input.isChristmas && Number.isInteger(diners) && diners >= 1 && diners < input.newPartySize ? diners : null
  const expectedSimpleTotal = input.newPartySize * LARGE_GROUP_DEPOSIT_PER_PERSON_GBP
  // A mixed Christmas table is priced on its diners (9 x GBP 10 on 12 seats), unless the group
  // rule on the seats asks for more; the note names whichever count the amount was worked out on.
  const breakdownCount =
    christmasDiners !== null && input.depositAmount === christmasDiners * LARGE_GROUP_DEPOSIT_PER_PERSON_GBP
      ? christmasDiners
      : input.depositAmount === expectedSimpleTotal
        ? input.newPartySize
        : null
  return {
    ...(christmasDiners !== null ? { christmasDiners } : {}),
    newPartySize: input.newPartySize,
    seatWord: input.newPartySize === 1 ? 'person' : 'people',
    depositKindLabel: input.isChristmas
      ? 'Christmas deposit'
      : input.bookingType === 'sunday_lunch'
        ? 'Sunday lunch deposit'
        : 'table deposit',
    depositLabel: new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(input.depositAmount),
    breakdownNote: breakdownCount !== null
      ? ` (${breakdownCount} x GBP ${LARGE_GROUP_DEPOSIT_PER_PERSON_GBP})`
      : '',
  }
}

/** The deposit request text, word for word as it has always read, ready to send. */
export function buildPartySizeDepositText(input: {
  /** As the text shows it (getSmartFirstName). */
  firstName: string
  wording: PartySizeDepositWording
  paymentUrl: string
  /** The booking stays confirmed while the deposit is owed (owner decision D20, BK-044). */
  stillBooked?: boolean
  /**
   * The party size has not changed: the booking was taken before the group deposit applied to a
   * party its size, and staff are asking for the deposit now (owner decision, 7 December 2026). It
   * stays booked, and the text must not say the party size was updated.
   */
  ruleNowApplies?: boolean
}): string {
  const { wording } = input
  if (input.ruleNowApplies) {
    return ensureReplyInstruction(
      `The Anchor: Hi ${input.firstName}, since you booked your table for ${wording.newPartySize} ${wording.seatWord}, we have started taking a deposit for groups of ${LARGE_GROUP_DEPOSIT_THRESHOLD} or more. Your table is still booked. There's now a ${wording.depositKindLabel} of ${wording.depositLabel}${wording.breakdownNote} to pay before your visit. Pay here: ${input.paymentUrl}`,
      supportPhone()
    )
  }
  if (wording.christmasDiners) {
    return ensureReplyInstruction(
      `The Anchor: Hi ${input.firstName}, your table for ${wording.newPartySize} ${wording.seatWord} is now booked for Christmas dinner, with ${wording.christmasDiners} of you having it. Your table is still booked. There's now a ${wording.depositKindLabel} of ${wording.depositLabel}${wording.breakdownNote} to pay before your visit. Pay here: ${input.paymentUrl}`,
      supportPhone()
    )
  }
  const body = input.stillBooked
    ? `The Anchor: Hi ${input.firstName}, your party size has been updated to ${wording.newPartySize} ${wording.seatWord}. Your table is still booked. There's now a ${wording.depositKindLabel} of ${wording.depositLabel}${wording.breakdownNote} to pay before your visit. Pay here: ${input.paymentUrl}`
    : `The Anchor: Hi ${input.firstName}, your party size has been updated to ${wording.newPartySize} ${wording.seatWord}. A ${wording.depositKindLabel} of ${wording.depositLabel}${wording.breakdownNote} is now required to secure your booking. Pay now: ${input.paymentUrl}`
  return ensureReplyInstruction(body, supportPhone())
}

// ---------------------------------------------------------------------------
// The one reminder before an unpaid deposit hold runs out (table_booking_deposit_reminder, BK-088)
// ---------------------------------------------------------------------------

/**
 * The deposit hold reminder text. Straight apostrophes and no dashes, so it stays in the cheap
 * GSM-7 alphabet. The booking moment and the deadline are both London times.
 */
export function buildDepositHoldReminderText(input: {
  /** As the text shows it (getSmartFirstName). */
  firstName: string
  partySize: number
  startDateTime: string | null
  holdExpiresAt: string
  /** "£160.00", as the deposit request said it. */
  depositLabel: string
  isOutsideSeating: boolean
  paymentUrl: string
}): string {
  const noun = input.isOutsideSeating ? 'outside booking' : 'table'
  const body =
    `The Anchor: ${input.firstName}, we're still holding your ${noun} for ${input.partySize} on ` +
    `${formatLondonDateTime(input.startDateTime)}. Pay the ${input.depositLabel} deposit by ` +
    `${formatLondonDateTime(input.holdExpiresAt)} to keep it: ${input.paymentUrl}`
  return ensureReplyInstruction(body, supportPhone())
}

// ---------------------------------------------------------------------------
// "Are you still coming?" (table_booking_confirm_reminder)
// ---------------------------------------------------------------------------

/** The tap-to-confirm text, ready to send. The words live in buildConfirmReminderMessage. */
export function buildConfirmReminderText(input: {
  /** The customer's first name as stored; the message makes it presentable. */
  firstName: string | null
  /** The booking's London date, YYYY-MM-DD. */
  bookingDate: string
  bookingTime: string | null
  partySize: number | null
  confirmUrl: string
}): string {
  return buildConfirmReminderMessage({
    firstName: input.firstName,
    bookingMoment: formatDateWithTimeForSms(input.bookingDate, input.bookingTime),
    partySize: input.partySize,
    confirmUrl: input.confirmUrl,
  })
}

// ---------------------------------------------------------------------------
// Seasonal pre-order chase (table_booking_preorder_reminder)
// ---------------------------------------------------------------------------

/**
 * The pre-order reminder text. Straight apostrophes and no dashes: one curly character drops the
 * segment limit from 160 to 70.
 *
 * It used to say "Every guest needs a main course.", the rule from before Christmas tiers, which told
 * a 2 or 3 course guest that a main alone would do. The email had already been corrected
 * (describePreorderCourseRequirement); this is the same rule in one line that is true whatever mix of
 * tiers the booking has, so the text needs no per-guest detail. The deadline is left to the email,
 * which carries the exact date and time: the bounce fallback (fallback-renderer.ts) rebuilds this
 * text from the booking alone and must produce the same words the sweep sent.
 */
export function buildPreorderReminderText(input: {
  /** As the text shows it (getSmartFirstName). */
  firstName: string
  /** The booking's London date, YYYY-MM-DD. */
  bookingDate: string
  bookingTime: string | null
  manageLink: string
}): string {
  const bookingMoment = formatDateWithTimeForSms(input.bookingDate, input.bookingTime)
  return (
    `The Anchor: ${input.firstName}, we still need the food choices for your booking on ` +
    `${bookingMoment}. Guests on 2 or 3 courses need every course chosen. Choose here: ${input.manageLink}`
  )
}
