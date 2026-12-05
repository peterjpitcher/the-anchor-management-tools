import { NextResponse } from 'next/server'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { sendPrivateBookingMessage } from '@/lib/private-bookings/messenger'
import { shouldHoldMoneyReminder } from '@/lib/private-bookings/reminder-day-guard'
import { loadPrivateBookingPaymentStatement } from '@/lib/private-bookings/payment-statement-loader'
import type { PrivateBookingPaymentStatement } from '@/lib/private-bookings/payment-statement'
import { BALANCE_REMINDER_EMAIL_AUTO_MARKER } from '@/lib/private-bookings/balance-reminders'
import { resolvePrivateBookingEmailRecipient } from '@/lib/private-bookings/email-recipient'
import { buildPrivateBookingMessageFacts } from '@/lib/private-bookings/message-catalogue'
import {
  buildBalanceReminderEmail,
  buildDepositReminderEmail,
  buildEventReminderEmail,
  buildReviewRequestEmail,
} from '@/lib/email/private-booking-emails'
import { PRIVATE_BOOKING_FEEDBACK_TEMPLATE_KEY } from '@/lib/private-bookings/feedback'
import { persistCronRunResult, recoverCronRunLock } from '@/lib/cron-run-results'
import { getSmartFirstName } from '@/lib/sms/bulk'
import { reportCronFailure } from '@/lib/cron/alerting'
import { createRunDeadline } from '@/lib/cron/run-deadline'
import { getGoogleReviewLink } from '@/lib/events/review-link'
import {
  getFirstVisitReviewEligibleCandidateKeys,
  reviewVisitCandidateKey,
} from '@/lib/sms/review-once'
import { sendPrivateBookingOutcomeEmail } from '@/lib/private-bookings/manager-notifications'
import {
  depositReminder7DayMessage,
  depositReminder3DayMessage,
  depositReminder1DayMessage,
  balanceReminder21DayMessage,
  balanceReminder15DayMessage,
  eventReminder1DayMessage,
  reviewRequestMessage,
} from '@/lib/private-bookings/messages'
import { isBookingDateTbd } from '@/lib/private-bookings/tbd-detection'
import { privateBookingPortalLink } from '@/lib/private-bookings/portal-link'
import { formatDateInLondon, londonVisitAtIso } from '@/lib/dateUtils'
import { daysUntilHoldExpiry } from '@/lib/private-bookings/hold-deadline'
import {
  classifyBalanceReminderWindow,
  classifyDepositReminderWindow,
  reminderDedupDateFilter,
} from '@/services/private-bookings/scheduled-sms'
import { settleWrite } from '@/lib/supabase/settle-write'
import { runHireAttentionCheck } from '@/services/private-bookings/attention'
import { confirmIfReady } from '@/services/private-bookings/confirmation'

// The daily private hire monitor has taken up to 9.2 seconds against the 15-second project
// default, and a run cut off skips that day's reminders and chasers until tomorrow (BK-212).
export const maxDuration = 300

const JOB_NAME = 'private-booking-monitor'
// Time kept back from maxDuration to record the run and send its alert after the passes stop.
const DEADLINE_MARGIN_MS = 30_000

/**
 * The bookings the balance, 1-day and outcome passes cover: confirmed ones, and drafts whose
 * deposit is paid (review BK-005). A paid deposit that could not confirm the booking (no room,
 * too many guests, a clash or a risk review) left it a draft, and a draft got no balance
 * reminder, no reminder the day before and no outcome email, although the guest had paid and
 * the event was going ahead.
 */
const LIVE_HIRE_STATUS_FILTER = 'status.eq.confirmed,and(status.eq.draft,deposit_paid_date.not.is.null)'
const LONDON_TZ = 'Europe/London'
const STALE_RUN_WINDOW_MINUTES = 30
const MAX_PRIVATE_BOOKING_SMS_PER_RUN = parsePositiveIntEnv('MAX_PRIVATE_BOOKING_SMS_PER_RUN', 120)
const PRIVATE_BOOKING_SEND_GUARD_WINDOW_MINUTES = parsePositiveIntEnv(
  'PRIVATE_BOOKING_SEND_GUARD_WINDOW_MINUTES',
  60
)
const PRIVATE_BOOKING_SEND_GUARD_LIMIT = parsePositiveIntEnv(
  'PRIVATE_BOOKING_SEND_GUARD_LIMIT',
  120
)
const PRIVATE_BOOKING_SEND_GUARD_ALLOW_SCHEMA_GAPS = parseBooleanEnv(
  'PRIVATE_BOOKING_SEND_GUARD_ALLOW_SCHEMA_GAPS',
  process.env.NODE_ENV !== 'production'
)
const PRIVATE_BOOKING_UPCOMING_EVENT_SMS_ENABLED = parseBooleanEnv(
  'PRIVATE_BOOKING_UPCOMING_EVENT_SMS_ENABLED',
  process.env.NODE_ENV !== 'production'
)
const PRIVATE_BOOKING_MONITOR_TEMPLATE_KEYS = [
  'private_booking_deposit_reminder_7day',
  'private_booking_deposit_reminder_3day',
  'private_booking_deposit_reminder_1day',
  'private_booking_balance_reminder_21day',
  'private_booking_balance_reminder_16day',
  'private_booking_balance_reminder_15day',
  'private_booking_balance_reminder_due',
  'private_booking_event_reminder_1d',
  'private_booking_expired',
  'private_booking_post_event_followup',
  'private_booking_review_request',
  PRIVATE_BOOKING_FEEDBACK_TEMPLATE_KEY
]

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function parseBooleanEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const normalized = raw.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return fallback
}

function chunkArray<T>(input: T[], size = 250): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < input.length; index += size) {
    chunks.push(input.slice(index, index + size))
  }
  return chunks
}

function getLondonRunKey(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: LONDON_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now)
}

/**
 * Each pass also reads the columns the email versions need (the address and the booking details
 * they print), because every reminder goes email first (P6).
 */
const EMAIL_FIRST_EXTRA_COLUMNS = ['contact_email', 'date_tbd', 'event_type', 'start_time', 'end_time', 'end_time_next_day', 'guest_count']

/**
 * The rows the passes read. Typed by hand because the column list is built at run time (see
 * withEmailColumns); every field a pass does not select is simply absent.
 */
type MonitorBookingRow = {
  id: string
  customer_id: string | null
  customer_first_name: string | null
  /** NOT NULL on private_bookings. */
  customer_name: string
  contact_phone: string | null
  contact_email?: string | null
  customer_mobile?: string | null
  event_date: string
  event_type?: string | null
  start_time?: string | null
  end_time?: string | null
  end_time_next_day?: boolean | null
  guest_count?: number | null
  date_tbd?: boolean | null
  internal_notes: string | null
  hold_expiry?: string | null
  deposit_amount?: number | null
  deposit_confirmed_at?: string | null
  deposit_paid_date?: string | null
  deposit_waived?: boolean | null
  total_amount?: number | null
  calculated_total?: number | null
  gross_total?: number | null
  balance_remaining?: number | null
  total_balance_paid?: number | null
  balance_due_date?: string | null
  final_payment_date?: string | null
  post_event_outcome?: string | null
  review_sms_sent_at?: string | null
  review_processed_at?: string | null
  status?: string | null
}

type MonitorRowsResult = { data: MonitorBookingRow[] | null }

function withEmailColumns(columns: string): string {
  const present = new Set(columns.split(',').map((column) => column.trim()))
  const extra = EMAIL_FIRST_EXTRA_COLUMNS.filter((column) => !present.has(column))
  return extra.length > 0 ? `${columns}, ${extra.join(', ')}` : columns
}

// Customer-facing dates must always carry the year and go through the shared
// London formatter (discovery 2026-07-08: year-less/relative-only dates were
// one source of the due-date confusion).
function formatLondonDate(value: string | Date): string {
  return formatDateInLondon(value, { day: 'numeric', month: 'long', year: 'numeric' })
}

/**
 * Reserve a send via the business idempotency key before any cron-driven SMS
 * fires. Key shape is `{booking_id}:{trigger_type}:{window_key}` — if another
 * run already claimed the same key, Postgres returns unique-violation 23505
 * and we skip cleanly. Returns true when the reservation succeeded (caller
 * should proceed with the send), false when we should skip.
 */
async function reserveCronSmsSend(
  supabase: ReturnType<typeof createAdminClient>,
  params: { bookingId: string; triggerType: string; windowKey: string }
): Promise<{ reserved: boolean; reason?: 'duplicate' | 'error' }> {
  const idempotencyKey = `${params.bookingId}:${params.triggerType}:${params.windowKey}`
  const { error } = await supabase
    .from('private_booking_send_idempotency')
    .insert({
      idempotency_key: idempotencyKey,
      booking_id: params.bookingId,
      trigger_type: params.triggerType,
      window_key: params.windowKey
    })

  if (!error) {
    return { reserved: true }
  }

  const pgError = error as { code?: string; message?: string }
  if (pgError?.code === '23505') {
    return { reserved: false, reason: 'duplicate' }
  }

  logger.error('Private booking idempotency reservation failed', {
    error: new Error(pgError?.message || 'idempotency insert failed'),
    metadata: {
      bookingId: params.bookingId,
      triggerType: params.triggerType,
      windowKey: params.windowKey,
      idempotencyKey,
      code: pgError?.code || null
    }
  })
  return { reserved: false, reason: 'error' }
}

function shouldAbortPrivateBookingSmsRun(result: unknown): boolean {
  const code = (result as any)?.code
  const logFailure = (result as any)?.logFailure === true
  // Fatal safety signals: loops must abort to avoid continued sends when dedupe/logging cannot be trusted.
  return (
    logFailure
    || code === 'logging_failed'
    || code === 'safety_unavailable'
    || code === 'idempotency_conflict'
  )
}

async function evaluatePrivateBookingSendGuard(
  supabase: ReturnType<typeof createAdminClient>
): Promise<{ blocked: boolean; recentCount: number; windowMinutes: number; limit: number }> {
  const windowMinutes = PRIVATE_BOOKING_SEND_GUARD_WINDOW_MINUTES
  const limit = PRIVATE_BOOKING_SEND_GUARD_LIMIT
  const sinceIso = new Date(Date.now() - windowMinutes * 60 * 1000).toISOString()

  const { count, error } = await (supabase.from('messages') as any)
    .select('id', { count: 'exact', head: true })
    .eq('direction', 'outbound')
    .in('template_key', PRIVATE_BOOKING_MONITOR_TEMPLATE_KEYS)
    .gte('created_at', sinceIso)

  if (error) {
    const pgError = error as { code?: string; message?: string }
    if (pgError?.code === '42703' || pgError?.code === '42P01') {
      if (PRIVATE_BOOKING_SEND_GUARD_ALLOW_SCHEMA_GAPS) {
        logger.warn('Private booking send guard skipped because schema is missing expected columns', {
          metadata: { error: pgError.message }
        })
        return { blocked: false, recentCount: 0, windowMinutes, limit }
      }

      logger.error('Private booking send guard blocked run because guard query schema is unavailable', {
        metadata: { error: pgError.message, windowMinutes, limit }
      })
      return { blocked: true, recentCount: limit, windowMinutes, limit }
    }
    throw error
  }

  const recentCount = count ?? 0
  return {
    blocked: recentCount >= limit,
    recentCount,
    windowMinutes,
    limit
  }
}

async function acquireCronRun(runKey: string) {
  const supabase = createAdminClient()
  const nowIso = new Date().toISOString()

  const { data, error } = await supabase
    .from('cron_job_runs')
    .insert({
      job_name: JOB_NAME,
      run_key: runKey,
      status: 'running',
      started_at: nowIso
    })
    .select('id')
    .single()

  if (data) {
    return { runId: data.id, supabase, skip: false }
  }

  const pgError = error as { code?: string; message?: string }

  if (pgError?.code !== '23505') {
    throw error
  }

  const { data: existing, error: fetchError } = await supabase
    .from('cron_job_runs')
    .select('id, status, started_at, finished_at')
    .eq('job_name', JOB_NAME)
    .eq('run_key', runKey)
    .maybeSingle()

  if (fetchError) {
    throw fetchError
  }

  if (!existing) {
    throw error
  }

  const startedAt = existing.started_at ? new Date(existing.started_at) : null
  const isStale =
    existing.status === 'running' &&
    startedAt !== null &&
    Date.now() - startedAt.getTime() > STALE_RUN_WINDOW_MINUTES * 60 * 1000

  if (existing.status === 'completed') {
    logger.info('Private booking monitor already completed for today', {
      metadata: { runKey, jobId: existing.id }
    })
    return { runId: existing.id, supabase, skip: true }
  }

  if (existing.status === 'running' && !isStale) {
    logger.info('Private booking monitor already running, skipping duplicate trigger', {
      metadata: { runKey, jobId: existing.id }
    })
    return { runId: existing.id, supabase, skip: true }
  }

  const { data: restarted, error: restartError } = await supabase
    .from('cron_job_runs')
    .update({
      status: 'running',
      started_at: nowIso,
      finished_at: null,
      error_message: null
    })
    .eq('id', existing.id)
    .select('id')
    .maybeSingle()

  if (restartError) {
    throw restartError
  }

  if (!restarted) {
    logger.warn('Private booking monitor restart update affected no rows; recovering lock', {
      metadata: { runKey, jobId: existing.id }
    })

    const recovered = await recoverCronRunLock(supabase, {
      jobName: JOB_NAME,
      runKey,
      nowIso,
      context: JOB_NAME,
      isRunStale: (startedAt) => {
        const startedAtMs = Date.parse(startedAt || '')
        if (!Number.isFinite(startedAtMs)) {
          return true
        }
        return Date.now() - startedAtMs > STALE_RUN_WINDOW_MINUTES * 60 * 1000
      }
    })

    if (
      recovered.result === 'already_completed' ||
      recovered.result === 'already_running' ||
      recovered.result === 'missing'
    ) {
      return { runId: recovered.runId ?? existing.id, supabase, skip: true }
    }

    return { runId: recovered.runId ?? existing.id, supabase, skip: false }
  }

  return { runId: restarted?.id ?? existing.id, supabase, skip: false }
}

async function resolveCronRunResult(
  supabase: ReturnType<typeof createAdminClient>,
  runId: string,
  status: 'completed' | 'failed',
  errorMessage?: string,
  result?: Record<string, unknown>
) {
  await persistCronRunResult(supabase, {
    runId,
    status,
    errorMessage,
    result,
    context: JOB_NAME
  })
}

export const dynamic = 'force-dynamic'
export const revalidate = 0

export async function GET(request: Request) {
  let runContext: { supabase: ReturnType<typeof createAdminClient>; runId: string; runKey: string } | null = null
  // BK-212: Vercel stops the function at maxDuration without warning, and the run key is the
  // London date, so a run cut off would skip the rest of the day's reminders with no record.
  // Each per-booking loop checks this first and stops cleanly; what it did not reach is kept in
  // cron_job_runs.result and emailed, and the run is marked failed so a second call the same
  // day picks up where it stopped (every send is claimed, so nothing goes twice).
  const deadline = createRunDeadline(Date.now() + maxDuration * 1000 - DEADLINE_MARGIN_MS)

  try {
    const authResult = authorizeCronRequest(request)

    if (!authResult.authorized) {
      console.error('Unauthorized request', authResult.reason)
      return new NextResponse('Unauthorized', { status: 401 })
    }

    const runKey = getLondonRunKey()
    const { supabase, runId, skip } = await acquireCronRun(runKey)
    runContext = { supabase, runId, runKey }

    if (skip) {
      return new NextResponse(
        JSON.stringify({ success: true, skipped: true }),
        { status: 200 }
      )
    }

    const guard = await evaluatePrivateBookingSendGuard(supabase)
    if (guard.blocked) {
      logger.error('Private booking monitor send guard tripped; run aborted', {
        metadata: {
          runKey,
          recentCount: guard.recentCount,
          limit: guard.limit,
          windowMinutes: guard.windowMinutes
        }
      })

      await resolveCronRunResult(supabase, runId, 'completed')
      return new NextResponse(
        JSON.stringify({
          success: true,
          skipped: true,
          reason: 'send_guard_blocked',
          runKey,
          guard
        }),
        { status: 200 }
      )
    }

    logger.info('Starting private booking monitor')

    const now = new Date()
    const stats = {
      remindersSent: 0,
      balanceRemindersSent: 0,
      eventRemindersSent: 0,
      privateFeedbackSmsSent: 0,
      postEventFollowupSent: 0,
      outcomeEmailsSent: 0,
      reviewRequestsSent: 0,
      postEventInspectionsFlagged: 0,
      hiresNeedingAttention: 0,
      draftsRechecked: 0,
      draftsAutoConfirmed: 0,
      hireAttentionEmailSent: false,
      smsCapReached: false
    }
    const totalSmsSent = () =>
      stats.remindersSent +
      stats.balanceRemindersSent +
      stats.eventRemindersSent +
      stats.privateFeedbackSmsSent +
      stats.postEventFollowupSent +
      stats.reviewRequestsSent
    const canSendMoreSms = () => totalSmsSent() < MAX_PRIVATE_BOOKING_SMS_PER_RUN

    // One automatic reminder a day to a booking (owner decision, 5 December 2026). A deposit and a
    // balance reminder cannot both be due for one booking (a deposit reminder needs an unpaid
    // draft, the balance pass needs a paid one), but this makes it certain: a booking reminded
    // earlier in this run, or whose record shows a money reminder already today, waits. A signing
    // reminder never holds these back, and a record that cannot be read does not either.
    const remindedThisRun = new Set<string>()
    const holdForEarlierReminder = async (bookingId: string): Promise<boolean> =>
      remindedThisRun.has(bookingId) || (await shouldHoldMoneyReminder({ bookingId, now }))
    const abortState = {
      safetyAborts: 0,
      aborted: false,
      abortReason: null as string | null,
      abortStage: null as string | null,
      abortBookingId: null as string | null,
      abortTriggerType: null as string | null,
      abortTemplateKey: null as string | null
    }

    function recordSafetyAbort(context: {
      stage: string
      bookingId?: string | null
      triggerType?: string | null
      templateKey?: string | null
      result?: unknown
      reason?: string
    }) {
      if (abortState.aborted) {
        return
      }

      const code = (context.result as any)?.code
      const logFailure = (context.result as any)?.logFailure === true
      const abortReason =
        context.reason || (typeof code === 'string' && code.length > 0 ? code : 'sms_safety_abort')

      abortState.safetyAborts += 1
      abortState.aborted = true
      abortState.abortReason = abortReason
      abortState.abortStage = context.stage
      abortState.abortBookingId = context.bookingId || null
      abortState.abortTriggerType = context.triggerType || null
      abortState.abortTemplateKey = context.templateKey || null

      logger.error('Aborting private booking monitor due to fatal SMS safety signal', {
        error: new Error(abortReason),
        metadata: {
          runKey,
          stage: context.stage,
          bookingId: context.bookingId || null,
          triggerType: context.triggerType || null,
          templateKey: context.templateKey || null,
          code: typeof code === 'string' ? code : null,
          logFailure
        }
      })
    }

    function maybeAbortFromSmsResult(
      result: unknown,
      context: { stage: string; bookingId?: string | null; triggerType?: string | null; templateKey?: string | null }
    ) {
      if (abortState.aborted) return
      if (!shouldAbortPrivateBookingSmsRun(result)) return
      recordSafetyAbort({ ...context, result })
    }

    if (!PRIVATE_BOOKING_UPCOMING_EVENT_SMS_ENABLED) {
      logger.info('Private booking monitor upcoming-event SMS sends are disabled; skipping balance + event reminders', {
        metadata: { runKey }
      })
    }

    // Three messaging flags used to steer this run, and all three were on from 15 September
    // 2026. Their off paths are gone (owner decision D16, 26 October 2026), so a settings read
    // that fails can no longer send these reminders back down a retired path:
    //  - email first (P6): reminders go by email when the booking has a usable address, and the
    //    text only if that email fails;
    //  - deposit confirmation: a draft whose deposit is still to be confirmed gets no deposit
    //    reminder, because the guest has not been told a deposit;
    //  - balance reminders by email: pass 3 emails a booking with a usable address straight away,
    //    listing the payments made, and marks every reminder it queues so the backlog queued
    //    before the switch is never sent (see balance-reminders.ts).

    // --- PASS 1: REMINDERS (Drafts - Catch-up Logic) ---
    // Find draft bookings where hold_expiry is approaching (<= 7 days)
    const draftColumns =
      'id, customer_first_name, customer_name, contact_phone, hold_expiry, event_date, customer_id, deposit_amount, internal_notes, deposit_confirmed_at, deposit_paid_date, deposit_waived'
    const draftsQuery = supabase
      .from('private_bookings')
      .select(withEmailColumns(draftColumns))
      .eq('status', 'draft')
      .gt('hold_expiry', now.toISOString()) // Not expired yet
      .not('hold_expiry', 'is', null)
      .not('deposit_confirmed_at', 'is', null)
    const { data: drafts, error: draftsError } = (await draftsQuery) as unknown as MonitorRowsResult & {
      error: { code?: string; message?: string } | null
    }
    if (draftsError) {
      // Nothing is sent, which is the safe side, but it must not pass quietly.
      logger.error('Private booking monitor: deposit reminder query failed', {
        metadata: { runKey, code: draftsError.code ?? null, message: draftsError.message ?? null },
      })
    }
    // Removed .not('contact_phone', 'is', null) to support fallback to customer record

    if (drafts) {
      // Batch-fetch mobile numbers for bookings that lack a contact_phone to avoid N+1 queries
      const missingPhoneCustomerIds = drafts
        .filter((b) => !b.contact_phone && b.customer_id)
        .map((b) => b.customer_id as string)

      const customerMobileById = new Map<string, string | null>()
      if (missingPhoneCustomerIds.length > 0) {
        const { data: customerRows } = await supabase
          .from('customers')
          .select('id, mobile_number')
          .in('id', missingPhoneCustomerIds)
        for (const row of customerRows ?? []) {
          customerMobileById.set(row.id, row.mobile_number ?? null)
        }
      }

      for (const booking of drafts) {
        if (deadline.timeIsUp('deposit_reminders', () => drafts.length - drafts.indexOf(booking))) break
        if (!canSendMoreSms()) {
          stats.smsCapReached = true
          break
        }
        if (!booking.hold_expiry) continue

        // The query already leaves these out; this keeps an unconfirmed deposit from ever being
        // chased if that filter is lost.
        if (booking.deposit_confirmed_at === null) continue

        // A paid or waived deposit is never chased (BK-068): moving a paid draft's date used to
        // set a new hold, and the guest was then reminded to pay money they had already paid.
        if (booking.deposit_paid_date || booking.deposit_waived === true) continue

        // Suppress reminders for bookings whose date is still TBD — the
        // messages would point at a placeholder date.
        if (isBookingDateTbd(booking)) continue

        const depositAmount = Number(booking.deposit_amount ?? 0)
        if (!Number.isFinite(depositAmount) || depositAmount <= 0) continue

        // Resolve phone number (fallback to pre-fetched customer mobile map)
        const contactPhone = booking.contact_phone || (booking.customer_id ? customerMobileById.get(booking.customer_id) ?? null : null)

        // A booking with no number can still be reminded by email: every deposit reminder sends
        // straight away (owner decision D16), so none waits for approval with no number to queue.
        if (!contactPhone) {
          const recipient = await resolvePrivateBookingEmailRecipient(booking, supabase)
          if (!recipient.usable) continue
        }

        // London calendar days, the count the preview and the reminder wording use (PB-BR-1). Elapsed
        // hours put every reminder a day late once holds ended at 23:59 on the deadline day (BK-009).
        const diffDays = daysUntilHoldExpiry(booking.hold_expiry, now)
        if (diffDays === null) continue

        const eventDateReadable = formatLondonDate(booking.event_date)
        const holdExpiryReadable = formatLondonDate(booking.hold_expiry)

        // Window key for idempotency: anchor on hold_expiry ISO date. Same
        // booking + same expiry day + same trigger = same send cycle. Also
        // written into queue metadata so the legacy dedup below re-arms when
        // the hold expiry moves.
        const holdExpiryWindowKey = booking.hold_expiry
          ? new Date(booking.hold_expiry).toISOString().slice(0, 10)
          : 'unknown'

        // Shared window classifier — also drives the Communications-tab
        // preview (scheduled-sms.ts), so the two can never drift.
        const depositTrigger = classifyDepositReminderWindow(diffDays)

        // 1. Check 7-Day Reminder (Window: 4-7 days)
        if (depositTrigger === 'deposit_reminder_7day') {
          if (!canSendMoreSms()) {
            stats.smsCapReached = true
            break
          }

          const triggerType = 'deposit_reminder_7day'
          const { count, error: duplicateCheckError } = await supabase
            .from('private_booking_sms_queue')
            .select('id', { count: 'exact', head: true })
            .eq('booking_id', booking.id)
            .eq('trigger_type', triggerType)
            // Re-arm on hold-expiry change: only a prior row for the SAME
            // expiry date (or a legacy row with no keyed date) blocks.
            .or(reminderDedupDateFilter('hold_expiry_date', holdExpiryWindowKey))
            .in('status', ['pending', 'approved', 'sent'])

          if (duplicateCheckError) {
            logger.warn('Skipping private booking 7-day reminder due to duplicate-check query failure', {
              metadata: {
                bookingId: booking.id,
                triggerType,
                runKey,
                error: duplicateCheckError.message
              }
            })
            continue
          }

          if ((count ?? 0) === 0) {
            if (await holdForEarlierReminder(booking.id)) continue

            const reservation = await reserveCronSmsSend(supabase, {
              bookingId: booking.id,
              triggerType,
              windowKey: holdExpiryWindowKey
            })
            if (!reservation.reserved) continue

            const messageBody = depositReminder7DayMessage({
              customerFirstName: booking.customer_first_name,
              eventDate: eventDateReadable,
              depositAmount,
              daysRemaining: diffDays,
              // States the deadline and varies the body so the sms-queue
              // body-identity dedup can't swallow a re-armed send after a
              // hold-expiry change.
              holdExpiry: holdExpiryReadable,
            })

            // Short, and ending 30 days after the event (BK-172, BK-204).
            const depositPageLink = await privateBookingPortalLink(booking)
            const result = await sendPrivateBookingMessage({
              sms: {
                booking_id: booking.id,
                trigger_type: triggerType,
                template_key: `private_booking_${triggerType}`,
                message_body: messageBody,
                customer_phone: contactPhone,
                customer_name: booking.customer_name,
                priority: 2,
                metadata: { hold_expiry_date: holdExpiryWindowKey }
              },
              booking,
              email: () => buildDepositReminderEmail({
                booking,
                paymentLink: depositPageLink,
                firstName: booking.customer_first_name,
                stage: '7day',
                depositAmount,
                holdExpiry: holdExpiryReadable,
                daysRemaining: diffDays,
              }),
              windowKey: holdExpiryWindowKey,
              facts: buildPrivateBookingMessageFacts(triggerType, booking),
            })

            if (result.error) {
              console.error(`Failed to queue 7-day reminder for booking ${booking.id}:`, result.error)
            } else if (result.sent) {
              stats.remindersSent++
              remindedThisRun.add(booking.id)
            }

            maybeAbortFromSmsResult(result, {
              stage: `pass1:${triggerType}`,
              bookingId: booking.id,
              triggerType,
              templateKey: `private_booking_${triggerType}`
            })

            if (abortState.aborted) {
              break
            }
          }
        }

        // 2. Check 3-Day Reminder (Window: 2-3 days) — SOP §10 hold reminders
        // run at 7, 3 and 1 days before expiry.
        if (depositTrigger === 'deposit_reminder_3day') {
          if (!canSendMoreSms()) {
            stats.smsCapReached = true
            break
          }

          const triggerType = 'deposit_reminder_3day'
          const { count, error: duplicateCheckError } = await supabase
            .from('private_booking_sms_queue')
            .select('id', { count: 'exact', head: true })
            .eq('booking_id', booking.id)
            .eq('trigger_type', triggerType)
            // Re-arm on hold-expiry change: only a prior row for the SAME
            // expiry date (or a legacy row with no keyed date) blocks.
            .or(reminderDedupDateFilter('hold_expiry_date', holdExpiryWindowKey))
            .in('status', ['pending', 'approved', 'sent'])

          if (duplicateCheckError) {
            logger.warn('Skipping private booking 3-day reminder due to duplicate-check query failure', {
              metadata: {
                bookingId: booking.id,
                triggerType,
                runKey,
                error: duplicateCheckError.message
              }
            })
            continue
          }

          if ((count ?? 0) === 0) {
            if (await holdForEarlierReminder(booking.id)) continue

            const reservation = await reserveCronSmsSend(supabase, {
              bookingId: booking.id,
              triggerType,
              windowKey: holdExpiryWindowKey
            })
            if (!reservation.reserved) continue

            const messageBody = depositReminder3DayMessage({
              customerFirstName: booking.customer_first_name,
              eventDate: eventDateReadable,
              depositAmount,
              // States the deadline and varies the body so the sms-queue
              // body-identity dedup can't swallow a re-armed send after a
              // hold-expiry change.
              holdExpiry: holdExpiryReadable,
            })

            // Waits for approval, as it always has; Send Now chooses the channel.
            // Short, and ending 30 days after the event (BK-172, BK-204).
            const depositPageLink = await privateBookingPortalLink(booking)
            const result = await sendPrivateBookingMessage({
              sms: {
                booking_id: booking.id,
                trigger_type: triggerType,
                template_key: `private_booking_${triggerType}`,
                message_body: messageBody,
                customer_phone: contactPhone,
                customer_name: booking.customer_name,
                priority: 2,
                metadata: { hold_expiry_date: holdExpiryWindowKey }
              },
              booking,
              email: () => buildDepositReminderEmail({
                booking,
                paymentLink: depositPageLink,
                firstName: booking.customer_first_name,
                stage: '3day',
                depositAmount,
                holdExpiry: holdExpiryReadable,
              }),
              windowKey: holdExpiryWindowKey,
              facts: buildPrivateBookingMessageFacts(triggerType, booking),
            })

            if (result.error) {
              console.error(`Failed to queue 3-day reminder for booking ${booking.id}:`, result.error)
            } else if (result.sent) {
              stats.remindersSent++
              remindedThisRun.add(booking.id)
            }

            maybeAbortFromSmsResult(result, {
              stage: `pass1:${triggerType}`,
              bookingId: booking.id,
              triggerType,
              templateKey: `private_booking_${triggerType}`
            })

            if (abortState.aborted) {
              break
            }
          }
        }

        // 3. Check 1-Day Reminder (Window: <= 1 day)
        if (depositTrigger === 'deposit_reminder_1day') {
          if (!canSendMoreSms()) {
            stats.smsCapReached = true
            break
          }

          const triggerType = 'deposit_reminder_1day'
          const { count, error: duplicateCheckError } = await supabase
            .from('private_booking_sms_queue')
            .select('id', { count: 'exact', head: true })
            .eq('booking_id', booking.id)
            .eq('trigger_type', triggerType)
            // Re-arm on hold-expiry change: only a prior row for the SAME
            // expiry date (or a legacy row with no keyed date) blocks.
            .or(reminderDedupDateFilter('hold_expiry_date', holdExpiryWindowKey))
            .in('status', ['pending', 'approved', 'sent'])

          if (duplicateCheckError) {
            logger.warn('Skipping private booking 1-day reminder due to duplicate-check query failure', {
              metadata: {
                bookingId: booking.id,
                triggerType,
                runKey,
                error: duplicateCheckError.message
              }
            })
            continue
          }

          if ((count ?? 0) === 0) {
            if (await holdForEarlierReminder(booking.id)) continue

            const reservation = await reserveCronSmsSend(supabase, {
              bookingId: booking.id,
              triggerType,
              windowKey: holdExpiryWindowKey
            })
            if (!reservation.reserved) continue

            const messageBody = depositReminder1DayMessage({
              customerFirstName: booking.customer_first_name,
              eventDate: eventDateReadable,
              depositAmount,
              // States the deadline and varies the body so the sms-queue
              // body-identity dedup can't swallow a re-armed send after a
              // hold-expiry change.
              holdExpiry: holdExpiryReadable,
            })

            // Short, and ending 30 days after the event (BK-172, BK-204).
            const depositPageLink = await privateBookingPortalLink(booking)
            const result = await sendPrivateBookingMessage({
              sms: {
                booking_id: booking.id,
                trigger_type: triggerType,
                template_key: `private_booking_${triggerType}`,
                message_body: messageBody,
                customer_phone: contactPhone,
                customer_name: booking.customer_name,
                priority: 2,
                metadata: { hold_expiry_date: holdExpiryWindowKey }
              },
              booking,
              email: () => buildDepositReminderEmail({
                booking,
                paymentLink: depositPageLink,
                firstName: booking.customer_first_name,
                stage: '1day',
                depositAmount,
                holdExpiry: holdExpiryReadable,
              }),
              windowKey: holdExpiryWindowKey,
              facts: buildPrivateBookingMessageFacts(triggerType, booking),
            })

            if (result.error) {
              console.error(`Failed to queue 1-day reminder for booking ${booking.id}:`, result.error)
            } else if (result.sent) {
              stats.remindersSent++
              remindedThisRun.add(booking.id)
            }

            maybeAbortFromSmsResult(result, {
              stage: `pass1:${triggerType}`,
              bookingId: booking.id,
              triggerType,
              templateKey: `private_booking_${triggerType}`
            })

            if (abortState.aborted) {
              break
            }
          }
        }
      }
    }

    // Hold expiry is handled by the dedicated private-bookings-expire-holds cron

    if (!abortState.aborted && PRIVATE_BOOKING_UPCOMING_EVENT_SMS_ENABLED) {
      // --- PASS 3: BALANCE & FINAL DETAILS REMINDERS (Confirmed) ---
      // Two reminders (owner decision, 5 December 2026): about a week before the balance &
      // final-details due date (event minus 14 days) and the day before it. Bookings
      // created inside the window get the next relevant reminder immediately. Once the
      // deadline has passed there is NO automated chasing: overdue balances surface in the
      // weekly digest and dashboard for General Manager review.

      const todayLondonIso = getLondonRunKey(now)
      const dueWindowEnd = new Date(now);
      dueWindowEnd.setDate(now.getDate() + 7);
      const dueWindowEndIso = getLondonRunKey(dueWindowEnd)

      const { data: confirmedBookings } = (await supabase
        .from('private_bookings_with_details')
        .select(
          withEmailColumns('id, customer_first_name, customer_name, contact_phone, customer_mobile, event_date, total_amount, calculated_total, gross_total, balance_remaining, total_balance_paid, deposit_amount, balance_due_date, final_payment_date, customer_id, internal_notes')
        )
        .or(LIVE_HIRE_STATUS_FILTER)
        .not('balance_due_date', 'is', null)
        .gte('balance_due_date', todayLondonIso) // due today or later — never chase past-due
        .lte('balance_due_date', dueWindowEndIso)) as unknown as MonitorRowsResult // within 7 days of the deadline
      // Removed .not('contact_phone', 'is', null) to allow fallback

      if (confirmedBookings) {
        const toDayNumber = (isoDate: string): number =>
          Math.floor(Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`) / 86400000)

        for (const booking of confirmedBookings) {
          if (deadline.timeIsUp('balance_reminders', () => confirmedBookings.length - confirmedBookings.indexOf(booking))) break
          if (!canSendMoreSms()) {
            stats.smsCapReached = true
            break
          }

          // Suppress for TBD bookings — no meaningful date to reference.
          if (isBookingDateTbd(booking)) continue

          // Resolve phone number (fallback to customer record)
          const contactPhone = booking.contact_phone || booking.customer_mobile

          // A booking with no number is still reminded when it has a usable email address. With
          // neither, it is skipped.
          let emailOnly = false
          if (!contactPhone) {
            const recipient = await resolvePrivateBookingEmailRecipient(booking, supabase)
            if (!recipient.usable) continue
            emailOnly = true
          }

          // Simple balance check: if final payment date is set, assume paid.
          const isPaid = !!booking.final_payment_date;
          if (isPaid) continue

          if (!booking.balance_due_date) continue
          const daysUntilDue = toDayNumber(String(booking.balance_due_date)) - toDayNumber(todayLondonIso)

          // Shared window classifier — also drives the Communications-tab
          // preview (scheduled-sms.ts), so the two can never drift.
          const triggerType = classifyBalanceReminderWindow(daysUntilDue)
          if (!triggerType) continue

          // Window key: the due date — one send cycle per trigger per
          // deadline. Written into queue metadata so the legacy dedup below
          // re-arms when the deadline moves.
          const balanceWindowKey = String(booking.balance_due_date).slice(0, 10)

          // Customer-payable total is VAT-inclusive (stored prices are net)
          const totalAmount = Number(booking.gross_total ?? booking.calculated_total ?? booking.total_amount ?? 0)
          // Booking and damage deposit — separate from event balance
          const viewBalanceRemaining = Number(booking.balance_remaining)
          const balanceDue = Number.isFinite(viewBalanceRemaining)
            ? Math.max(viewBalanceRemaining, 0)
            : Math.max(totalAmount, 0)
          if (!Number.isFinite(balanceDue) || balanceDue <= 0) continue

          const eventDateReadable = formatLondonDate(booking.event_date);
          const dueDateReadable = formatLondonDate(booking.balance_due_date)

          // Two stages only (owner decision, 5 December 2026): the first reminder and the day before.
          const balanceMessageInput = {
            customerFirstName: booking.customer_first_name,
            eventDate: eventDateReadable,
            balanceAmount: balanceDue,
            balanceDueDate: dueDateReadable,
          }
          const messageBody =
            triggerType === 'balance_reminder_21day'
              ? balanceReminder21DayMessage(balanceMessageInput)
              : balanceReminder15DayMessage(balanceMessageInput)

          // Check duplicate via the sms queue (legacy dedup).
          const { count, error: duplicateCheckError } = await supabase
            .from('private_booking_sms_queue')
            .select('id', { count: 'exact', head: true })
            .eq('booking_id', booking.id)
            .eq('trigger_type', triggerType)
            // Re-arm on due-date change: only a prior row for the SAME
            // deadline (or a legacy row with no keyed date) blocks.
            .or(reminderDedupDateFilter('balance_due_date', balanceWindowKey))
            .in('status', ['pending', 'approved', 'sent']);

          if (duplicateCheckError) {
            logger.warn('Skipping private booking balance reminder due to duplicate-check query failure', {
              metadata: {
                bookingId: booking.id,
                triggerType,
                runKey,
                error: duplicateCheckError.message
              }
            })
            continue
          }

          if ((count ?? 0) > 0) continue

          if (!canSendMoreSms()) {
            stats.smsCapReached = true
            break
          }

          // Balance reminders by email: the email lists the payments made, so it goes straight away
          // only with a statement whose figures agree with the balance above. If that cannot be
          // read the text waits for approval as it always has; with no number to queue it for, the
          // booking is left for the next run rather than reserved and missed.
          let statement: PrivateBookingPaymentStatement | null = null
          const loaded = await loadPrivateBookingPaymentStatement({
            bookingId: booking.id,
            eventTotal: totalAmount,
            balanceDue,
            client: supabase,
          })
          if (loaded.ok) {
            statement = loaded.statement
          } else if (emailOnly) {
            continue
          }
          const emailStraightAway = statement !== null

          if (await holdForEarlierReminder(booking.id)) continue

          const reservation = await reserveCronSmsSend(supabase, {
            bookingId: booking.id,
            triggerType,
            windowKey: balanceWindowKey
          })
          if (!reservation.reserved) continue

          // With a usable address and a statement that adds up, the email goes now and the text is
          // queued for approval only if the email fails. Otherwise both wait for approval, and
          // Send Now chooses the channel.
          const balanceStage = triggerType === 'balance_reminder_21day' ? '21day' : '15day'
          const result = await sendPrivateBookingMessage({
            sms: {
              booking_id: booking.id,
              trigger_type: triggerType,
              template_key: `private_booking_${triggerType}`,
              message_body: messageBody,
              customer_phone: contactPhone,
              customer_name: booking.customer_name,
              customer_id: booking.customer_id ?? undefined,
              priority: 1,
              metadata: {
                balance_due_date: balanceWindowKey,
                [BALANCE_REMINDER_EMAIL_AUTO_MARKER]: true,
              }
            },
            booking: { id: booking.id, customer_id: booking.customer_id, contact_email: booking.contact_email },
            email: () => buildBalanceReminderEmail({
              booking: { ...booking, id: booking.id },
              firstName: booking.customer_first_name,
              stage: balanceStage,
              balanceAmount: balanceDue,
              balanceDueDate: dueDateReadable,
              payments: statement,
            }),
            windowKey: balanceWindowKey,
            facts: buildPrivateBookingMessageFacts(triggerType, booking, { balanceAmount: balanceDue }),
            emailEvenWhenTextNeedsApproval: emailStraightAway,
          });

          if (result.error) {
            console.error(`Failed to queue balance reminder for booking ${booking.id}:`, result.error);
          } else if (result.sent) {
            stats.balanceRemindersSent++;
            remindedThisRun.add(booking.id);
          }

          maybeAbortFromSmsResult(result, {
            stage: `pass3:${triggerType}`,
            bookingId: booking.id,
            triggerType,
            templateKey: `private_booking_${triggerType}`
          })

          if (abortState.aborted) {
            break
          }
        }
      }
    }

    if (!abortState.aborted && PRIVATE_BOOKING_UPCOMING_EVENT_SMS_ENABLED) {
      // --- PASS 4: EVENT REMINDER (Confirmed - 1 day before) ---
      const tomorrow = new Date(now)
      tomorrow.setDate(now.getDate() + 1)
      const tomorrowLondon = getLondonRunKey(tomorrow)

      const { data: tomorrowBookings } = (await supabase
        .from('private_bookings')
        .select(withEmailColumns('id, customer_first_name, customer_name, contact_phone, start_time, guest_count, event_date, customer_id, internal_notes'))
        .or(LIVE_HIRE_STATUS_FILTER)
        .eq('event_date', tomorrowLondon)) as unknown as MonitorRowsResult

      if (tomorrowBookings) {
        for (const booking of tomorrowBookings) {
          if (deadline.timeIsUp('event_reminders', () => tomorrowBookings.length - tomorrowBookings.indexOf(booking))) break
          if (!canSendMoreSms()) {
            stats.smsCapReached = true
            break
          }

          // Canonical TBD-detection helper (replaces the inline string match).
          if (isBookingDateTbd(booking)) continue

          const triggerType = 'event_reminder_1d'

          const { count, error: duplicateCheckError } = await supabase
            .from('private_booking_sms_queue')
            .select('id', { count: 'exact', head: true })
            .eq('booking_id', booking.id)
            .eq('trigger_type', triggerType)
            .in('status', ['pending', 'approved', 'sent'])

          if (duplicateCheckError) {
            logger.warn('Skipping private booking event reminder due to duplicate-check query failure', {
              metadata: {
                bookingId: booking.id,
                triggerType,
                runKey,
                error: duplicateCheckError.message
              }
            })
            continue
          }

          if ((count ?? 0) > 0) continue

          const eventReminderWindowKey = new Date(booking.event_date).toISOString().slice(0, 10)
          const reservation = await reserveCronSmsSend(supabase, {
            bookingId: booking.id,
            triggerType,
            windowKey: eventReminderWindowKey
          })
          if (!reservation.reserved) continue

          const rawFirstName = booking.customer_first_name || booking.customer_name?.split(' ')[0]
          const guestPart = booking.guest_count
            ? `for your ${booking.guest_count} ${booking.guest_count === 1 ? 'guest' : 'guests'}`
            : ''

          const messageBody = eventReminder1DayMessage({
            customerFirstName: rawFirstName,
            guestPart,
          })

          const result = await sendPrivateBookingMessage({
            sms: {
              booking_id: booking.id,
              trigger_type: triggerType,
              template_key: `private_booking_${triggerType}`,
              message_body: messageBody,
              customer_phone: booking.contact_phone,
              customer_name: booking.customer_name,
              customer_id: booking.customer_id ?? undefined,
              priority: 3
            },
            booking,
            email: () => buildEventReminderEmail({ booking, firstName: rawFirstName }),
            windowKey: eventReminderWindowKey,
            facts: buildPrivateBookingMessageFacts(triggerType, booking),
          })

          if (result.error) {
            console.error(`Failed to queue event reminder for booking ${booking.id}:`, result.error)
          } else if (result.sent) {
            stats.eventRemindersSent++
          }

          maybeAbortFromSmsResult(result, {
            stage: `pass4:${triggerType}`,
            bookingId: booking.id,
            triggerType,
            templateKey: `private_booking_${triggerType}`
          })

          if (abortState.aborted) {
            break
          }
        }
      }
    }

    // --- PASS 5a: OUTCOME EMAIL (morning after a confirmed event) ---
    // Replaces the legacy "review SMS on the morning after" flow. Instead of
    // sending an SMS directly, email the manager with three one-click outcome
    // links (went_well / issues / skip). Pass 5b is responsible for the
    // customer-facing review SMS, gated on the manager's chosen outcome.
    if (!abortState.aborted && PRIVATE_BOOKING_UPCOMING_EVENT_SMS_ENABLED) {
      const yesterdayLondon = getLondonRunKey(new Date(now.getTime() - 24 * 60 * 60 * 1000))

      const { data: eligibleForEmail } = await supabase
        .from('private_bookings')
        .select(
          'id, customer_name, customer_first_name, event_date, guest_count, status, post_event_outcome, outcome_email_sent_at, internal_notes'
        )
        .eq('event_date', yesterdayLondon)
        .or(LIVE_HIRE_STATUS_FILTER)
        .eq('post_event_outcome', 'pending')
        .is('outcome_email_sent_at', null)

      if (eligibleForEmail && eligibleForEmail.length > 0) {
        for (const booking of eligibleForEmail) {
          if (deadline.timeIsUp('outcome_emails', () => eligibleForEmail.length - eligibleForEmail.indexOf(booking))) break
          if (isBookingDateTbd(booking)) continue

          const rawFirstName = booking.customer_first_name || booking.customer_name?.split(' ')[0]
          const displayFirstName = getSmartFirstName(rawFirstName)
          const eventDateReadable = booking.event_date
            ? formatLondonDate(booking.event_date)
            : 'the event date'

          // Atomic claim BEFORE sending: only proceed if this cron run wins the
          // WHERE outcome_email_sent_at IS NULL gate. Concurrent cron runs lose
          // the claim and skip silently — prevents duplicate manager emails.
          const claimedAt = new Date().toISOString()
          const { data: claimed, error: claimErr } = await supabase
            .from('private_bookings')
            .update({ outcome_email_sent_at: claimedAt })
            .eq('id', booking.id)
            .is('outcome_email_sent_at', null)
            .select('id')
            .maybeSingle()

          if (claimErr) {
            logger.error('Private booking outcome email claim failed', {
              error: new Error(claimErr.message || 'outcome claim failed'),
              metadata: { bookingId: booking.id }
            })
            continue
          }

          if (!claimed) {
            // Another cron run already claimed this booking. Silent skip.
            continue
          }

          const emailResult = await sendPrivateBookingOutcomeEmail({
            bookingId: booking.id,
            customerName: booking.customer_name || 'the guest',
            customerFirstName: displayFirstName || 'there',
            eventDate: eventDateReadable,
            guestCount: booking.guest_count ?? null
          })

          if (emailResult.success) {
            stats.outcomeEmailsSent++
          } else {
            // Claim already stamped; leave it. A failed email is rare (Microsoft
            // Graph is stable) and automatic retry could duplicate when the
            // original eventually delivers. The 14-day stale-pending-outcomes
            // report surfaces these so ops can manually clear the claim if
            // needed. Silent retry is not safe here.
            logger.error('Private booking outcome email failed — claim retained', {
              error: new Error(emailResult.error || 'outcome email failed'),
              metadata: {
                bookingId: booking.id,
                claimedAt,
                manualRecovery: 'reset outcome_email_sent_at to null to retry'
              }
            })
          }
        }
      }
    }

    // --- PASS 5b: REVIEW SMS (gated on manager's went_well outcome) ---
    // Only fires when the manager has explicitly clicked "went well" on the
    // outcome email. Independent of Pass 5a so a late outcome click still
    // triggers an SMS on the next cron run, as long as the event was within
    // the 14-day review window.
    if (!abortState.aborted && PRIVATE_BOOKING_UPCOMING_EVENT_SMS_ENABLED) {
      const today = getLondonRunKey(new Date())
      const fourteenDaysAgo = getLondonRunKey(new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000))

      const { data: eligibleForReview } = (await supabase
        .from('private_bookings')
        .select(
          withEmailColumns('id, customer_id, customer_first_name, customer_name, contact_phone, event_date, start_time, post_event_outcome, review_sms_sent_at, review_processed_at, status, internal_notes')
        )
        .eq('post_event_outcome', 'went_well')
        .is('review_sms_sent_at', null)
        .neq('status', 'cancelled')
        .gte('event_date', fourteenDaysAgo)
        .lte('event_date', today)) as unknown as MonitorRowsResult

      const unprocessedReviewBookings = (eligibleForReview ?? []).filter(
        (booking) => !booking.review_processed_at
      )

      if (unprocessedReviewBookings.length > 0) {
        let firstVisitEligibleKeys = new Set<string>()

        try {
          firstVisitEligibleKeys = await getFirstVisitReviewEligibleCandidateKeys(
            unprocessedReviewBookings.map((booking) => ({
              channel: 'private',
              bookingId: booking.id,
              customerId: booking.customer_id,
              visitAt: londonVisitAtIso(booking.event_date, booking.start_time),
            })),
            supabase,
          )
        } catch (error) {
          logger.error('Failed loading private booking review first-visit eligibility', {
            error: error instanceof Error ? error : new Error(String(error)),
            metadata: {
              bookingCount: unprocessedReviewBookings.length,
            },
          })
          recordSafetyAbort({
            stage: 'pass5b:first_visit',
            triggerType: 'review_request',
            templateKey: 'private_booking_review_request',
            reason: 'first_visit_lookup_failed',
          })
        }

        const reviewLink = await getGoogleReviewLink(supabase)

        for (const booking of unprocessedReviewBookings) {
          if (deadline.timeIsUp('review_requests', () => unprocessedReviewBookings.length - unprocessedReviewBookings.indexOf(booking))) break
          if (abortState.aborted) break
          if (!canSendMoreSms()) {
            stats.smsCapReached = true
            break
          }

          if (isBookingDateTbd(booking)) continue
          if (!booking.event_date) continue

          const eventDateIso = booking.event_date.slice(0, 10)

          if (!firstVisitEligibleKeys.has(reviewVisitCandidateKey({ channel: 'private', bookingId: booking.id }))) {
            const nowIso = new Date().toISOString()
            await settleWrite(
              supabase
                .from('private_bookings')
                .update({ review_processed_at: nowIso, updated_at: nowIso })
                .eq('id', booking.id)
                .is('review_sms_sent_at', null),
              {
                table: 'private_bookings',
                what: 'Marking the suppressed review SMS as processed',
                ids: { bookingId: booking.id },
                note: 'the booking may be picked up again on the next run'
              }
            )
            logger.info('Private booking review SMS suppressed: not customer first visit', {
              metadata: { bookingId: booking.id, customerId: booking.customer_id }
            })
            continue
          }

          // Atomic claim on review_sms_sent_at FIRST — only one cron run can
          // "win" the right to send for a booking. Survives cron double-fire.
          const reviewClaimedAt = new Date().toISOString()
          const { data: reviewClaim, error: reviewClaimErr } = await supabase
            .from('private_bookings')
            .update({
              review_sms_sent_at: reviewClaimedAt,
              review_processed_at: reviewClaimedAt
            })
            .eq('id', booking.id)
            .is('review_sms_sent_at', null)
            .select('id')
            .maybeSingle()

          if (reviewClaimErr) {
            logger.warn('Private booking review SMS claim failed', {
              metadata: { bookingId: booking.id, error: reviewClaimErr.message }
            })
            continue
          }

          // Lost the column race to another cron run — skip cleanly.
          if (!reviewClaim) continue

          // Business idempotency key — second layer of defence alongside the
          // column claim above. Lets ops trace duplicates if they ever occur.
          const reservation = await reserveCronSmsSend(supabase, {
            bookingId: booking.id,
            triggerType: 'review_request',
            windowKey: eventDateIso
          })
          if (!reservation.reserved) {
            // We won the column-level claim but another process already
            // reserved the same (booking, trigger, window) idempotency key —
            // which means the SMS was already sent (or is being sent) in a
            // concurrent run. Fail safe by skipping; the column claim stays
            // set so the same SMS cannot be re-sent by this column path.
            logger.info('Private booking review SMS skipped: idempotency key already reserved', {
              metadata: {
                bookingId: booking.id,
                triggerType: 'review_request',
                windowKey: eventDateIso,
                reason: reservation.reason ?? 'duplicate'
              }
            })
            continue
          }

          const eventDateReadable = formatLondonDate(booking.event_date)

          const messageBody = reviewRequestMessage({
            customerFirstName: booking.customer_first_name,
            eventDate: eventDateReadable,
            reviewLink
          })

          const sendResult = await sendPrivateBookingMessage({
            sms: {
              booking_id: booking.id,
              trigger_type: 'review_request',
              template_key: 'private_booking_review_request',
              message_body: messageBody,
              customer_phone: booking.contact_phone,
              customer_name: booking.customer_name || 'Guest',
              customer_id: booking.customer_id ?? undefined,
              priority: 3,
              metadata: {
                template: 'private_booking_review_request',
                event_date: eventDateIso,
                review_link_target: reviewLink
              }
            },
            booking,
            email: () => buildReviewRequestEmail({ booking, firstName: booking.customer_first_name, reviewLink }),
            windowKey: eventDateIso,
            facts: buildPrivateBookingMessageFacts('review_request', booking),
          })

          if (sendResult.error) {
            logger.warn('Failed to queue private booking review SMS', {
              metadata: {
                bookingId: booking.id,
                error: sendResult.error,
                code: typeof (sendResult as { code?: string }).code === 'string'
                  ? (sendResult as { code?: string }).code
                  : null
              }
            })
          } else if (sendResult.sent) {
            stats.reviewRequestsSent++
          }

          maybeAbortFromSmsResult(sendResult, {
            stage: 'pass5b:review_request',
            bookingId: booking.id,
            triggerType: 'review_request',
            templateKey: 'private_booking_review_request'
          })

          if (abortState.aborted) break
        }
      }
    }

    // --- PASS 6: POST-EVENT DEPOSIT INSPECTION (SOP §25) ---
    // Events that have happened with a paid deposit and no refund decision yet
    // enter the 48-hour inspection window: flag post_event_status =
    // 'awaiting_inspection' for the staff workflow. Internal only — no
    // customer comms. Capped at 50 bookings per run.
    if (!abortState.aborted) {
      const inspectionToday = getLondonRunKey(new Date())
      const { data: inspectionDue, error: inspectionError } = await supabase
        .from('private_bookings')
        .select('id, status, event_date, invoice_deposit_treatment')
        .or(`status.eq.completed,and(status.eq.confirmed,event_date.lt.${inspectionToday})`)
        .not('deposit_paid_date', 'is', null)
        .is('deposit_refund_status', null)
        .is('post_event_status', null)
        .limit(50)

      if (inspectionError) {
        logger.error('Post-event inspection pass query failed', {
          error: new Error(inspectionError.message)
        })
      } else {
        for (const booking of inspectionDue ?? []) {
          if (deadline.timeIsUp('post_event_inspections', () => (inspectionDue ?? []).length - (inspectionDue ?? []).indexOf(booking))) break
          // A deposit an invoice put against the bill is not held, so there is nothing to inspect
          // or return (BK-062): the close-out records it as applied.
          if ((booking as { invoice_deposit_treatment?: string | null }).invoice_deposit_treatment === 'deducted') continue
          const { data: flaggedRow, error: flagError } = await supabase
            .from('private_bookings')
            .update({ post_event_status: 'awaiting_inspection', updated_at: new Date().toISOString() })
            .eq('id', booking.id)
            .is('post_event_status', null)
            .select('id')
            .maybeSingle()

          if (flagError) {
            logger.error('Failed to flag booking for post-event inspection', {
              error: new Error(flagError.message),
              metadata: { bookingId: booking.id }
            })
            continue
          }
          // Another run won the claim — skip cleanly.
          if (!flaggedRow) continue

          const { error: inspectionAuditError } = await supabase
            .from('private_booking_audit')
            .insert({
              booking_id: booking.id,
              action: 'post_event_inspection_due',
              field_name: 'post_event_status',
              new_value: 'awaiting_inspection',
              metadata: { event_date: booking.event_date, source: JOB_NAME }
            })
          if (inspectionAuditError) {
            logger.error('Failed to audit post-event inspection flag', {
              error: new Error(inspectionAuditError.message),
              metadata: { bookingId: booking.id }
            })
          }

          stats.postEventInspectionsFlagged++
        }
      }
    }

    // --- PASS 7: RE-CHECK PAID OR WAIVED DRAFTS (safety net) ---
    // A draft with its deposit settled is confirmed the moment its last blocker clears
    // (confirmation.ts), by whatever clears it. This catches the ones that slipped past: a change
    // made some other way, or a re-check that failed on the day. confirmIfReady never throws, and
    // nothing here can fail the run. Capped at 100 a day.
    try {
      const recheckToday = getLondonRunKey(now)
      const { data: settledDrafts, error: settledDraftsError } = await supabase
        .from('private_bookings')
        .select('id')
        .eq('status', 'draft')
        .or('deposit_paid_date.not.is.null,deposit_waived.eq.true')
        .gte('event_date', recheckToday)
        .or('date_tbd.is.null,date_tbd.eq.false')
        .order('event_date', { ascending: true })
        .limit(100)
      if (settledDraftsError) {
        logger.error('Settled drafts re-check query failed', {
          error: new Error(settledDraftsError.message),
          metadata: { runKey },
        })
      } else {
        const draftsToCheck = (settledDrafts ?? []) as Array<{ id: string }>
        for (const draft of draftsToCheck) {
          if (deadline.timeIsUp('draft_recheck', () => draftsToCheck.length - draftsToCheck.indexOf(draft))) break
          stats.draftsRechecked++
          const outcome = await confirmIfReady(draft.id, 'daily_recheck')
          if (outcome.confirmed) stats.draftsAutoConfirmed++
        }
      }
    } catch (recheckError) {
      logger.error('Settled drafts re-check threw', {
        error: recheckError instanceof Error ? recheckError : new Error(String(recheckError)),
        metadata: { runKey },
      })
    }

    // --- DAILY CHECK: PRIVATE HIRES NEEDING ATTENTION (manager email) ---
    // Review BK-005 and BK-007: a paid hire left as a draft, or a live hire with no room, no guest
    // count or more guests than its rooms hold, is emailed to the manager every morning until it
    // is sorted out. Internal only, no customer message, so it runs whatever the SMS passes did.
    // It never fails the run: a problem here is logged and the other passes stand.
    try {
      const attention = await runHireAttentionCheck({ todayIso: getLondonRunKey(now), now, db: supabase })
      stats.hiresNeedingAttention = attention.listed
      stats.hireAttentionEmailSent = attention.emailed
      if (attention.error) {
        logger.error('Private hire attention check failed', {
          error: new Error(attention.error),
          metadata: { runKey, listed: attention.listed },
        })
      }
    } catch (attentionError) {
      logger.error('Private hire attention check threw', {
        error: attentionError instanceof Error ? attentionError : new Error(String(attentionError)),
        metadata: { runKey },
      })
    }

    logger.info('Private booking monitor completed', {
      metadata: { stats }
    })
    const timeUp = deadline.summary()
    const timeUpMessage = timeUp
      ? `Stopped at its time limit in ${timeUp.stoppedIn}; what it did not reach waits for the next run`
      : undefined
    await resolveCronRunResult(
      supabase,
      runId,
      abortState.aborted || timeUp ? 'failed' : 'completed',
      abortState.aborted ? abortState.abortReason || 'sms_safety_abort' : timeUpMessage,
      timeUp ? { deadline: timeUp, stats } : undefined
    )
    if (timeUp) {
      logger.error('Private booking monitor stopped at its time limit', {
        error: new Error(timeUpMessage),
        metadata: { runKey, deadline: timeUp }
      })
      await reportCronFailure(JOB_NAME, new Error(timeUpMessage), {
        stoppedIn: timeUp.stoppedIn,
        skipped: timeUp.skipped
          .map((entry) => `${entry.stage}: ${entry.items === null ? 'whole stage' : `${entry.items} booking(s)`}`)
          .join('; '),
        whatToDo: 'It needs a second run today to finish, because some reminders are only due today. The GitHub cron-jobs workflow calls it again at 10:30 UTC, and it can be run by hand from that workflow. Sends are claimed one by one, so a second run repeats none.'
      })
    }

    return new NextResponse(
      JSON.stringify({
        success: true,
        runKey,
        guard,
        maxSmsPerRun: MAX_PRIVATE_BOOKING_SMS_PER_RUN,
        totalSmsSent: totalSmsSent(),
        stats,
        deadline: timeUp,
        ...abortState
      }),
      { status: 200 }
    )

  } catch (error) {
    console.error('Error in private booking monitor:', error)
    await reportCronFailure('private-booking-monitor', error)
    if (runContext) {
      const failureMessage = error instanceof Error ? error.message : 'Unknown error'
      await resolveCronRunResult(runContext.supabase, runContext.runId, 'failed', failureMessage)
    }
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 })
  }
}
