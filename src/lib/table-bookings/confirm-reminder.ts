/**
 * Deciding who gets a "are you still coming?" text, and what it says.
 *
 * Kept separate from the cron route for the same reason `decideLegacyPreorderChases` is: the
 * rule about who gets messaged is the part that can quietly harm a guest, and it should
 * be testable without a database, a clock or an SMS provider.
 *
 * THE RULE, in one sentence: a confirmed booking whose guest has not already answered,
 * whose sitting is roughly a day away, gets exactly one text.
 *
 * Everything below is a reason why some booking does NOT get one.
 */

import { getSmartFirstName, isPlaceholderName } from '@/lib/sms/name-utils'

/** The template key of the 10:00 email and of its text fallback. */
export const CONFIRM_REMINDER_TEMPLATE_KEY = 'table_booking_confirm_reminder'
/** The template key of the 14:00 text. Its own key, so its idempotency never touches the reminder's. */
export const CONFIRM_NUDGE_TEMPLATE_KEY = 'table_booking_confirm_nudge'

/**
 * Only a CONFIRMED booking is chased, as an allow-list rather than a list of dead
 * statuses. The failure modes point opposite ways: miss a status from a deny-list and a
 * guest gets a text they should never have had, miss one here and the sweep stays quiet,
 * which is recoverable.
 *
 * `pending_payment` is the case that matters. That guest has not paid a deposit, their
 * hold can still expire, and the booking may never exist. Asking them to confirm a table
 * they have not secured is the wrong conversation; the deposit is the right one (the request,
 * then the one reminder before the hold ends, BK-088). They join this sweep the moment payment
 * lands and they become confirmed.
 */
export const CONFIRMABLE_BOOKING_STATUSES = ['confirmed'] as const

/**
 * ONE SWEEP A DAY, and everyone sitting tomorrow gets asked.
 *
 * An hours-based window was the obvious design and it is wrong here. The sweep must not
 * run overnight, because a text at three in the morning is worse than no text at all, and
 * an hourly cron that sleeps from 9pm to 9am can never catch a booking at 8am tomorrow:
 * that sitting is 24 hours away at 8am today, when nothing is running, and only 23 hours
 * away by the time the first morning run happens. It would fall through the gap forever
 * and nobody would notice, because the absence of a text leaves no trace.
 *
 * Comparing dates instead removes the edge entirely. "Is this booking tomorrow" has the
 * same answer at any hour of the day it is asked.
 */
export type ConfirmCandidate = {
  id: string
  bookingReference: string
  status: string
  /** The booking's local date, as stored: YYYY-MM-DD in Europe/London. */
  bookingDate: string
  guestConfirmedAt: string | null
  reminderAlreadySent: boolean
  customer: {
    id: string
    firstName: string | null
    phone: string | null
    smsActive: boolean
    /**
     * A well-formed address the customer record does not mark invalid, bounced, complained or
     * deactivated (isEmailUsable). Only read on the email-first path.
     */
    emailUsable?: boolean
  } | null
}

export type ConfirmReminderOptions = {
  /**
   * The reminder goes by email first (owner decision, 11 September 2026), so a guest with a usable
   * email address is eligible even with no mobile or with texts switched off. The sweep always
   * passes true since the messaging flag that switched it went (BK-129).
   */
  emailFirst?: boolean
}

export type ConfirmDecision =
  | { send: true }
  | { send: false; reason: ConfirmSkipReason }

export type ConfirmSkipReason =
  | 'status_not_confirmable'
  | 'already_answered'
  | 'already_reminded'
  | 'no_customer'
  | 'no_mobile'
  | 'sms_not_active'
  | 'not_tomorrow'

/**
 * Whether this booking should be texted on today's sweep.
 *
 * `todayIsoDate` is passed in rather than read, so the date edges are testable and a test
 * cannot pass or fail depending on when it runs or which timezone the runner is in.
 */
export function decideConfirmReminder(
  candidate: ConfirmCandidate,
  todayIsoDate: string,
  options: ConfirmReminderOptions = {}
): ConfirmDecision {
  if (!CONFIRMABLE_BOOKING_STATUSES.includes(candidate.status as 'confirmed')) {
    return { send: false, reason: 'status_not_confirmable' }
  }

  // The guest has already told us. Asking again is noise, and on a booking they confirmed
  // days ago it reads as though we lost their answer.
  if (candidate.guestConfirmedAt) {
    return { send: false, reason: 'already_answered' }
  }

  if (candidate.reminderAlreadySent) {
    return { send: false, reason: 'already_reminded' }
  }

  if (!candidate.customer) {
    return { send: false, reason: 'no_customer' }
  }

  // Email first: a usable address is enough on its own. The two text-only reasons below then
  // apply only to a guest who cannot be emailed either.
  const reachableByEmail = options.emailFirst === true && candidate.customer.emailUsable === true

  if (!reachableByEmail && !candidate.customer.phone) {
    return { send: false, reason: 'no_mobile' }
  }

  // Opting out of texts is an answer in itself. The pub rings these guests instead, which
  // is the fallback for every skip reason here.
  if (!reachableByEmail && !candidate.customer.smsActive) {
    return { send: false, reason: 'sms_not_active' }
  }

  if (!isTomorrow(candidate.bookingDate, todayIsoDate)) {
    return { send: false, reason: 'not_tomorrow' }
  }

  return { send: true }
}

/**
 * Who gets the 14:00 text nudge (R2). A guest was emailed the "are you still coming?" question at
 * 10:00 and has not answered; if the email was never opened, a text is the second try.
 *
 * Pure, like decideConfirmReminder, so the whole matrix is testable without a database. Every
 * `false` below is a reason NOT to text. The booking must still be confirmed and unanswered, the
 * 10:00 reminder must have been claimed today, and the guest must be able to be texted.
 */
export type ConfirmNudgeCandidate = {
  status: string
  /** The booking's London date, YYYY-MM-DD. */
  bookingDate: string
  guestConfirmedAt: string | null
  /** The ledger row exists and was claimed on today's London date. */
  reminderClaimedToday: boolean
  /** This run's catch-up has just emailed them. A minutes-old email has had no time to be opened. */
  reminderSentThisRun: boolean
  /** Any reminder email for this booking has been opened or clicked. */
  emailOpened: boolean
  /** The reminder already reached the guest as a text (the 10:00 fallback or a bounce fallback). */
  reminderWentBySms: boolean
  /** A nudge text has already been logged for this booking. */
  alreadyNudged: boolean
  customer: {
    phone: string | null
    /** sms_status is active and sms_opt_in is not false. */
    smsActive: boolean
  } | null
}

export type ConfirmNudgeSkipReason =
  | 'status_not_confirmable'
  | 'already_answered'
  | 'not_reminded_today'
  | 'reminded_this_run'
  | 'not_tomorrow'
  | 'email_opened'
  | 'reminder_went_by_sms'
  | 'already_nudged'
  | 'no_customer'
  | 'no_mobile'
  | 'sms_not_active'

export function decideConfirmNudge(
  candidate: ConfirmNudgeCandidate,
  todayIsoDate: string
): { send: true } | { send: false; reason: ConfirmNudgeSkipReason } {
  if (!CONFIRMABLE_BOOKING_STATUSES.includes(candidate.status as 'confirmed')) {
    return { send: false, reason: 'status_not_confirmable' }
  }
  if (candidate.guestConfirmedAt) return { send: false, reason: 'already_answered' }
  if (!candidate.reminderClaimedToday) return { send: false, reason: 'not_reminded_today' }
  if (candidate.reminderSentThisRun) return { send: false, reason: 'reminded_this_run' }
  if (!isTomorrow(candidate.bookingDate, todayIsoDate)) return { send: false, reason: 'not_tomorrow' }
  if (candidate.emailOpened) return { send: false, reason: 'email_opened' }
  if (candidate.reminderWentBySms) return { send: false, reason: 'reminder_went_by_sms' }
  if (candidate.alreadyNudged) return { send: false, reason: 'already_nudged' }
  if (!candidate.customer) return { send: false, reason: 'no_customer' }
  if (!candidate.customer.phone) return { send: false, reason: 'no_mobile' }
  if (!candidate.customer.smsActive) return { send: false, reason: 'sms_not_active' }
  return { send: true }
}

/**
 * Is this booking date the day after the sweep's date.
 *
 * Plain string arithmetic on YYYY-MM-DD, deliberately. Both values are already local
 * Europe/London dates by the time they reach here, so converting either into a Date and
 * back is an opportunity to shift a booking across midnight in British Summer Time and no
 * opportunity to be more correct.
 */
export function isTomorrow(bookingDate: string, todayIsoDate: string): boolean {
  return bookingDate === addOneDay(todayIsoDate)
}

function addOneDay(isoDate: string): string {
  // Built at UTC noon so a daylight-saving shift in either direction cannot move the
  // result onto the wrong calendar day.
  const noon = new Date(`${isoDate}T12:00:00Z`)
  if (Number.isNaN(noon.getTime())) return ''
  noon.setUTCDate(noon.getUTCDate() + 1)
  return noon.toISOString().slice(0, 10)
}

/**
 * The text itself.
 *
 * Straight apostrophes and no dashes throughout: a single curly character switches the
 * message from GSM-7 to UCS-2 and drops the segment limit from 160 characters to 70,
 * which doubles the cost of every send for no visible benefit.
 *
 * The URL is left long. `shortenUrlsInSmsBody` rewrites every http(s) URL in an outbound
 * body to a tracked short link at send time, so shortening here would only produce a
 * short link to a short link.
 */
export function buildConfirmReminderMessage(input: {
  firstName: string | null
  bookingMoment: string
  partySize: number | null
  confirmUrl: string
}): string {
  // A missing or placeholder name gives no greeting, never "there, your table" (BK-221).
  const greeting = isPlaceholderName(input.firstName) ? '' : `${getSmartFirstName(input.firstName)}, `
  const party = input.partySize && input.partySize > 0 ? ` for ${input.partySize}` : ''

  return (
    `The Anchor: ${greeting}your table${party} is ${input.bookingMoment}. ` +
    `Still coming? Tap to confirm or cancel: ${input.confirmUrl}`
  )
}
