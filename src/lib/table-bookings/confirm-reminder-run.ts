/**
 * The work behind the two "are you still coming?" crons, shared so neither copies the other.
 *
 *  - `sendConfirmReminderSweep`: the 10:00 London job, and the 14:00 catch-up. Tomorrow's confirmed
 *    bookings with no ledger row get the reminder by email first, a text only when there is no
 *    usable email or the email errors.
 *  - `runConfirmNudge`: the 14:00 London text for a guest whose 10:00 email was not opened.
 *
 * Why a sibling of confirm-reminder.ts and not part of it: guest-texts.ts imports that file, and
 * this one needs the text builder.
 *
 * THE LEDGER IS THE IDEMPOTENCY for the email. The row is claimed BEFORE the send and is never
 * released: a failed sendEmail may still have been accepted by the provider, so deleting the row
 * to retry could email the guest twice. A failure is reported by booking reference instead, and
 * the 14:00 nudge text is the second attempt.
 *
 * THE NUDGE IS ONCE PER BOOKING three ways: it looks for an earlier nudge text before it mints a
 * link; sendSMS claims an idempotency key built from the template key (table_booking_confirm_nudge),
 * the customer and the table booking id; and the cron only acts at 14:00 London.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { logger } from '@/lib/logger'
import {
  formatTimeInLondon,
  getLocalIsoDateDaysAhead,
  getTodayIsoDate,
  whenLondonClockReaches,
} from '@/lib/dateUtils'
import { createBookingConfirmToken } from '@/lib/table-bookings/manage-booking'
import { bookingStartInstant } from '@/lib/table-bookings/confirm-token'
import {
  CONFIRMABLE_BOOKING_STATUSES,
  decideConfirmNudge,
  decideConfirmReminder,
  type ConfirmCandidate,
  type ConfirmNudgeCandidate,
} from '@/lib/table-bookings/confirm-reminder'
import { isEmailUsable } from '@/lib/notifications/channel'
import { buildGuestShortLink } from '@/lib/guest/guest-short-link'
import { notifyTableBookingGuestEmailFirst } from '@/lib/table-bookings/guest-notify'
import { buildTableBookingConfirmReminderEmail } from '@/lib/table-bookings/guest-emails'
import { buildConfirmReminderText } from '@/lib/table-bookings/guest-texts'
import { confirmReminderFacts } from '@/lib/table-bookings/fallback-details'
import { getSmartFirstName } from '@/lib/sms/name-utils'
import { sendSMS } from '@/lib/twilio'
import { reportCronFailure } from '@/lib/cron/alerting'

type AdminClient = SupabaseClient<any, 'public', any>

/** The template key of the 10:00 email and of its text fallback. */
export const CONFIRM_REMINDER_TEMPLATE_KEY = 'table_booking_confirm_reminder'
/** The template key of the 14:00 text. Its own key, so its idempotency never touches the reminder's. */
export const CONFIRM_NUDGE_TEMPLATE_KEY = 'table_booking_confirm_nudge'

export const CONFIRM_REMINDER_LONDON_HOUR = 10
export const CONFIRM_NUDGE_LONDON_HOUR = 14

/** A runaway guard, not a page size. A busy Sunday is a few dozen bookings. */
const MAX_BOOKINGS_PER_RUN = 300

/** True when `now` falls in this London clock hour. Winter and summer both land on it. */
export function isLondonHour(now: Date, hour: number): boolean {
  return Number(formatTimeInLondon(now).slice(0, 2)) === hour
}

export type ConfirmBookingRow = {
  id: string
  booking_reference: string
  booking_date: string
  booking_time: string | null
  start_datetime: string | null
  party_size: number | null
  status: string
  guest_confirmed_at: string | null
  customer_id: string | null
  customers: {
    id: string
    first_name: string | null
    mobile_e164: string | null
    mobile_number: string | null
    sms_status: string | null
    sms_opt_in?: boolean | null
    email?: string | null
    email_status?: string | null
    email_deactivated_at?: string | null
  } | null
}

const CONFIRM_BOOKING_COLUMNS =
  'id, booking_reference, booking_date, booking_time, start_datetime, party_size, status, guest_confirmed_at, customer_id, customers(id, first_name, mobile_e164, mobile_number, sms_status, sms_opt_in, email, email_status, email_deactivated_at)'

export type ConfirmRunResult = {
  considered: number
  sent: number
  skipped: number
  failed: number
  skipReasons: Record<string, number>
  /** Booking references whose send failed. Named in the run answer and in the alert. */
  failedReferences: string[]
  /** Booking ids this run claimed in the ledger, so the nudge leaves them alone. */
  claimedBookingIds: string[]
}

/** The few fields of sendSMS's answer this file reads; its own return type is a union of shapes. */
type SendSmsAnswer = { success: boolean; suppressed?: boolean; code?: string; error?: string }

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * One short link to the confirm page, minted the same way for the email, its text fallback and
 * the nudge. The page only asks the question: the answer is a POST from it, so a mail scanner
 * that opens the link answers nothing.
 */
async function mintConfirmLink(
  supabase: AdminClient,
  row: ConfirmBookingRow,
  customerId: string,
): Promise<{ url: string; shortened: boolean }> {
  const token = await createBookingConfirmToken(supabase, {
    customerId,
    tableBookingId: row.id,
    // BK-207: the stored start, or the London clock time on the booking date. The old
    // `${date}T${time}:00` string never parsed, so every link lasted 14 days.
    bookingStartIso:
      bookingStartInstant({
        startDateTime: row.start_datetime,
        bookingDate: row.booking_date,
        bookingTime: row.booking_time,
      })?.toISOString() ?? null,
    appBaseUrl: process.env.NEXT_PUBLIC_APP_URL,
  })

  return buildGuestShortLink({
    longUrl: token.url,
    linkKind: 'booking_confirm',
    customerId,
    tableBookingId: row.id,
  })
}

async function sendConfirmReminderEmailFirst(
  supabase: AdminClient,
  row: ConfirmBookingRow,
  customer: NonNullable<ConfirmBookingRow['customers']>,
  confirmLink: { url: string; shortened: boolean },
) {
  const templateKey = CONFIRM_REMINDER_TEMPLATE_KEY
  return notifyTableBookingGuestEmailFirst({
    supabase,
    templateKey,
    tableBookingId: row.id,
    customer: {
      id: customer.id,
      first_name: customer.first_name,
      mobile_e164: customer.mobile_e164,
      mobile_number: customer.mobile_number,
      email: customer.email ?? null,
      sms_status: customer.sms_status,
      sms_opt_in: customer.sms_opt_in ?? null,
      email_status: customer.email_status ?? null,
      email_deactivated_at: customer.email_deactivated_at ?? null,
    },
    email: buildTableBookingConfirmReminderEmail({
      firstName: getSmartFirstName(customer.first_name),
      bookingReference: row.booking_reference,
      bookingDate: row.booking_date,
      bookingTime: row.booking_time,
      partySize: row.party_size,
      confirmUrl: confirmLink.url,
    }),
    sms: {
      to: customer.mobile_e164 || customer.mobile_number || null,
      body: buildConfirmReminderText({
        firstName: customer.first_name,
        bookingDate: row.booking_date,
        bookingTime: row.booking_time,
        partySize: row.party_size,
        confirmUrl: confirmLink.url,
      }),
    },
    idempotencyKey: `${templateKey}:${row.id}`,
    auditContext: { booking_reference: row.booking_reference, short_link_fallback: !confirmLink.shortened },
    fallback: {
      message: 'confirm_reminder',
      facts: confirmReminderFacts(row),
      link: confirmLink.shortened ? 'short_link' : 'full_url',
    },
  })
}

/**
 * Email first, text as the fallback, for tomorrow's confirmed bookings that have no ledger row.
 * Throws when the bookings or the ledger cannot be read (the caller's withCronRun then records a
 * failed run and alerts). A single booking that fails is counted and named, never retried.
 */
export async function sendConfirmReminderSweep(supabase: AdminClient): Promise<ConfirmRunResult> {
  // Europe/London throughout, via the project's own date helpers. A booking stored as
  // 2026-08-10 means that date in the pub, and deriving "tomorrow" from the server's UTC
  // clock would skip or double a day either side of midnight.
  const todayIsoDate = getTodayIsoDate()
  const tomorrowIsoDate = getLocalIsoDateDaysAhead(1)
  const result: ConfirmRunResult = {
    considered: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    skipReasons: {},
    failedReferences: [],
    claimedBookingIds: [],
  }

  // Owner decision, 11 September 2026: the reminder goes by email first, with a text as the
  // fallback, and guests with only an email address are asked too (BK-129).
  const { data: bookings, error: bookingsError } = await supabase
    .from('table_bookings')
    .select(CONFIRM_BOOKING_COLUMNS)
    .in('status', CONFIRMABLE_BOOKING_STATUSES as unknown as string[])
    .is('guest_confirmed_at', null)
    .eq('booking_date', tomorrowIsoDate)
    .limit(MAX_BOOKINGS_PER_RUN)

  if (bookingsError) throw bookingsError

  const rows = (bookings ?? []) as unknown as ConfirmBookingRow[]
  result.considered = rows.length
  if (rows.length === 0) return result

  const { data: ledgerRows, error: ledgerError } = await supabase
    .from('table_booking_confirm_reminders')
    .select('table_booking_id')
    .in(
      'table_booking_id',
      rows.map((row) => row.id),
    )

  if (ledgerError) throw ledgerError
  const alreadySent = new Set((ledgerRows ?? []).map((row: { table_booking_id: string }) => row.table_booking_id))

  const skip = (reason: string) => {
    result.skipped += 1
    result.skipReasons[reason] = (result.skipReasons[reason] ?? 0) + 1
  }

  for (const row of rows) {
    const candidate: ConfirmCandidate = {
      id: row.id,
      bookingReference: row.booking_reference,
      status: row.status,
      bookingDate: row.booking_date,
      guestConfirmedAt: row.guest_confirmed_at,
      reminderAlreadySent: alreadySent.has(row.id),
      customer: row.customers
        ? {
            id: row.customers.id,
            firstName: row.customers.first_name,
            phone: row.customers.mobile_e164 || row.customers.mobile_number || null,
            smsActive: row.customers.sms_status === 'active',
            emailUsable: isEmailUsable(row.customers),
          }
        : null,
    }

    const decision = decideConfirmReminder(candidate, todayIsoDate, { emailFirst: true })
    if (!decision.send) {
      skip(decision.reason)
      continue
    }

    // CLAIM FIRST. A duplicate key here means another run already has this booking, and
    // losing that race must be silent rather than an error.
    const { error: claimError } = await supabase.from('table_booking_confirm_reminders').insert({ table_booking_id: row.id })
    if (claimError) {
      skip('claimed_by_another_run')
      continue
    }
    result.claimedBookingIds.push(row.id)

    try {
      const confirmLink = await mintConfirmLink(supabase, row, candidate.customer!.id)
      const outcome = await sendConfirmReminderEmailFirst(supabase, row, row.customers!, confirmLink)
      if (outcome.status === 'sent') {
        result.sent += 1
      } else {
        // The ledger row stays, as for every failure here. The reference goes in the run answer
        // and the alert, and the 14:00 nudge text is the second attempt.
        result.failed += 1
        result.failedReferences.push(row.booking_reference)
        logger.error('Table booking confirm reminder reached nobody', {
          metadata: { tableBookingId: row.id, bookingReference: row.booking_reference, outcome: outcome.status, error: outcome.error },
        })
      }
    } catch (sendError) {
      // The ledger row STAYS. See the header: a failed sendEmail may still have been accepted.
      result.failed += 1
      result.failedReferences.push(row.booking_reference)
      logger.error('Failed to send a table booking confirm reminder', {
        metadata: { tableBookingId: row.id, bookingReference: row.booking_reference, error: describeError(sendError) },
      })
    }
  }

  return result
}

export type ConfirmNudgeResult = {
  considered: number
  sent: number
  skipped: number
  failed: number
  skipReasons: Record<string, number>
  failedReferences: string[]
}

/**
 * The 14:00 text. For each booking reminded today, texts the guest once when the email was not
 * opened. `excludeBookingIds` are the bookings this run's catch-up has only just emailed.
 *
 * A read that fails throws before any text goes: the cron records a failed run and alerts, and
 * the pub rings the guests instead. Nothing is texted on a guess.
 */
export async function runConfirmNudge(
  supabase: AdminClient,
  options: { excludeBookingIds?: readonly string[] } = {},
): Promise<ConfirmNudgeResult> {
  const todayIsoDate = getTodayIsoDate()
  const londonMidnight = whenLondonClockReaches(todayIsoDate, '00:00')
  if (!londonMidnight) throw new Error(`Could not work out London midnight for ${todayIsoDate}`)
  const excluded = new Set(options.excludeBookingIds ?? [])

  const result: ConfirmNudgeResult = {
    considered: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    skipReasons: {},
    failedReferences: [],
  }
  const skip = (reason: string) => {
    result.skipped += 1
    result.skipReasons[reason] = (result.skipReasons[reason] ?? 0) + 1
  }

  const { data: ledger, error: ledgerError } = await supabase
    .from('table_booking_confirm_reminders')
    .select('table_booking_id, sent_at')
    .gte('sent_at', londonMidnight.toISOString())
    .limit(MAX_BOOKINGS_PER_RUN)
  if (ledgerError) throw ledgerError

  const ledgerIds = ((ledger ?? []) as Array<{ table_booking_id: string }>).map((row) => row.table_booking_id)
  if (ledgerIds.length === 0) return result

  const { data: bookings, error: bookingsError } = await supabase
    .from('table_bookings')
    .select(CONFIRM_BOOKING_COLUMNS)
    .in('id', ledgerIds)
  if (bookingsError) throw bookingsError
  const rows = (bookings ?? []) as unknown as ConfirmBookingRow[]
  result.considered = rows.length

  const { data: emails, error: emailsError } = await supabase
    .from('email_messages')
    .select('table_booking_id, status, opened_at, clicked_at')
    .in('table_booking_id', ledgerIds)
    .eq('comm_type', CONFIRM_REMINDER_TEMPLATE_KEY)
  if (emailsError) throw emailsError

  const { data: texts, error: textsError } = await supabase
    .from('messages')
    .select('table_booking_id, template_key, status')
    .in('table_booking_id', ledgerIds)
    .in('template_key', [CONFIRM_REMINDER_TEMPLATE_KEY, CONFIRM_NUDGE_TEMPLATE_KEY])
  if (textsError) throw textsError

  // Any reminder email for the booking that was opened or clicked counts as seen.
  const opened = new Set<string>()
  for (const email of (emails ?? []) as Array<{ table_booking_id: string; opened_at: string | null; clicked_at: string | null }>) {
    if (email.opened_at || email.clicked_at) opened.add(email.table_booking_id)
  }
  const reminderBySms = new Set<string>()
  const nudged = new Set<string>()
  for (const text of (texts ?? []) as Array<{ table_booking_id: string; template_key: string; status: string | null }>) {
    if (text.status === 'failed') continue
    if (text.template_key === CONFIRM_NUDGE_TEMPLATE_KEY) nudged.add(text.table_booking_id)
    else reminderBySms.add(text.table_booking_id)
  }

  for (const row of rows) {
    const customer = row.customers
    const candidate: ConfirmNudgeCandidate = {
      status: row.status,
      bookingDate: row.booking_date,
      guestConfirmedAt: row.guest_confirmed_at,
      reminderClaimedToday: true,
      reminderSentThisRun: excluded.has(row.id),
      emailOpened: opened.has(row.id),
      reminderWentBySms: reminderBySms.has(row.id),
      alreadyNudged: nudged.has(row.id),
      customer: customer
        ? {
            phone: customer.mobile_e164 || customer.mobile_number || null,
            smsActive: customer.sms_status === 'active' && customer.sms_opt_in !== false,
          }
        : null,
    }

    const decision = decideConfirmNudge(candidate, todayIsoDate)
    if (!decision.send) {
      skip(decision.reason)
      continue
    }

    try {
      // Read the booking again just before the send: the guest may have answered or cancelled
      // since the list was read at the start of the run. A failed read sends nothing.
      const { data: fresh, error: freshError } = await supabase
        .from('table_bookings')
        .select('status, guest_confirmed_at')
        .eq('id', row.id)
        .maybeSingle()
      if (freshError || !fresh) throw new Error(`Could not re-read the booking before texting: ${freshError?.message ?? 'not found'}`)
      if (fresh.guest_confirmed_at) {
        skip('answered_meanwhile')
        continue
      }
      if (!CONFIRMABLE_BOOKING_STATUSES.includes(fresh.status as 'confirmed')) {
        skip('no_longer_confirmed')
        continue
      }

      const confirmLink = await mintConfirmLink(supabase, row, customer!.id)
      const sms: SendSmsAnswer = await sendSMS(
        customer!.mobile_e164 || customer!.mobile_number!,
        buildConfirmReminderText({
          firstName: customer!.first_name,
          bookingDate: row.booking_date,
          bookingTime: row.booking_time,
          partySize: row.party_size,
          confirmUrl: confirmLink.url,
        }),
        {
          customerId: customer!.id,
          // table_booking_id plus this template key is the SMS idempotency scope: one nudge per
          // booking, whatever the body. It also means SUSPEND_EVENT_SMS holds the text.
          metadata: { table_booking_id: row.id, template_key: CONFIRM_NUDGE_TEMPLATE_KEY },
        },
      )

      if (sms.success && sms.suppressed) {
        skip('already_nudged')
      } else if (sms.success) {
        result.sent += 1
      } else if (sms.code === 'idempotency_conflict') {
        // The key is held by an earlier nudge whose body differed (a fresh link): already done.
        skip('already_nudged')
      } else if (sms.code === 'sms_suspended') {
        // A kill switch the owner set on purpose is not a fault to alert on.
        skip('sms_suspended')
      } else {
        result.failed += 1
        result.failedReferences.push(row.booking_reference)
        logger.error('Table booking confirm nudge text was not sent', {
          metadata: {
            tableBookingId: row.id,
            bookingReference: row.booking_reference,
            code: sms.code ?? null,
            error: sms.error ?? null,
          },
        })
      }
    } catch (error) {
      result.failed += 1
      result.failedReferences.push(row.booking_reference)
      logger.error('Failed to send a table booking confirm nudge', {
        metadata: { tableBookingId: row.id, bookingReference: row.booking_reference, error: describeError(error) },
      })
    }
  }

  return result
}

/**
 * Tells the cron alert inbox which bookings a run could not reach. Called by the route, not by
 * the run record, because the run record keeps counts only and would drop the references.
 * Booking references are not personal data, so they are safe to put in the alert.
 */
export async function alertConfirmFailures(jobName: string, failedReferences: readonly string[]): Promise<void> {
  if (failedReferences.length === 0) return
  const references = failedReferences.join(', ')
  const delivered = await reportCronFailure(
    jobName,
    new Error(
      `The "are you still coming?" message did not reach ${failedReferences.length} booking(s): ${references}. ` +
        'The pub should ring these guests. The email is not retried.',
    ),
    { failedReferences: references },
  )
  if (!delivered) {
    logger.error('The confirm reminder failure alert was not delivered', {
      metadata: { jobName, failedReferences: references },
    })
  }
}
