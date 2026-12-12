/**
 * Guest emails for the table booking messages that move from text to email first (messaging
 * flags of 11 September 2026).
 *
 * Each email carries every fact its text carries, word for word where the text states an amount
 * or a refund, plus the facts the text leaves out for length: the booking reference, the full
 * date with its weekday, the time and the party size. Dates and weekdays come from the London
 * date helpers, never from the server's clock. Transactional only: nothing here promotes an
 * event, a menu or an offer.
 *
 * The layout is the house one the branch templates already use (Arial, 600px, a two-column
 * details table, the venue contact block from `@/lib/email/guest-footer`), with a preheader so
 * the inbox preview says what the email is about rather than repeating the greeting.
 *
 * Pure functions: no database, no clock, so they can be rendered with fixture data in tests.
 */

import { GUEST } from '@/lib/brand/palette'
import { formatDateInLondon, formatTime12Hour, formatTimeInLondon, isValidIsoDate } from '@/lib/dateUtils'
import { GUEST_EMAIL_SIGN_OFF, guestContactHtmlBlock, guestContactTextLine } from '@/lib/email/guest-footer'
import { GUEST_CONTACT } from '@/lib/guest-contact'
import { LARGE_GROUP_DEPOSIT_THRESHOLD } from '@/lib/table-bookings/deposit'
import { depositPurposeLine, depositRefundLine, depositTermsLines } from '@/lib/table-bookings/deposit-terms'
import {
  CHRISTMAS_FOOD_DEADLINE_PASSED_LINE,
  christmasDinersSentence,
  isChristmasFoodDeadlinePassed,
} from '@/lib/table-bookings/christmas'

export type TableBookingEmail = {
  subject: string
  html: string
  text: string
}

const FONT_FAMILY = 'Arial, Helvetica, sans-serif'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function validInstant(value: string | null | undefined): Date | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * "Saturday 12 September 2026", on the London calendar.
 *
 * A stored booking date is a London calendar date, so it is read at noon UTC, which is the same
 * date in London whether or not British Summer Time is in force. Built from parts rather than
 * one Intl call so the result does not depend on how a runtime's locale data punctuates it.
 */
export function formatBookingDateForEmail(
  bookingDate: string | null | undefined,
  startDateTime?: string | null
): string | null {
  const isoDate = typeof bookingDate === 'string' ? bookingDate.slice(0, 10) : ''
  const anchor = isValidIsoDate(isoDate) ? new Date(`${isoDate}T12:00:00Z`) : validInstant(startDateTime)
  if (!anchor) return null

  const weekday = formatDateInLondon(anchor, { weekday: 'long' })
  const rest = formatDateInLondon(anchor, { day: 'numeric', month: 'long', year: 'numeric' })
  return `${weekday} ${rest}`
}

/** "7pm" or "7:30pm", from the stored London wall-clock time, else from the start instant. */
export function formatBookingTimeForEmail(
  bookingTime: string | null | undefined,
  startDateTime?: string | null
): string | null {
  if (typeof bookingTime === 'string' && /^\d{1,2}:\d{2}/.test(bookingTime.trim())) {
    return formatTime12Hour(bookingTime.trim())
  }

  const instant = validInstant(startDateTime)
  return instant ? formatTime12Hour(formatTimeInLondon(instant)) : null
}

/** "Saturday 12 September 2026 at 7pm", or whichever half is known. */
export function formatBookingMomentForEmail(
  bookingDate: string | null | undefined,
  bookingTime: string | null | undefined,
  startDateTime?: string | null
): string | null {
  const date = formatBookingDateForEmail(bookingDate, startDateTime)
  const time = formatBookingTimeForEmail(bookingTime, startDateTime)
  if (date && time) return `${date} at ${time}`
  return date ?? time
}

function partySizeLabel(partySize: number | null | undefined): string | null {
  const size = Number(partySize)
  if (!Number.isFinite(size) || size < 1) return null
  const whole = Math.floor(size)
  return `${whole} ${whole === 1 ? 'person' : 'people'}`
}

export type DetailRow = { label: string; value: string | null | undefined }

export type EmailLayout = {
  subject: string
  /** The line the inbox shows next to the subject. Says what the email is about, not hello. */
  preheader: string
  /** The heading at the top of the email. */
  heading: string
  /** Paragraphs before the booking details. Plain text; escaped here. */
  opening: string[]
  details: DetailRow[]
  /** Paragraphs after the details. Plain text; escaped here. */
  closing?: string[]
  cta?: { label: string; url: string }
  /** Paragraphs after the button. Plain text; escaped here. */
  afterCta?: string[]
  /** The sentence before the contact block, e.g. "If you need to change anything, tell us." */
  beforeContact?: string[]
}

/**
 * The house layout, with the venue number written out and dialable in both parts.
 *
 * The contact block comes from `@/lib/email/guest-footer` rather than being written here, so a
 * booking email can never again say "reply to this email or call the pub" with no number in it.
 */
export function renderTableBookingEmail(layout: EmailLayout): TableBookingEmail {
  const rows = layout.details.filter(
    (row): row is { label: string; value: string } => typeof row.value === 'string' && row.value.trim().length > 0
  )

  const paragraph = (line: string) =>
    `<p style="font-family:${FONT_FAMILY};font-size:15px;line-height:1.5;margin:0 0 12px">${escapeHtml(line)}</p>`
  const paragraphs = (lines: string[] | undefined) => (lines ?? []).map(paragraph)

  const detailsTable =
    rows.length > 0
      ? [
          '<table role="presentation" style="width:100%;border-collapse:collapse;margin:16px 0">',
          ...rows.map(
            (row) =>
              `<tr><td style="font-family:${FONT_FAMILY};font-size:15px;padding:8px 12px 8px 0;` +
              `border-bottom:1px solid ${GUEST.border};color:${GUEST.textMuted};white-space:nowrap;vertical-align:top">` +
              `${escapeHtml(row.label)}</td>` +
              `<td style="font-family:${FONT_FAMILY};font-size:15px;padding:8px 0;` +
              `border-bottom:1px solid ${GUEST.border};vertical-align:top">${escapeHtml(row.value)}</td></tr>`
          ),
          '</table>',
        ].join('')
      : ''

  const html = [
    `<div style="font-family:${FONT_FAMILY};max-width:600px;margin:0 auto;padding:20px;color:${GUEST.text}">`,
    // The preview line. Hidden in the body, read by the inbox.
    '<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden">',
    escapeHtml(layout.preheader),
    '</div>',
    `<h2 style="font-family:${FONT_FAMILY};font-size:20px;line-height:1.3;margin:0 0 16px;color:${GUEST.green}">`,
    escapeHtml(layout.heading),
    '</h2>',
    ...paragraphs(layout.opening),
    detailsTable,
    ...paragraphs(layout.closing),
    layout.cta
      ? `<p style="margin:20px 0"><a href="${escapeHtml(layout.cta.url)}" ` +
        `style="font-family:${FONT_FAMILY};display:inline-block;background:${GUEST.buttonBg};color:${GUEST.buttonText};` +
        `font-size:16px;padding:12px 20px;border-radius:4px;text-decoration:none">` +
        `${escapeHtml(layout.cta.label)}</a></p>`
      : '',
    ...paragraphs(layout.afterCta),
    ...paragraphs(layout.beforeContact),
    guestContactHtmlBlock(),
    `<p style="font-family:${FONT_FAMILY};font-size:15px;margin:16px 0 0">${GUEST_EMAIL_SIGN_OFF}</p>`,
    '</div>',
  ].join('')

  const text = [
    ...layout.opening,
    ...rows.map((row) => `${row.label}: ${row.value}`),
    ...(layout.closing ?? []),
    layout.cta ? `${layout.cta.label}: ${layout.cta.url}` : null,
    ...(layout.afterCta ?? []),
    ...(layout.beforeContact ?? []),
    guestContactTextLine(),
    GUEST_EMAIL_SIGN_OFF,
  ]
    .filter((line): line is string => typeof line === 'string' && line.length > 0)
    .join('\n')

  return { subject: layout.subject, html, text }
}

type BookingFacts = {
  firstName: string
  bookingReference: string | null | undefined
  /** YYYY-MM-DD, the London date the booking is for. */
  bookingDate: string | null | undefined
  /** HH:MM or HH:MM:SS, London wall-clock time. */
  bookingTime?: string | null
  startDateTime?: string | null
  partySize?: number | null
}

function bookingDetailRows(facts: BookingFacts): DetailRow[] {
  return [
    { label: 'Reference', value: facts.bookingReference ?? null },
    { label: 'Date', value: formatBookingDateForEmail(facts.bookingDate, facts.startDateTime) },
    { label: 'Time', value: formatBookingTimeForEmail(facts.bookingTime, facts.startDateTime) },
    { label: 'Party size', value: partySizeLabel(facts.partySize) },
  ]
}

/** "£160.00", as the booking texts print money. Null for anything that is not a positive amount. */
function formatPounds(amount: number | null | undefined): string | null {
  const value = Number(amount)
  if (!Number.isFinite(value) || value <= 0) return null
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(value)
}

/** The deposit facts an email states when money is still owed. */
export type DepositTermsFacts = {
  /** True for `booking_type = 'christmas'`, which changes the approved wording (SSOT 16). */
  isChristmas?: boolean | null
  /** What the deposit works out at per person, when both the amount and the party size are known. */
  perPersonGbp?: number | null
  /** The booking's own `deposit_refund_cutoff_days`. Null when it carries no seasonal terms. */
  refundCutoffDays?: number | null
  /** When the hold on the table runs out, as an ISO instant. */
  payByIso?: string | null
  /**
   * Which rule the booking function charged by ('group', 'period'). Only the group rule is
   * described as "Groups of 7 or more" (BK-049); left out, the group wording stays as it was.
   */
  depositRule?: string | null
  /**
   * The booking stays confirmed while the deposit is owed (owner decision D20): a confirmed party
   * that grew to 7 or more. There is no hold to run out, so no deadline is stated.
   */
  stillBooked?: boolean | null
  /** A Christmas table with more seats than Christmas dinners: the deposit is per dinner. */
  perChristmasDinner?: boolean | null
}

function depositTerms(facts: DepositTermsFacts): string[] {
  return depositTermsLines({
    isChristmas: facts.isChristmas === true,
    perPersonGbp: facts.perPersonGbp ?? null,
    refundCutoffDays: facts.refundCutoffDays ?? null,
    payByLabel: facts.payByIso ? formatBookingMomentForEmail(null, null, facts.payByIso) : null,
    depositRule: facts.depositRule ?? null,
    stillBooked: facts.stillBooked === true,
    perChristmasDinner: facts.perChristmasDinner === true,
  })
}

/**
 * What is still owed on a seasonal pre-order, from the course each guest is on.
 *
 * `isCoverComplete` is the authority: a one-course seat needs a main (D4), a two-course seat
 * needs a main and one other course, a three-course seat needs all three. The old wording, "a
 * starter and a dessert are optional", was true only of the one-course tier and was sent to
 * bookings that the same sweep was chasing precisely because a course was missing.
 */
export function describePreorderCourseRequirement(courseCounts?: number[] | null): string[] {
  const tiers = (courseCounts ?? []).map(Number).filter((count) => Number.isFinite(count) && count >= 1)

  if (tiers.length === 0) {
    return ['Every guest needs their courses chosen, and a two or three course guest needs every course picked.']
  }

  const lines: string[] = []
  if (tiers.some((count) => count === 3)) {
    lines.push('Every guest on three courses needs a starter, a main and a dessert chosen.')
  }
  if (tiers.some((count) => count === 2)) {
    lines.push('Every guest on two courses needs a main and one other course chosen.')
  }
  if (tiers.some((count) => count === 1)) {
    // Owner decision D4 (6 November 2026): 1 course is a main, chosen in advance like the rest.
    lines.push('Every guest on one course needs a main chosen.')
  }
  return lines
}

/**
 * The pre-order deadline, as SSOT section 16 words it, with the date it falls on for this
 * booking when that is known. `cutoffDays` is the period's own `preorder_cutoff_days`; the
 * sentence is left out rather than guessed when the period does not say.
 */
export function describePreorderDeadline(input: {
  cutoffDays?: number | null
  closesAtIso?: string | null
}): string[] {
  const days = Number(input.cutoffDays)
  const closesAt = input.closesAtIso ? formatBookingMomentForEmail(null, null, input.closesAtIso) : null
  const lines: string[] = []

  if (Number.isFinite(days) && days > 0) {
    lines.push(`Everyone's food choices are needed by noon, ${days} days before your booking.`)
  }
  if (closesAt) {
    lines.push(`For this booking that is ${closesAt}.`)
  }
  return lines
}

/**
 * The booking confirmation. The text says "your table booking for 4 people on {moment} is
 * confirmed" with any high chairs, outside seating and the manage or food-choices link; the
 * email says all of that and adds the reference, the date with its weekday and the time.
 *
 * A booking on a seasonal menu that owes food choices is told so here and its button says so,
 * because the chase seven days out is too late for the kitchen and it makes the reminder do work
 * the confirmation should already have done.
 */
export function buildTableBookingConfirmedEmail(
  input: BookingFacts & {
    isOutsideSeating?: boolean | null
    highChairCount?: number | null
    christmasCourseSummary?: string | null
    manageLink?: string | null
    /** True when this booking's covers owe food choices on a seasonal menu. */
    needsFoodChoices?: boolean | null
    /** The per-guest course tiers, for the wording of what is still needed. */
    christmasCourseCounts?: number[] | null
    /** The period's `preorder_cutoff_days`, for the deadline sentence. */
    preorderCutoffDays?: number | null
    /** When the pre-order form locks for this booking, as an ISO instant. */
    preorderClosesAtIso?: string | null
  }
): TableBookingEmail {
  const isOutside = Boolean(input.isOutsideSeating)
  const bookingNoun = isOutside ? 'outside booking' : 'table booking'
  const party = partySizeLabel(input.partySize)
  const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
  const highChairs = Math.max(0, Math.floor(Number(input.highChairCount ?? 0)) || 0)

  // The period asks for a pre-order, and at least one guest is on a tier that has something to
  // choose. A party where everybody took one course owes nothing, so it is not told to pick
  // dishes and its button stays "Manage your booking".
  const tiers = (input.christmasCourseCounts ?? []).map(Number).filter((count) => Number.isFinite(count) && count >= 1)
  const needsFoodChoices =
    input.needsFoodChoices === true && (tiers.length === 0 || tiers.some((count) => count >= 2))

  return renderTableBookingEmail({
    subject: isOutside
      ? 'Your outside booking at The Anchor is confirmed'
      : 'Your table booking at The Anchor is confirmed',
    preheader: moment ? `${moment}${party ? `, ${party}` : ''}` : 'Your booking at The Anchor is confirmed',
    heading: isOutside ? 'Your outside booking is confirmed' : 'Your table is confirmed',
    opening: [
      `Hi ${input.firstName}, your ${bookingNoun}${party ? ` for ${party}` : ''}` +
        `${moment ? ` on ${moment}` : ''} is confirmed.`,
    ],
    details: [
      ...bookingDetailRows(input),
      { label: 'High chair reserved', value: highChairs > 0 ? `x${highChairs}` : null },
      { label: 'Seating', value: isOutside ? 'Outside (weather permitting)' : null },
    ],
    closing: [
      ...(input.christmasCourseSummary ? [input.christmasCourseSummary] : []),
      ...(needsFoodChoices
        ? [
            "We need everyone's food choices before your booking.",
            ...describePreorderCourseRequirement(input.christmasCourseCounts),
            ...describePreorderDeadline({
              cutoffDays: input.preorderCutoffDays,
              closesAtIso: input.preorderClosesAtIso,
            }),
          ]
        : []),
    ],
    cta: input.manageLink
      ? { label: needsFoodChoices ? 'Choose your food' : 'Manage your booking', url: input.manageLink }
      : undefined,
    beforeContact: ['If you need to change anything, let us know.'],
  })
}

/**
 * The deposit confirmation. The text says "we've received your deposit. Your table for 16 people
 * on {moment} is confirmed." with any high chairs, outside seating, the manage link
 * and the Christmas course summary; the email says all of that and adds the reference, the date
 * with its weekday, the time and the amount the guest paid.
 */
export function buildTableBookingDepositConfirmedEmail(
  input: BookingFacts & {
    isOutsideSeating?: boolean | null
    highChairCount?: number | null
    christmasCourseSummary?: string | null
    /** Pounds, as locked at capture. Left out when unknown. */
    depositPaid?: number | null
    manageLink?: string | null
    /**
     * Set for a Christmas booking (owner decision D3, 6 November 2026): the email thanks the
     * organiser for the booking and the deposit, then leads with choosing everyone's food.
     */
    christmas?: ChristmasDepositFacts | null
  }
): TableBookingEmail {
  const isOutside = Boolean(input.isOutsideSeating)
  const bookingNoun = isOutside ? 'outside booking' : 'table'
  const party = partySizeLabel(input.partySize)
  const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
  const highChairs = Math.max(0, Math.floor(Number(input.highChairCount ?? 0)) || 0)

  if (input.christmas) {
    return buildChristmasDepositConfirmedEmail({ ...input, christmas: input.christmas, party, moment, highChairs })
  }

  return renderTableBookingEmail({
    subject: isOutside
      ? 'Deposit received: your outside booking at The Anchor is confirmed'
      : 'Deposit received: your table at The Anchor is confirmed',
    preheader: moment ? `${moment}${party ? `, ${party}` : ''}` : 'Your deposit is received',
    heading: 'Your deposit is received',
    // Calm and exact, as SSOT section 1 asks of money messages (BK-171, owner decision D15).
    opening: [
      `Hi ${input.firstName}, we've received your deposit. Your ${bookingNoun}` +
        `${party ? ` for ${party}` : ''}${moment ? ` on ${moment}` : ''} is confirmed.`,
    ],
    details: [
      ...bookingDetailRows(input),
      { label: 'Deposit paid', value: formatPounds(input.depositPaid) },
      { label: 'High chair reserved', value: highChairs > 0 ? `x${highChairs}` : null },
      { label: 'Seating', value: isOutside ? 'Outside (weather permitting)' : null },
    ],
    closing: input.christmasCourseSummary ? [input.christmasCourseSummary] : [],
    cta: input.manageLink ? { label: 'Manage your booking', url: input.manageLink } : undefined,
    beforeContact: ['If you need to change anything, let us know.'],
  })
}

/** What the Christmas deposit-received email needs beyond the booking facts. */
export type ChristmasDepositFacts = {
  /** When everyone's choices close (noon London, getPreorderCutoff), as an ISO instant. */
  foodDeadlineIso: string | null
  /** The period's preorder_cutoff_days, for the deadline when the instant is unknown. */
  preorderCutoffDays: number | null
  /** What the deposit was per person (GBP 10 for Christmas 2026), from the booking. */
  perPersonGbp: number | null
  /** The booking's own deposit_refund_cutoff_days, the promise it was sold on (D12). */
  refundCutoffDays: number | null
  /** When the email is sent. Defaults to now; a deadline at or before it has passed. */
  now?: Date | null
  /** How many of the seats are having Christmas dinner, when fewer than all of them. */
  christmasDiners?: number | null
}

/**
 * The Christmas deposit-received email (spec section 2 step 2, D3). Thanks for the booking and the
 * deposit, then "Choose everyone's food" with the organiser's manage link, the deadline and one line
 * on reminders, then the deposit facts as D12 states them. Every sentence that needs a figure is
 * left out rather than guessed when the figure is unknown.
 */
function buildChristmasDepositConfirmedEmail(
  input: BookingFacts & {
    depositPaid?: number | null
    manageLink?: string | null
    christmas: ChristmasDepositFacts
    party: string | null
    moment: string | null
    highChairs: number
  }
): TableBookingEmail {
  const deadline = input.christmas.foodDeadlineIso
    ? formatBookingMomentForEmail(null, null, input.christmas.foodDeadlineIso)
    : null
  const cutoffDays = Number(input.christmas.preorderCutoffDays)
  const deadlineLine = deadline
    ? `Everyone's choices need to be in by ${deadline}.`
    : Number.isInteger(cutoffDays) && cutoffDays > 0
      ? `Everyone's choices need to be in by noon, ${cutoffDays} days before your booking.`
      : null
  const manageLink = input.manageLink?.trim() || null
  const refund = depositRefundLine({ isChristmas: true, refundCutoffDays: input.christmas.refundCutoffDays })
  const thanks =
    `Hi ${input.firstName}, thanks for booking Christmas with us, and for your deposit. ` +
    `Your table${input.party ? ` for ${input.party}` : ''}${input.moment ? ` on ${input.moment}` : ''} is confirmed.` +
    christmasDinersSentence(Math.max(1, Math.floor(Number(input.partySize ?? 1)) || 1), input.christmas.christmasDiners)
  const perChristmasDinner = christmasDinersSentence(
    Math.max(1, Math.floor(Number(input.partySize ?? 1)) || 1),
    input.christmas.christmasDiners
  ) !== ''

  // The deposit can land after the food form has locked (a booking taken with the minimum notice
  // has its cutoff inside the 24 hour deposit hold). Then the food block would promise a form the
  // organiser can no longer use, so it gives the phone number instead.
  if (isChristmasFoodDeadlinePassed(input.christmas.foodDeadlineIso, input.christmas.now ?? new Date())) {
    return renderTableBookingEmail({
      subject: 'Thanks for booking Christmas at The Anchor: your table is confirmed',
      preheader: 'Your Christmas table is booked',
      heading: 'Your deposit is received',
      opening: [thanks, CHRISTMAS_FOOD_DEADLINE_PASSED_LINE],
      details: [
        ...bookingDetailRows(input),
        { label: 'Deposit paid', value: formatPounds(input.depositPaid) },
        { label: 'High chair reserved', value: input.highChairs > 0 ? `x${input.highChairs}` : null },
      ],
      cta: manageLink ? { label: 'Manage your booking', url: manageLink } : undefined,
      afterCta: [
        depositPurposeLine({ isChristmas: true, perPersonGbp: input.christmas.perPersonGbp, perChristmasDinner }),
        ...(refund ? [refund] : []),
      ],
      beforeContact: ['If you need to change anything, let us know.'],
    })
  }

  return renderTableBookingEmail({
    subject: "Thanks for booking Christmas at The Anchor: now choose everyone's food",
    preheader: deadline ? `Choose everyone's food by ${deadline}` : "Your Christmas table is booked. Now choose everyone's food",
    heading: "Choose everyone's food",
    opening: [
      thanks,
      "Next, choose everyone's food. Each guest needs a name, their allergies, their number of courses and their dishes. " +
        'You can save part-way and come back, or send a guest their own link to choose.',
      ...(deadlineLine ? [deadlineLine] : []),
    ],
    details: [
      ...bookingDetailRows(input),
      { label: 'Deposit paid', value: formatPounds(input.depositPaid) },
      { label: 'High chair reserved', value: input.highChairs > 0 ? `x${input.highChairs}` : null },
    ],
    // The button sits straight after the booking details, ahead of the deposit terms.
    cta: manageLink ? { label: "Choose everyone's food", url: manageLink } : undefined,
    afterCta: [
      ...(manageLink
        ? []
        : [`We couldn't add your food link to this email. Call us on ${GUEST_CONTACT.phoneDisplay} and we'll send it.`]),
      "We'll remind you if anyone's choices are still missing as the deadline gets close.",
      depositPurposeLine({ isChristmas: true, perPersonGbp: input.christmas.perPersonGbp, perChristmasDinner }),
      ...(refund ? [refund] : []),
    ],
    beforeContact: ['If you need to change anything, let us know.'],
  })
}

/** Shared body for both deposit requests, so the four deposit facts cannot go missing from one. */
function renderDepositRequestEmail(
  input: BookingFacts &
    DepositTermsFacts & {
      subject: string
      heading: string
      /** The first paragraph, which has to name the deposit rather than only its amount. */
      lead: string
      /** "£160.00", formatted exactly as the text says it. */
      depositLabel: string
      /** Left out only when the link could not be minted, which the copy then says. */
      paymentLink?: string | null
      isOutsideSeating?: boolean | null
    }
): TableBookingEmail {
  const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
  const paymentLink = input.paymentLink?.trim() || null

  return renderTableBookingEmail({
    subject: input.subject,
    preheader: `${input.depositLabel} deposit${moment ? `, ${moment}` : ''}`,
    heading: input.heading,
    opening: [input.lead],
    details: [
      ...bookingDetailRows(input),
      { label: 'Deposit', value: input.depositLabel },
      { label: 'Seating', value: input.isOutsideSeating ? 'Outside (weather permitting)' : null },
    ],
    closing: [
      ...depositTerms(input),
      // Never an empty button: a link that could not be minted is said out loud, as the text does.
      ...(paymentLink ? [] : ['We will send your payment link shortly.']),
    ],
    cta: paymentLink ? { label: 'Pay your deposit', url: paymentLink } : undefined,
    beforeContact: ['If you would rather pay over the telephone, or anything looks wrong, tell us.'],
  })
}

/**
 * The deposit request when the booking is taken, for a party over the deposit threshold or on a
 * seasonal menu. The old version rendered "please pay your £160.00 to secure your table": the
 * amount had replaced the word, so it never said the money was a deposit, never said it came off
 * the bill, gave no deadline and gave no refund terms. All four are stated now.
 */
export function buildTableBookingDepositAtBookingEmail(
  input: BookingFacts &
    DepositTermsFacts & {
      /** "table deposit", "Sunday lunch deposit" or "Christmas deposit", as the text says it. */
      depositKindLabel: string
      /** "£160.00", formatted exactly as in the text. */
      depositLabel: string
      /** " (16 x GBP 10)" or "", exactly as in the text. */
      breakdownNote?: string
      /** Left out only when the link could not be minted, which the copy then says. */
      paymentLink?: string | null
      isOutsideSeating?: boolean | null
      highChairCount?: number | null
    }
): TableBookingEmail {
  const isOutside = Boolean(input.isOutsideSeating)
  const secureNoun = isOutside ? 'outside booking' : 'table'
  const party = partySizeLabel(input.partySize)
  const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)

  return renderDepositRequestEmail({
    ...input,
    subject: isOutside
      ? 'Pay your deposit to secure your outside booking at The Anchor'
      : 'Pay your deposit to secure your table at The Anchor',
    heading: 'One step left: your deposit',
    lead:
      `Hi ${input.firstName}, please pay your ${input.depositKindLabel} of ` +
      `${input.depositLabel}${input.breakdownNote ?? ''} to secure your ${secureNoun}` +
      `${party ? ` for ${party}` : ''}${moment ? ` on ${moment}` : ''}.`,
  })
}

/**
 * The deposit request after staff grow a party past the deposit threshold. The text says
 * "your party size has been updated to 16 people. A table deposit of £160.00 (16 x GBP 10) is
 * now required to secure your booking. Pay now: {link}"; the email repeats that sentence
 * exactly, adds the booking details, and says what the deposit is for, by when and what comes
 * back if the booking is cancelled.
 */
export function buildTableBookingDepositRequestEmail(
  input: BookingFacts &
    DepositTermsFacts & {
      /** "table deposit", "Sunday lunch deposit" or "Christmas deposit", as the text says it. */
      depositKindLabel: string
      /** "£160.00", formatted exactly as in the text. */
      depositLabel: string
      /** " (16 x GBP 10)" or "", exactly as in the text. */
      breakdownNote: string
      paymentLink: string
      /**
       * Set only when staff turned a confirmed booking into a Christmas booking with more seats
       * than Christmas dinners (12 seats, 9 dinners). The seats have not changed, so the email
       * must not say the party size was updated.
       */
      christmasDiners?: number | null
      /**
       * The party size has not changed: the booking was taken before the group deposit applied to
       * a party its size, and staff are asking for it now (owner decision, 7 December 2026). The
       * booking stays confirmed, and the email must not say the party size was updated.
       */
      ruleNowApplies?: boolean
    }
): TableBookingEmail {
  const partySize = Math.max(1, Math.floor(Number(input.partySize ?? 1)) || 1)
  const seatWord = partySize === 1 ? 'person' : 'people'
  const christmasDiners = Number(input.christmasDiners)

  if (input.ruleNowApplies) {
    const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
    return renderDepositRequestEmail({
      ...input,
      partySize,
      stillBooked: true,
      payByIso: null,
      subject: 'Your booking at The Anchor now has a deposit to pay',
      heading: 'A deposit to pay',
      lead:
        `Hi ${input.firstName}, since you booked your table for ${partySize} ${seatWord}${moment ? ` on ${moment}` : ''}, ` +
        `we have started taking a deposit for groups of ${LARGE_GROUP_DEPOSIT_THRESHOLD} or more. ` +
        `Your table is still booked. There's now a ${input.depositKindLabel} of ${input.depositLabel}` +
        `${input.breakdownNote} to pay.`,
    })
  }

  if (Number.isInteger(christmasDiners) && christmasDiners >= 1 && christmasDiners < partySize) {
    const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
    return renderDepositRequestEmail({
      ...input,
      partySize,
      stillBooked: true,
      payByIso: null,
      perChristmasDinner: true,
      subject: 'Your Christmas dinner at The Anchor: a deposit to pay',
      heading: 'Your Christmas deposit',
      lead:
        `Hi ${input.firstName}, your table for ${partySize} ${seatWord}${moment ? ` on ${moment}` : ''} ` +
        `is now booked for Christmas dinner, with ${christmasDiners} of you having it. ` +
        `Your table is still booked. There's now a ${input.depositKindLabel} of ${input.depositLabel}` +
        `${input.breakdownNote} to pay.`,
    })
  }

  // A confirmed booking that grew to owe a deposit stays booked (D20, BK-044). It is never told the
  // deposit "secures" a table it already has, or that a hold is running out.
  if (input.stillBooked) {
    return renderDepositRequestEmail({
      ...input,
      partySize,
      subject: 'Your booking at The Anchor now has a deposit to pay',
      heading: 'A deposit to pay',
      lead:
        `Hi ${input.firstName}, your party size has been updated to ${partySize} ${seatWord}. ` +
        `Your table is still booked. There's now a ${input.depositKindLabel} of ${input.depositLabel}` +
        `${input.breakdownNote} to pay.`,
    })
  }

  return renderDepositRequestEmail({
    ...input,
    partySize,
    subject: 'Pay your deposit to secure your booking at The Anchor',
    heading: 'Your booking needs a deposit',
    lead:
      `Hi ${input.firstName}, your party size has been updated to ${partySize} ${seatWord}. ` +
      `A ${input.depositKindLabel} of ${input.depositLabel}${input.breakdownNote} is now required ` +
      'to secure your booking.',
  })
}

/**
 * The one reminder before an unpaid deposit hold runs out (BK-088, owner decision D16). It says
 * what is being held, the amount, the exact deadline and what happens if it passes, then the same
 * deposit facts the request gave.
 */
export function buildTableBookingDepositReminderEmail(
  input: BookingFacts &
    DepositTermsFacts & {
      /** "£160.00", as the deposit request said it. */
      depositLabel: string
      paymentLink: string
      /** When the hold runs out, as an ISO instant. Required: the deadline is the point of it. */
      payByIso: string
      isOutsideSeating?: boolean | null
    }
): TableBookingEmail {
  const isOutside = Boolean(input.isOutsideSeating)
  const noun = isOutside ? 'outside booking' : 'table'
  const party = partySizeLabel(input.partySize)
  const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
  const payBy = formatBookingMomentForEmail(null, null, input.payByIso)

  return renderDepositRequestEmail({
    ...input,
    subject: payBy ? `Your deposit is due by ${payBy}` : 'Your deposit is still due',
    heading: 'A reminder about your deposit',
    lead:
      `Hi ${input.firstName}, we're still holding your ${noun}${party ? ` for ${party}` : ''}` +
      `${moment ? ` on ${moment}` : ''}. Pay your deposit of ${input.depositLabel}` +
      `${payBy ? ` by ${payBy}` : ''} to keep it. If it isn't paid by then, the booking is cancelled.`,
  })
}

/**
 * The booking-amended notice, after staff change the date, the time or the party size.
 *
 * It says what the booking was and what it is now, because an email that shows only the new time
 * cannot be checked by the person reading it. "Still confirmed" is said only when the booking
 * actually is: a `pending_payment` booking that staff re-time still owes a deposit, and telling
 * that guest their table is confirmed is how a hold lapses on somebody who thought they were
 * done. That guest gets the deposit, the pay-by time and the payment link again instead.
 */
export function buildTableBookingRescheduledEmail(
  input: BookingFacts & {
    /** The booking's status, lower case. Only 'confirmed' earns "still confirmed". */
    status: string
    isOutsideSeating?: boolean | null
    highChairCount?: number | null
    manageLink?: string | null
    /** What the booking said before this change. Left out when it is not known. */
    previousStartDateTime?: string | null
    previousPartySize?: number | null
    /**
     * Set when a deposit is still owed: on a pending_payment booking, which makes it not confirmed,
     * or on a confirmed booking that grew into owing one (D20), which stays confirmed.
     */
    deposit?:
      | (DepositTermsFacts & {
          /** "£160.00", as the deposit request stated it. */
          depositLabel: string
          paymentLink?: string | null
        })
      | null
  }
): TableBookingEmail {
  const isOutside = Boolean(input.isOutsideSeating)
  const bookingNoun = isOutside ? 'outside booking' : 'table booking'
  const highChairs = Math.max(0, Math.floor(Number(input.highChairCount ?? 0)) || 0)
  const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
  const party = partySizeLabel(input.partySize)
  const previousMoment = input.previousStartDateTime
    ? formatBookingMomentForEmail(null, null, input.previousStartDateTime)
    : null
  const previousParty = partySizeLabel(input.previousPartySize)
  const isConfirmed = input.status === 'confirmed'
  const deposit = input.deposit ?? null

  const wasLine = (() => {
    const changed: string[] = []
    if (previousMoment && previousMoment !== moment) changed.push(previousMoment)
    if (previousParty && previousParty !== party) changed.push(previousParty)
    return changed.length > 0 ? `It was ${changed.join(', ')}.` : null
  })()

  return renderTableBookingEmail({
    subject: 'Your booking at The Anchor has been updated',
    preheader: moment ? `Now ${moment}${party ? `, ${party}` : ''}` : 'Your booking has been updated',
    heading: 'Your booking has been updated',
    opening: [
      `Hi ${input.firstName}, your ${bookingNoun} is now${party ? ` for ${party}` : ''}` +
        `${moment ? ` on ${moment}` : ''}.`,
      ...(wasLine ? [wasLine] : []),
    ],
    details: [
      ...bookingDetailRows(input),
      { label: 'High chair reserved', value: highChairs > 0 ? `x${highChairs}` : null },
      { label: 'Seating', value: isOutside ? 'Outside (weather permitting)' : null },
      ...(deposit ? [{ label: 'Deposit', value: deposit.depositLabel }] : []),
    ],
    // Only a booking waiting for its deposit is told it is not confirmed, and the amount is named
    // only when it is known. It used to say "your deposit of the deposit" when it was not, and to
    // say it to bookings whose visit was already over (BK-174).
    closing: isConfirmed
      ? [
          `Your ${bookingNoun} is still confirmed.`,
          // A confirmed booking that grew into owing a deposit keeps it owed (D20).
          ...(deposit ? [`Your deposit of ${deposit.depositLabel} is still to pay.`, ...depositTerms(deposit)] : []),
        ]
      : input.status === 'pending_payment'
        ? [
            deposit
              ? `Your ${bookingNoun} is not confirmed yet: we still need your deposit of ${deposit.depositLabel}.`
              : `Your ${bookingNoun} is not confirmed yet: we still need your deposit.`,
            ...(deposit ? depositTerms(deposit) : []),
          ]
        : [],
    cta: deposit?.paymentLink
      ? { label: 'Pay your deposit', url: deposit.paymentLink }
      : input.manageLink
        ? { label: 'Manage your booking', url: input.manageLink }
        : undefined,
    beforeContact: ['If this does not look right, tell us.'],
  })
}

/**
 * The seasonal pre-order chase. The text says "we still need the food choices for your booking
 * on {moment}. Guests on 2 or 3 courses need every course chosen. Choose here: {link}"; the
 * email names the season
 * and the booking date in its subject, says what each guest's course tier still needs, and gives
 * the deadline the sweep is chasing.
 */
export function buildTableBookingPreorderReminderEmail(
  input: BookingFacts & {
    manageLink: string
    /** The booking period's name, e.g. "Christmas 2026". Named in the subject when known. */
    periodName?: string | null
    /** The per-guest course tiers, so the wording matches the rule being chased. */
    courseCounts?: number[] | null
    /** The period's `preorder_cutoff_days`. */
    preorderCutoffDays?: number | null
    /** When the pre-order form locks, as an ISO instant (`getPreorderCutoff().closesAt`). */
    preorderClosesAtIso?: string | null
  }
): TableBookingEmail {
  const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
  const date = formatBookingDateForEmail(input.bookingDate, input.startDateTime)
  const reference = input.bookingReference ? ` (reference ${input.bookingReference})` : ''
  const season = input.periodName?.trim() || null

  const subject = [
    season ? `${season} food choices` : 'Your food choices',
    date ? `for ${date}` : null,
    !date && input.bookingReference ? `for ${input.bookingReference}` : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' ')

  return renderTableBookingEmail({
    subject,
    preheader: moment ? `We still need your food choices for ${moment}` : 'We still need your food choices',
    heading: season ? `Your ${season} food choices` : 'Your food choices',
    opening: [
      `Hi ${input.firstName}, we still need the food choices for your booking at The Anchor` +
        `${moment ? ` on ${moment}` : ''}${reference}.`,
      ...describePreorderCourseRequirement(input.courseCounts),
      ...describePreorderDeadline({
        cutoffDays: input.preorderCutoffDays,
        closesAtIso: input.preorderClosesAtIso,
      }),
    ],
    details: bookingDetailRows(input),
    cta: { label: 'Choose your food', url: input.manageLink },
    afterCta: [`Prefer to do it over the telephone? Ring us on ${GUEST_CONTACT.phoneDisplay}.`],
    beforeContact: [],
  })
}

/**
 * "Are you still coming?", the day before. The text says "your table for 4 is {moment}. Still
 * coming? Tap to confirm or cancel: {link}". The email carries the same question and the same
 * link, which opens a page that only asks: confirming or cancelling takes a tap on that page,
 * so a mail scanner that follows the link cannot answer for the guest.
 */
export function buildTableBookingConfirmReminderEmail(input: BookingFacts & { confirmUrl: string }): TableBookingEmail {
  const date = formatBookingDateForEmail(input.bookingDate, input.startDateTime)
  const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
  const party = partySizeLabel(input.partySize)

  return renderTableBookingEmail({
    subject: date ? `Are you still coming? Your table at The Anchor on ${date}` : 'Are you still coming? Your table at The Anchor',
    preheader: moment ? `Confirm or cancel your table for ${moment}` : 'Confirm or cancel your table',
    heading: 'Are you still coming?',
    opening: [
      `Hi ${input.firstName}, your table${party ? ` for ${party}` : ''}${moment ? ` is booked for ${moment}` : ' is booked'}.`,
      'Still coming? Tap the link to confirm or cancel.',
    ],
    details: bookingDetailRows(input),
    cta: { label: 'Confirm or cancel your booking', url: input.confirmUrl },
    // The link again as plain text, deliberately not an anchor: the mail provider rewrites anchors
    // through its click tracker, and a guest whose button did not work (one did not, 12 December
    // 2026) needs something to copy or a number to ring.
    afterCta: [
      `If the button does not work, copy this link into your browser: ${input.confirmUrl}`,
      `Or call us on ${GUEST_CONTACT.phoneDisplay}.`,
    ],
    beforeContact: ['If you need to change anything, let us know.'],
  })
}

/**
 * The cancellation email. `refundSentence` is the sentence the cancellation text puts after
 * "has been cancelled.", passed in verbatim so the amount and the refund timing cannot drift
 * from what the text says.
 */
export function buildTableBookingCancelledEmail(
  input: BookingFacts & {
    refundSentence: string
    /** 'venue' when the pub cancelled (BK-046): the email apologises and says it was us. */
    cancelledBy?: 'guest' | 'venue'
    /**
     * A lapsed Christmas deposit hold's "Finish my booking" link to the website, which picks up
     * where the guest left off (Christmas funnel, owner decision 6). Absent for every other booking.
     */
    finishBookingUrl?: string | null
  }
): TableBookingEmail {
  const date = formatBookingDateForEmail(input.bookingDate, input.startDateTime)
  const cta = input.finishBookingUrl ? { label: 'Finish my booking', url: input.finishBookingUrl } : undefined
  if (input.cancelledBy === 'venue') {
    return renderTableBookingEmail({
      subject: "We've had to cancel your booking at The Anchor",
      preheader: date ? `We're sorry, we've had to cancel your booking on ${date}` : "We're sorry, we've had to cancel your booking",
      heading: "We've had to cancel your booking",
      opening: [
        date
          ? `Hi ${input.firstName}, we're sorry, but we've had to cancel your booking on ${date}.`
          : `Hi ${input.firstName}, we're sorry, but we've had to cancel your booking.`,
      ],
      details: bookingDetailRows(input),
      closing: [input.refundSentence],
      cta,
      beforeContact: ['If you have any questions, tell us.'],
    })
  }
  return renderTableBookingEmail({
    subject: 'Your booking at The Anchor has been cancelled',
    preheader: date ? `Your booking on ${date} has been cancelled` : 'Your booking has been cancelled',
    heading: 'Your booking has been cancelled',
    opening: [
      date
        ? `Hi ${input.firstName}, your booking on ${date} has been cancelled.`
        : `Hi ${input.firstName}, your booking has been cancelled.`,
    ],
    details: bookingDetailRows(input),
    closing: [input.refundSentence],
    cta,
    beforeContact: ['If this does not look right, tell us.'],
  })
}

/** One seat on the booker's copy of their choices. Seat numbers only: no names, no dietary notes. */
export type PreorderChoicesCopySeat = {
  ordinal: number
  /** The seat's Christmas tier, 0 when not chosen yet, or null when the booking recorded none. */
  courseCount: 0 | 1 | 2 | 3 | null
  /** In menu order. `withdrawn` marks a dish since taken off the menu. */
  courses: Array<{ courseLabel: string; itemName: string; withdrawn?: boolean }>
  addons: string[]
}

/**
 * One seat's line. Every tier chooses in advance since the food link release (owner decision D4,
 * 6 November 2026): 1 course is a main, so its main is listed like any other course. A seat still
 * on 0 has not chosen its number of courses, and says so.
 */
function describeCopySeat(seat: PreorderChoicesCopySeat): string {
  const tier = seat.courseCount ? `, ${seat.courseCount} course${seat.courseCount === 1 ? '' : 's'}` : ''
  if (seat.courses.length === 0) return `Seat ${seat.ordinal}${tier}: not chosen yet.`
  const courses = seat.courses
    .map(
      (course) =>
        `${course.courseLabel}: ${course.itemName}${course.withdrawn ? ' (no longer on the menu, please ring us to choose again)' : ''}.`
    )
    .join(' ')
  const addons = seat.addons.length > 0 ? ` Add-ons: ${seat.addons.join(', ')}.` : ''
  const unchosenTier = seat.courseCount === 0 ? ' Number of courses not chosen yet.' : ''
  return `Seat ${seat.ordinal}${tier}: ${courses}${addons}${unchosenTier}`
}

/**
 * The booker's copy of their food choices, sent once when the pre-order closes (BK-149), so they
 * have a record of what everyone is having, or on request from the food page before then
 * (`stillOpenUntil`). Seat numbers and dishes only: names and dietary notes
 * stay on staff screens (spec section 8). Sent only while the messaging flag
 * `table_preorder_choices_copy` is on.
 */
export function buildTableBookingPreorderChoicesEmail(
  input: BookingFacts & {
    periodName?: string | null
    seats: PreorderChoicesCopySeat[]
    /** True when every seat has the courses its tier needs. */
    complete: boolean
    /** The add-on money note, verbatim, when any seat has an add-on. */
    addonNote?: string | null
    /**
     * A ready-made London phrase for when choices close, such as "noon on Friday 4 December 2026",
     * for a copy asked for before the cutoff. Absent means choices have closed.
     */
    stillOpenUntil?: string | null
  }
): TableBookingEmail {
  const moment = formatBookingMomentForEmail(input.bookingDate, input.bookingTime, input.startDateTime)
  const date = formatBookingDateForEmail(input.bookingDate, input.startDateTime)
  const reference = input.bookingReference ? ` (reference ${input.bookingReference})` : ''
  const season = input.periodName?.trim() || null
  const hasAddons = input.seats.some((seat) => seat.addons.length > 0)

  return renderTableBookingEmail({
    subject: [season ? `Your ${season} food choices` : 'Your food choices', date ? `for ${date}` : null]
      .filter((part): part is string => Boolean(part))
      .join(' '),
    preheader: moment ? `A copy of what everyone is having on ${moment}` : 'A copy of what everyone is having',
    heading: season ? `Your ${season} food choices` : 'Your food choices',
    opening: [
      `Hi ${input.firstName}, here is a copy of the food choices for your booking at The Anchor` +
        `${moment ? ` on ${moment}` : ''}${reference}.`,
      input.stillOpenUntil?.trim()
        ? `You can change them until ${input.stillOpenUntil.trim()}.`
        : 'Choices have now closed, and the kitchen orders from this list.',
      ...(input.complete
        ? []
        : [`Some choices are still missing. Please ring us on ${GUEST_CONTACT.phoneDisplay} so we can add them.`]),
    ],
    details: bookingDetailRows(input),
    closing: [
      ...input.seats.map(describeCopySeat),
      ...(hasAddons && input.addonNote ? [input.addonNote] : []),
    ],
    beforeContact: ['If anything needs to change, please give us a ring.'],
  })
}
