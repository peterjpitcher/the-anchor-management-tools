// Voucher reminder sender (spec 5.2, F17/F18/F19/F51).
//
// Cadence: two reminders per voucher, both counted back from the EXPIRY date -
// 'pre_expiry_7' (7 days before) and 'pre_expiry_3' (3 days before). Vouchers are
// normally valid one month from issue, so both land inside that window.
//
// Channel: email is preferred, SMS is the fallback for customers with no usable
// email address. A voucher sent by a return-visit email is the exception: it goes
// by email only (diners are never texted, owner rule of 15 September 2026), and its
// copy carries the voucher number because there is no card to show. 'Usable' means well-shaped, not hard-failed on the customer
// record, and not in email_suppressions (sendEmail refuses suppressed addresses
// outright, so committing to email there would burn the attempt and strand the
// customer). If an address is suppressed between the batch lookup and the send,
// the same attempt falls back to SMS rather than failing. A row with neither
// channel is marked 'skipped' with a reason.
//
// Promotional reminders (Email 2027 brief, A03): a voucher issued by a return-visit
// marketing email is reminded as marketing. Beyond the opt-out and do-not-contact checks it
// obeys MARKETING_SEND_ENABLED, the marketing sending setting and the marketing sender
// config (held reminders are skipped, never queued for a later flush), and goes through
// Resend from the marketing sender with the one-click List-Unsubscribe headers and a visible
// unsubscribe line. Purchased and won vouchers keep their service reminder unchanged.
//
// The DB owns the outbox: voucher_reminders_claim_due atomically claims due
// pending rows (one per customer per London day, attempts bumped, others
// deferred) and this module sends each one, then records the outcome via
// voucher_reminder_mark with the channel actually used. The claim + mark pair is
// the idempotency guard; nothing here writes reminder rows directly.

import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { sendSMS } from '@/lib/twilio'
import { sendEmail } from '@/lib/email/emailService'
import { getOrCreateUnsubscribeUrl } from '@/lib/email/unsubscribe'
import { getMarketingConfig, isMarketingHardDisabled } from '@/lib/email/marketing/config'
import { getSmartFirstName } from '@/lib/sms/name-utils'
import { countSmsSeptets, normaliseToGsm7, GSM7_SINGLE_SEGMENT_LIMIT } from '@/lib/sms/gsm7'
import { formatDateInLondon } from '@/lib/dateUtils'
import { GUEST_CONTACT } from '@/lib/guest-contact'
import { GUEST } from '@/lib/brand/palette'
import {
  GUEST_EMAIL_SIGN_OFF,
  guestContactHtmlBlock,
  guestContactTextLine,
} from '@/lib/email/guest-footer'

const CLAIM_BATCH_SIZE = 50
// Hard safety cap per run: 10 claim batches. Anything beyond this waits for
// the next day's pass rather than risking an unbounded send loop.
const MAX_REMINDERS_PER_RUN = 500
const MAX_STORED_ERROR_LENGTH = 500
const TEMPLATE_KEY = 'voucher_reminder'
// Keeps the fixed part of the SMS bounded so the one-segment guarantee holds.
const SMS_MAX_FIRST_NAME_CHARS = 20

// Hard-negative email states, mirroring isEmailEligible in
// src/lib/notifications/notify.ts and isReviewEmailEligible in the
// event-guest-engagement cron. Anything in this set (or a set
// email_deactivated_at) means the address must not be used.
const BLOCKED_EMAIL_STATUSES = ['invalid', 'bounced', 'complained']
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// sendEmail refuses a suppressed address with 'Recipient email address is
// suppressed'; providers word the same hard failure their own way. Any of these
// means the address is dead, not that the send should be retried, so the SMS
// fallback takes over inside the same attempt.
const SUPPRESSION_ERROR_SHAPE = /suppress|bounce|complain|unsubscrib/i

type AdminClient = ReturnType<typeof createAdminClient>

// The reminder kinds this sender knows how to write copy for. The DB owns the
// reminder_kind enum; these are the two values it emits (see the 20260802
// migrations). Kept local so the copy switch stays exhaustive.
type ReminderCopyKind = 'pre_expiry_7' | 'pre_expiry_3'

export type VoucherReminderChannel = 'email' | 'sms'

// Exactly the fields voucher_reminders_claim_due returns.
interface ClaimedVoucherReminder {
  reminder_id: string
  voucher_id: string
  voucher_number: string
  reminder_kind: string
  scheduled_for: string
  customer_id: string | null
  first_name: string | null
  last_name: string | null
  email: string | null
  mobile_e164: string | null
  sms_opt_in: boolean | null
  marketing_email_opt_in: boolean | null
  expiry_date: string | null
  won_at_label: string | null
  prize_label: string | null
  /**
   * Whether this voucher has to be booked in advance.
   *
   * Optional because the claim RPC only started returning it in the 20260912 migration. Any
   * row that arrives without it is resolved by `loadBookingRequirements` below, so the copy
   * is right whether or not that migration has been applied.
   */
  requires_booking?: boolean | null
}

interface ClaimDueResponse {
  success?: boolean
  message?: string
  claimed?: ClaimedVoucherReminder[]
}

interface ReminderMarkResponse {
  success?: boolean
  error_code?: string
  message?: string
}

export interface VoucherReminderSendResult {
  claimed: number
  sentEmail: number
  sentSms: number
  skipped: number
  failed: number
}

interface ReminderCopyInput {
  kind: ReminderCopyKind
  firstName: string | null
  prizeLabel: string | null
  wonAtLabel: string | null
  expiryDate: string
  londonToday: string
  /**
   * True when the voucher cannot simply be presented at the bar.
   *
   * THREE OF THE SEVEN VOUCHER TYPES need booking: Sunday roast for two, four quiz tickets
   * and four music bingo tickets. Their own terms say so ("Availability is not guaranteed
   * without an advance booking", "Advance booking is required and remains subject to event
   * capacity"), and the reminder told every holder to "just show the card at the bar and we
   * will sort you out" (it now says "show your voucher", as some are printed slips). Somebody could have turned up on a full Sunday holding a voucher we
   * could not honour.
   */
  requiresBooking: boolean
  /**
   * Set for a voucher issued by a return-visit email. There is no card: the guest shows the
   * email, so the reminder repeats the number, and "won at" (an internal label) is left out.
   */
  digitalVoucherNumber?: string | null
  /**
   * Set for a promotional reminder (a voucher from a return-visit email). The email then
   * carries a visible unsubscribe line in both parts, as every campaign email does, alongside
   * the List-Unsubscribe headers `sendEmail` adds from the same URL.
   */
  unsubscribeUrl?: string | null
}

export interface VoucherReminderEmailCopy {
  subject: string
  text: string
  html: string
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// The DB enum only carries the two pre-expiry kinds. Anything unexpected is
// treated as the gentler 7-day copy rather than failing the send.
function toCopyKind(reminderKind: string): ReminderCopyKind {
  return reminderKind === 'pre_expiry_3' ? 'pre_expiry_3' : 'pre_expiry_7'
}

// '28 October', or '28 October 2027' when the expiry falls in a later year.
function formatExpiryForCopy(expiryDate: string, londonToday: string): string {
  const sameYear = expiryDate.slice(0, 4) === londonToday.slice(0, 4)
  return formatDateInLondon(
    expiryDate,
    sameYear
      ? { day: 'numeric', month: 'long' }
      : { day: 'numeric', month: 'long', year: 'numeric' }
  )
}

function resolveCopyParts(input: ReminderCopyInput): {
  firstName: string
  prize: string
  origin: string
  expiry: string
} {
  const wonAt = input.wonAtLabel?.trim()
  return {
    firstName: getSmartFirstName(input.firstName) || 'there',
    prize: input.prizeLabel?.trim() || 'prize',
    origin: wonAt ? ` from ${wonAt}` : '',
    expiry: formatExpiryForCopy(input.expiryDate, input.londonToday)
  }
}

function composeSmsBody(
  kind: ReminderCopyKind,
  parts: { firstName: string; prize: string; origin: string; expiry: string },
  requiresBooking: boolean
): string {
  const { firstName, prize, origin, expiry } = parts
  // "Show the card" is only true for the walk-up vouchers. A booking-only voucher needs a
  // call, and the number is the venue's own, which is where this text comes from.
  const howToUse = requiresBooking
    ? `Book ahead on ${GUEST_CONTACT.phoneDisplay} and use it by ${expiry}.`
    : `Show the card by ${expiry}.`

  return kind === 'pre_expiry_3'
    ? `Hi ${firstName}, just a few days left to use your ${prize} voucher${origin} at The Anchor. ${howToUse} See you soon!`
    : `Hi ${firstName}, your ${prize} voucher${origin} is waiting at The Anchor. ${howToUse} See you soon!`
}

// Always exactly one GSM-7 segment.
//
// Straight apostrophes only and no dashes: a single curly quote would force
// UCS-2 and halve the limit to 70 characters. prize_label and won_at_label are
// free text typed by staff, so length is not guaranteed. Rather than silently
// paying for a second segment we degrade: drop where it was won, then trim the
// prize. The first name is capped so the fixed part of the message is bounded
// and the last attempt always fits.
export function buildVoucherReminderSms(input: ReminderCopyInput): string {
  const parts = resolveCopyParts(input)
  const firstName = parts.firstName.slice(0, SMS_MAX_FIRST_NAME_CHARS).trimEnd() || 'there'
  const build = (prize: string, origin: string) =>
    normaliseToGsm7(
      composeSmsBody(
        input.kind,
        { firstName, prize, origin, expiry: parts.expiry },
        input.requiresBooking
      )
    )
  const fits = (body: string) => countSmsSeptets(body) <= GSM7_SINGLE_SEGMENT_LIMIT

  const full = build(parts.prize, parts.origin)
  if (fits(full)) return full

  // Where it was won is nice to have, so it goes first.
  const withoutOrigin = build(parts.prize, '')
  if (fits(withoutOrigin)) return withoutOrigin

  const overhead = countSmsSeptets(build('', ''))
  const room = Math.max(0, GSM7_SINGLE_SEGMENT_LIMIT - overhead)
  const trimmedPrize = normaliseToGsm7(parts.prize).slice(0, room).trimEnd() || 'prize'
  return build(trimmedPrize, '')
}

export function buildVoucherReminderEmail(input: ReminderCopyInput): VoucherReminderEmailCopy {
  const parts = resolveCopyParts(input)
  const { firstName, prize, expiry } = parts
  const digitalNumber = input.digitalVoucherNumber?.trim() || null
  const origin = digitalNumber ? '' : parts.origin
  const finalNudge = input.kind === 'pre_expiry_3'

  // The prize goes after a colon. Interpolating it into the sentence read "Your A drink on us
  // voucher is waiting at The Anchor", because the prize labels are written as headlines, not
  // as noun phrases that survive being embedded.
  const subject = finalNudge
    ? `Just a few days left to use your voucher: ${prize}`
    : `Your voucher is waiting at The Anchor: ${prize}`

  const opening = finalNudge
    ? `There are just a few days left to use your ${prize} voucher${origin} at The Anchor.`
    : `Your ${prize} voucher${origin} is still waiting for you at The Anchor.`
  const deadline = finalNudge ? `It runs out on ${expiry}.` : `It is valid until ${expiry}.`

  // What the guest has to DO, which for three of the seven voucher types is not "turn up".
  // The wording follows the terms printed on those vouchers.
  const howToUse = digitalNumber
    ? `Book a table on ${GUEST_CONTACT.phoneDisplay} or at ${GUEST_CONTACT.website.replace(/^https:\/\//, '')} for a visit on or before ${expiry}, then show this email at the bar when you pay.`
    : input.requiresBooking
      ? `Give us a ring on ${GUEST_CONTACT.phoneDisplay} to book, because availability is not guaranteed without one, and your visit needs to be on or before ${expiry}.`
      : 'Just show your voucher at the bar and we will sort you out.'

  const bodyLines = [`Hi ${firstName},`, opening, `${deadline} ${howToUse}`]
  if (digitalNumber) bodyLines.push(`Your voucher number is ${digitalNumber}.`)

  const unsubscribeUrl = input.unsubscribeUrl?.trim() || null
  // Unsubscribing stops marketing email only. The voucher itself stays valid until it expires.
  const unsubscribeText = unsubscribeUrl
    ? `You are getting this because you were sent this voucher by email. Unsubscribe from marketing emails: ${unsubscribeUrl} (your voucher stays valid).`
    : null

  return {
    subject,
    text: [...bodyLines, guestContactTextLine(), 'See you soon,', GUEST_EMAIL_SIGN_OFF, ...(unsubscribeText ? [unsubscribeText] : [])].join('\n\n'),
    html: [
      `<div style="font-family:Arial,sans-serif;line-height:1.5;color:${GUEST.text}">`,
      ...bodyLines.map((line) => `<p>${escapeHtml(line)}</p>`),
      guestContactHtmlBlock(),
      `<p style="margin:16px 0 0">See you soon,<br/>${escapeHtml(GUEST_EMAIL_SIGN_OFF)}</p>`,
      ...(unsubscribeUrl
        ? [
            `<p style="margin:24px 0 0;font-size:12px">You are getting this because you were sent this voucher by email. ` +
              `<a href="${escapeHtml(unsubscribeUrl)}">Unsubscribe from marketing emails</a> (your voucher stays valid).</p>`
          ]
        : []),
      '</div>'
    ].join('')
  }
}

function trimStoredError(text: string | null | undefined, fallback: string): string {
  return (text?.trim() || fallback).slice(0, MAX_STORED_ERROR_LENGTH)
}

async function markReminderOutcome(
  supabase: AdminClient,
  reminderId: string,
  status: 'sent' | 'failed' | 'skipped',
  options: {
    messageSid?: string | null
    errorText?: string | null
    channel?: VoucherReminderChannel | null
  } = {}
): Promise<void> {
  const { data, error } = await supabase.rpc('voucher_reminder_mark', {
    p_id: reminderId,
    p_status: status,
    p_message_sid: options.messageSid ?? null,
    p_error: options.errorText ?? null,
    p_channel: options.channel ?? null
  })

  if (error) {
    logger.error('Voucher reminder mark failed', {
      error: new Error(error.message),
      metadata: { reminderId, status, channel: options.channel ?? null }
    })
    return
  }

  const payload = data as ReminderMarkResponse | null
  if (!payload?.success) {
    // NOT_PENDING means the row was cancelled or finalised while we held it
    // (redeem/cancel mid-run). The message may already be out; nothing to retry.
    logger.warn('Voucher reminder mark refused', {
      metadata: {
        reminderId,
        status,
        channel: options.channel ?? null,
        errorCode: payload?.error_code ?? 'unknown',
        message: payload?.message ?? null
      }
    })
  }
}

async function claimDueReminders(
  supabase: AdminClient,
  londonToday: string
): Promise<ClaimedVoucherReminder[]> {
  const { data, error } = await supabase.rpc('voucher_reminders_claim_due', {
    p_london_today: londonToday,
    p_limit: CLAIM_BATCH_SIZE
  })

  if (error) {
    throw new Error(`voucher_reminders_claim_due failed: ${error.message}`)
  }

  const payload = data as ClaimDueResponse | null
  if (!payload?.success) {
    throw new Error(payload?.message || 'voucher_reminders_claim_due returned failure')
  }

  return payload.claimed ?? []
}

// The claim RPC does not return email deliverability state, so load it for the
// batch in one query. A customer we cannot read is treated as email-ineligible
// and falls through to SMS.
async function loadEmailBlocks(
  supabase: AdminClient,
  customerIds: string[]
): Promise<Set<string>> {
  const blocked = new Set<string>()
  if (customerIds.length === 0) {
    return blocked
  }

  const { data, error } = await supabase
    .from('customers')
    .select('id, email_status, email_deactivated_at')
    .in('id', customerIds)

  if (error) {
    logger.warn('Voucher reminder email state lookup failed; falling back to SMS', {
      metadata: { customerCount: customerIds.length, error: error.message }
    })
    customerIds.forEach((id) => blocked.add(id))
    return blocked
  }

  const rows = (data ?? []) as Array<{
    id: string
    email_status: string | null
    email_deactivated_at: string | null
  }>
  const seen = new Set(rows.map((row) => row.id))

  rows.forEach((row) => {
    if (row.email_deactivated_at || BLOCKED_EMAIL_STATUSES.includes(row.email_status ?? 'unknown')) {
      blocked.add(row.id)
    }
  })
  customerIds.filter((id) => !seen.has(id)).forEach((id) => blocked.add(id))

  return blocked
}

// Suppressed addresses are hard-failed at the door by sendEmail, so they must
// not win channel resolution. One query for the whole claimed batch, keyed on
// the lower-cased address exactly as the suppression table stores it.
async function loadSuppressedEmails(
  supabase: AdminClient,
  emails: string[]
): Promise<Set<string>> {
  const suppressed = new Set<string>()
  if (emails.length === 0) {
    return suppressed
  }

  const { data, error } = await supabase
    .from('email_suppressions')
    .select('email')
    .in('email', emails)

  if (error) {
    // Mirrors isEmailSuppressed: a lookup failure does not block the send. If an
    // address really is suppressed, sendEmail says so and the per-send fallback
    // still gets the customer their text.
    logger.warn('Voucher reminder suppression lookup failed; treating addresses as usable', {
      metadata: { emailCount: emails.length, error: error.message }
    })
    return suppressed
  }

  for (const row of (data ?? []) as Array<{ email: string | null }>) {
    const value = row.email?.trim().toLowerCase()
    if (value) suppressed.add(value)
  }

  return suppressed
}

/**
 * Whether each claimed voucher has to be booked in advance.
 *
 * The claim RPC returns `requires_booking` from the 20260912 migration onwards. Until that is
 * applied the field is absent, so this fills the gap from the voucher's own type, reading the
 * batch's frozen type snapshot first exactly as `voucher_redeem` does: a batch may override
 * the type's flag, and the override is what the guest was actually issued.
 *
 * A voucher whose requirement cannot be read is treated as NEEDING a booking. That is the
 * safe direction: telling a walk-up holder to ring us first is a small inconvenience, while
 * telling a booking-only holder to turn up is a guest arriving on a full Sunday with a
 * voucher we cannot honour.
 */
/**
 * Which claimed vouchers were issued by a return-visit email. issue_lifecycle_voucher writes
 * the voucher id onto the email's recipient row, so that row is the record.
 *
 * A failed lookup throws: guessing either way is wrong (texting a diner breaks the owner's SMS
 * rule; email-only copy for a printed card tells the guest to show an email they never got).
 * The claimed rows stay pending and the next run takes them again.
 */
async function loadDigitalVoucherIds(
  supabase: AdminClient,
  voucherIds: string[]
): Promise<Set<string>> {
  const digital = new Set<string>()
  if (voucherIds.length === 0) return digital

  const { data, error } = await supabase
    .from('marketing_campaign_recipients')
    .select('voucher_id')
    .in('voucher_id', voucherIds)

  if (error) {
    throw new Error(`Could not tell which vouchers were sent by email: ${error.message}`)
  }

  for (const row of (data ?? []) as Array<{ voucher_id: string | null }>) {
    if (row.voucher_id) digital.add(row.voucher_id)
  }
  return digital
}

/**
 * Customers among the claimed digital-voucher rows who have since objected to marketing email:
 * unsubscribed, or on the do-not-contact list. A return-visit voucher came from a marketing
 * email, so its reminder is marketing too and must honour an objection made after the send.
 *
 * A failed lookup throws, as loadDigitalVoucherIds does: sending to someone who may have
 * unsubscribed is the wrong way to fail. The claimed rows stay pending for the next run.
 */
async function loadMarketingObjections(
  supabase: AdminClient,
  rows: ClaimedVoucherReminder[]
): Promise<Set<string>> {
  const objected = new Set<string>()
  const customerIds = Array.from(new Set(rows.map((row) => row.customer_id).filter((id): id is string => Boolean(id))))
  if (customerIds.length === 0) return objected

  const { data: customers, error: customerError } = await supabase
    .from('customers')
    .select('id, email, marketing_email_opted_out_at')
    .in('id', customerIds)
  if (customerError) {
    throw new Error(`Could not check marketing opt-outs: ${customerError.message}`)
  }

  const customerRows = (customers ?? []) as Array<{
    id: string
    email: string | null
    marketing_email_opted_out_at: string | null
  }>
  const customerByEmail = new Map<string, string[]>()
  for (const customer of customerRows) {
    if (customer.marketing_email_opted_out_at) objected.add(customer.id)
    const email = customer.email?.trim().toLowerCase()
    if (email) customerByEmail.set(email, [...(customerByEmail.get(email) ?? []), customer.id])
  }
  // The claim's own address too, in case it differs from the customer row read above.
  for (const row of rows) {
    const email = row.email?.trim().toLowerCase()
    if (email && row.customer_id) customerByEmail.set(email, [...(customerByEmail.get(email) ?? []), row.customer_id])
  }

  const emails = Array.from(customerByEmail.keys())
  if (emails.length === 0) return objected

  const { data: listed, error: dncError } = await supabase
    .from('marketing_do_not_contact')
    .select('email_normalised')
    .in('email_normalised', emails)
    .is('removed_at', null)
  if (dncError) {
    throw new Error(`Could not check the do-not-contact list: ${dncError.message}`)
  }

  for (const entry of (listed ?? []) as Array<{ email_normalised: string | null }>) {
    for (const id of customerByEmail.get(entry.email_normalised ?? '') ?? []) objected.add(id)
  }
  return objected
}

async function loadBookingRequirements(
  supabase: AdminClient,
  voucherIds: string[]
): Promise<Map<string, boolean>> {
  const requirements = new Map<string, boolean>()
  if (voucherIds.length === 0) return requirements

  const { data, error } = await supabase
    .from('vouchers')
    .select('id, type_id, voucher_batches(type_definitions), voucher_types(requires_booking)')
    .in('id', voucherIds)

  if (error) {
    logger.warn('Voucher reminder booking-requirement lookup failed; assuming a booking is needed', {
      metadata: { voucherCount: voucherIds.length, error: error.message }
    })
    voucherIds.forEach((id) => requirements.set(id, true))
    return requirements
  }

  type VoucherJoinRow = {
    id: string
    type_id: string | null
    // Postgrest types an embedded relation as an array or an object depending on how it
    // infers the cardinality, so both shapes are unwrapped rather than asserted away.
    voucher_batches?: unknown
    voucher_types?: unknown
  }

  /** First element of an embedded relation, whichever shape Postgrest returned. */
  function embedded<T>(value: unknown): T | null {
    if (Array.isArray(value)) return (value[0] as T) ?? null
    return (value as T) ?? null
  }

  for (const row of (data ?? []) as unknown as VoucherJoinRow[]) {
    const batch = embedded<{ type_definitions?: unknown }>(row.voucher_batches)
    const type = embedded<{ requires_booking?: boolean | null }>(row.voucher_types)

    const definitions = batch?.type_definitions
    const snapshot =
      row.type_id && definitions && typeof definitions === 'object'
        ? (definitions as Record<string, { requires_booking?: boolean | null } | undefined>)[row.type_id]
        : undefined

    const fromSnapshot = snapshot?.requires_booking
    const resolved = typeof fromSnapshot === 'boolean' ? fromSnapshot : type?.requires_booking
    requirements.set(row.id, resolved !== false)
  }

  voucherIds.filter((id) => !requirements.has(id)).forEach((id) => requirements.set(id, true))

  return requirements
}

function isSuppressionLikeError(errorText: string | null | undefined): boolean {
  return Boolean(errorText && SUPPRESSION_ERROR_SHAPE.test(errorText))
}

// Email when the address is genuinely usable, otherwise SMS. An email target
// also carries the SMS number (when there is one) so a suppression discovered
// at send time does not cost the customer their reminder.
type ReminderTarget =
  | { channel: VoucherReminderChannel; to: string; smsFallbackTo: string | null }
  | { channel: null; reason: string }

function resolveChannel(
  row: ClaimedVoucherReminder,
  emailBlocked: Set<string>,
  suppressedEmails: Set<string>,
  emailOnly = false
): ReminderTarget {
  if (!row.customer_id) {
    return { channel: null, reason: 'no customer attached to the voucher' }
  }

  const mobile = row.mobile_e164?.trim() || null
  // A voucher sent by email is reminded by email or not at all: diners are not texted.
  const smsTo = !emailOnly && mobile && row.sms_opt_in === true ? mobile : null

  const email = row.email?.trim().toLowerCase() || null
  if (
    email &&
    EMAIL_SHAPE.test(email) &&
    !emailBlocked.has(row.customer_id) &&
    !suppressedEmails.has(email)
  ) {
    return { channel: 'email', to: email, smsFallbackTo: smsTo }
  }

  if (smsTo) {
    return { channel: 'sms', to: smsTo, smsFallbackTo: null }
  }

  if (emailOnly) {
    return { channel: null, reason: 'voucher was sent by email and the address is no longer usable' }
  }
  if (mobile) {
    return { channel: null, reason: 'customer has not opted in to SMS and has no usable email' }
  }
  return { channel: null, reason: 'no usable email address or mobile number on the customer record' }
}

async function sendReminderSms(
  supabase: AdminClient,
  row: ClaimedVoucherReminder,
  to: string,
  copyInput: ReminderCopyInput,
  metadata: Record<string, unknown>
): Promise<VoucherReminderChannel | null> {
  const result = await sendSMS(to, buildVoucherReminderSms(copyInput), {
    customerId: row.customer_id ?? undefined,
    metadata
  })

  if (result.success) {
    const sid = 'sid' in result && typeof result.sid === 'string' ? result.sid : null
    await markReminderOutcome(supabase, row.reminder_id, 'sent', {
      messageSid: sid,
      channel: 'sms'
    })
    return 'sms'
  }

  const sendError = 'error' in result && typeof result.error === 'string' ? result.error : null
  await markReminderOutcome(supabase, row.reminder_id, 'failed', {
    errorText: trimStoredError(sendError, 'SMS send failed'),
    channel: 'sms'
  })
  return null
}

/**
 * Whether promotional reminders may go out on this run, and as whom.
 *
 * A reminder for a voucher that a return-visit EMAIL issued is marketing (Email 2027 brief,
 * A03), so it obeys the same switches as the campaign sender: `MARKETING_SEND_ENABLED=false`,
 * the marketing sending setting a manager turns off in the app, and the marketing sender
 * configuration (Resend, the marketing From address). A purchased or won voucher's reminder is
 * a service message and is not affected by any of these.
 *
 * Fails closed: a setting that cannot be read holds promotional reminders, never sends them.
 */
type PromotionalGate =
  | { ok: true; from: string; replyTo: string | undefined }
  | { ok: false; reason: string }

async function loadPromotionalGate(supabase: AdminClient): Promise<PromotionalGate> {
  if (isMarketingHardDisabled()) {
    return { ok: false, reason: 'marketing email is switched off (MARKETING_SEND_ENABLED=false)' }
  }

  const config = getMarketingConfig()
  if (!config.ok) {
    return { ok: false, reason: `marketing email is not configured (missing ${config.missing.join(', ')})` }
  }

  const { data, error } = await supabase
    .from('marketing_settings')
    .select('sends_enabled')
    .limit(1)
    .maybeSingle()
  if (error) {
    return { ok: false, reason: `the marketing sending setting could not be read: ${error.message}` }
  }
  if ((data as { sends_enabled?: boolean } | null)?.sends_enabled !== true) {
    return { ok: false, reason: 'marketing sending is paused in the marketing settings' }
  }

  return { ok: true, from: config.from, replyTo: config.replyTo }
}

/** What a promotional reminder needs beyond a service one: the marketing sender and opt-out. */
interface PromotionalSend {
  from: string
  replyTo: string | undefined
  unsubscribeUrl: string
}

async function sendOneReminder(
  supabase: AdminClient,
  row: ClaimedVoucherReminder,
  target: { channel: VoucherReminderChannel; to: string; smsFallbackTo: string | null },
  londonToday: string,
  expiryDate: string,
  requiresBooking: boolean,
  digital: boolean,
  promotional: PromotionalSend | null = null
): Promise<VoucherReminderChannel | null> {
  const copyInput: ReminderCopyInput = {
    kind: toCopyKind(row.reminder_kind),
    firstName: row.first_name,
    prizeLabel: row.prize_label,
    wonAtLabel: row.won_at_label,
    expiryDate,
    londonToday,
    requiresBooking,
    digitalVoucherNumber: digital ? row.voucher_number : null,
    unsubscribeUrl: promotional?.unsubscribeUrl ?? null
  }
  const metadata = {
    template_key: TEMPLATE_KEY,
    voucher_id: row.voucher_id,
    voucher_number: row.voucher_number,
    reminder_kind: row.reminder_kind,
    promotional: promotional !== null
  }

  if (target.channel === 'email') {
    const copy = buildVoucherReminderEmail(copyInput)
    const result = await sendEmail({
      to: target.to,
      subject: copy.subject,
      html: copy.html,
      text: copy.text,
      commType: TEMPLATE_KEY,
      customerId: row.customer_id,
      metadata,
      // A promotional reminder goes exactly as a campaign email does: through Resend, from the
      // marketing sender, refusing an address whose suppression state cannot be read, with the
      // one-click List-Unsubscribe headers and a stable key so a retry cannot send twice.
      ...(promotional
        ? {
            provider: 'resend' as const,
            from: promotional.from,
            replyTo: promotional.replyTo,
            suppressionMode: 'fail_closed' as const,
            unsubscribeUrl: promotional.unsubscribeUrl,
            idempotencyKey: `voucher_reminder:${row.reminder_id}`
          }
        : {})
    })

    if (result.success) {
      await markReminderOutcome(supabase, row.reminder_id, 'sent', {
        messageSid: result.messageId ?? null,
        channel: 'email'
      })
      return 'email'
    }

    // The address was suppressed after (or during) the batch lookup. Marking
    // this failed would spend one of the three attempts on an address that can
    // never accept mail, so text them instead and record the channel used.
    if (target.smsFallbackTo && isSuppressionLikeError(result.error)) {
      logger.warn('Voucher reminder email refused as suppressed; sending SMS instead', {
        metadata: {
          reminderId: row.reminder_id,
          voucherNumber: row.voucher_number,
          error: result.error ?? null
        }
      })
      return sendReminderSms(supabase, row, target.smsFallbackTo, copyInput, metadata)
    }

    await markReminderOutcome(supabase, row.reminder_id, 'failed', {
      errorText: trimStoredError(result.error, 'Email send failed'),
      channel: 'email'
    })
    return null
  }

  return sendReminderSms(supabase, row, target.to, copyInput, metadata)
}

export async function sendDueVoucherReminders(params: {
  londonToday: string
}): Promise<VoucherReminderSendResult> {
  const supabase = createAdminClient()
  const totals: VoucherReminderSendResult = {
    claimed: 0,
    sentEmail: 0,
    sentSms: 0,
    skipped: 0,
    failed: 0
  }

  while (totals.claimed < MAX_REMINDERS_PER_RUN) {
    const rows = await claimDueReminders(supabase, params.londonToday)
    if (rows.length === 0) break
    totals.claimed += rows.length

    const emailCandidateIds = Array.from(
      new Set(
        rows
          .filter((row) => row.customer_id && row.email?.trim())
          .map((row) => row.customer_id as string)
      )
    )
    const emailCandidates = new Set<string>()
    for (const row of rows) {
      const email = row.email?.trim().toLowerCase()
      if (email && EMAIL_SHAPE.test(email)) {
        emailCandidates.add(email)
      }
    }

    // Only for rows the claim query did not classify, so this query disappears entirely once
    // the 20260912 migration is applied.
    const unclassifiedVoucherIds = Array.from(
      new Set(
        rows
          .filter((row) => typeof row.requires_booking !== 'boolean')
          .map((row) => row.voucher_id)
      )
    )

    const [emailBlocked, suppressedEmails, bookingRequirements, digitalVoucherIds] = await Promise.all([
      loadEmailBlocks(supabase, emailCandidateIds),
      loadSuppressedEmails(supabase, Array.from(emailCandidates)),
      loadBookingRequirements(supabase, unclassifiedVoucherIds),
      loadDigitalVoucherIds(supabase, Array.from(new Set(rows.map((row) => row.voucher_id))))
    ])
    const marketingObjections = await loadMarketingObjections(
      supabase,
      rows.filter((row) => digitalVoucherIds.has(row.voucher_id))
    )
    // Read once per batch, and only when a promotional reminder is in it.
    const promotionalGate = rows.some((row) => digitalVoucherIds.has(row.voucher_id))
      ? await loadPromotionalGate(supabase)
      : null

    for (const row of rows) {
      try {
        if (!row.expiry_date) {
          await markReminderOutcome(supabase, row.reminder_id, 'failed', {
            errorText: 'voucher has no expiry date'
          })
          totals.failed += 1
          continue
        }

        const digital = digitalVoucherIds.has(row.voucher_id)
        if (digital && row.customer_id && marketingObjections.has(row.customer_id)) {
          await markReminderOutcome(supabase, row.reminder_id, 'skipped', {
            errorText: 'guest has unsubscribed from marketing email since the voucher was sent'
          })
          totals.skipped += 1
          continue
        }

        // A promotional reminder held by a marketing switch is skipped, not queued: turning
        // marketing back on must not flush a backlog of stale reminders. The voucher itself is
        // untouched and stays valid until it expires.
        if (digital && promotionalGate && !promotionalGate.ok) {
          await markReminderOutcome(supabase, row.reminder_id, 'skipped', {
            errorText: `promotional reminder held: ${promotionalGate.reason}`
          })
          totals.skipped += 1
          continue
        }

        const target = resolveChannel(row, emailBlocked, suppressedEmails, digital)
        if (target.channel === null) {
          await markReminderOutcome(supabase, row.reminder_id, 'skipped', {
            errorText: target.reason
          })
          totals.skipped += 1
          continue
        }

        let promotional: PromotionalSend | null = null
        if (digital && promotionalGate?.ok && row.customer_id) {
          const unsubscribeUrl = await getOrCreateUnsubscribeUrl(supabase, row.customer_id)
          if (!unsubscribeUrl) {
            // No working opt-out, no marketing email. Failed rather than skipped so a passing
            // token-table fault gets the remaining attempts.
            await markReminderOutcome(supabase, row.reminder_id, 'failed', {
              errorText: 'no unsubscribe link could be issued for this guest',
              channel: 'email'
            })
            totals.failed += 1
            continue
          }
          promotional = { from: promotionalGate.from, replyTo: promotionalGate.replyTo, unsubscribeUrl }
        }

        const sentVia = await sendOneReminder(
          supabase,
          row,
          target,
          params.londonToday,
          row.expiry_date,
          typeof row.requires_booking === 'boolean'
            ? row.requires_booking
            : bookingRequirements.get(row.voucher_id) ?? true,
          digital,
          promotional
        )

        if (sentVia === 'email') {
          totals.sentEmail += 1
        } else if (sentVia === 'sms') {
          totals.sentSms += 1
        } else {
          totals.failed += 1
        }
      } catch (rowError) {
        const messageText = rowError instanceof Error ? rowError.message : 'Unexpected reminder send error'
        logger.error('Voucher reminder send threw', {
          error: rowError instanceof Error ? rowError : new Error(messageText),
          metadata: { reminderId: row.reminder_id, voucherId: row.voucher_id }
        })
        await markReminderOutcome(supabase, row.reminder_id, 'failed', {
          errorText: trimStoredError(messageText, 'Unexpected reminder send error')
        })
        totals.failed += 1
      }
    }

    if (rows.length < CLAIM_BATCH_SIZE) break
  }

  return totals
}
