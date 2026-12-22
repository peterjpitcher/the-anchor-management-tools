import { NextRequest, NextResponse } from 'next/server'

import { authorizeCronRequest } from '@/lib/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { withCronRun } from '@/lib/cron/run-recorder'
import {
  reconcileTableDepositOrder,
  TABLE_DEPOSIT_ORDER_BOOKING_COLUMNS,
  type TableDepositOrderBooking,
} from '@/lib/table-bookings/paypal-deposit-reconcile'

/**
 * Settles table-booking deposits that PayPal took but this app never recorded.
 *
 * WHY THIS EXISTS
 *
 * The browser capture route can lose the race between "PayPal has the money" and "our row
 * says so": a network blip, a timeout, or a booking that moved state mid-capture all leave
 * `payment.capture_local_update_failed` in the audit log and a 502 for the customer. A
 * retry cannot fix it, because PayPal answers `ORDER_ALREADY_CAPTURED` and the route throws.
 *
 * Every other money path in this app already had a safety net for that. Table bookings had
 * neither this cron nor a subscribed webhook, so a paid deposit could sit unrecorded until
 * the deposit-timeout cron cancelled the booking and texted the guest to say so, while the
 * venue still held their money.
 *
 * This runs regardless of whether the PayPal webhook endpoint is subscribed, which is what
 * makes it the guarantee rather than a second-best.
 *
 * SAFETY
 *
 * It never captures. It only reads PayPal and records a capture PayPal has already made, so
 * the worst case is that it does nothing. The write is guarded on
 * `paypal_deposit_capture_id IS NULL`, so racing the browser or the webhook records nothing
 * twice, and the amount is read from PayPal rather than recomputed locally.
 */

/*
 * Scheduled at :50. The deposit hold timeout runs every five minutes since BK-113 and asks PayPal
 * about every lapsed hold with an order before it cancels (reconcileTableDepositOrder, the same
 * check this sweep runs), so a paid deposit is recorded rather than cancelled whichever runs first.
 * This sweep stays as the backstop: it looks back 30 days, so a payment that lands after a booking
 * was cancelled is still found. Such a booking is never confirmed: it stays cancelled, the deposit
 * is refunded in full and a person is told (BK-047, owner decision D19).
 */
export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** Look back far enough to catch a booking cancelled by the hold timeout. */
const LOOKBACK_DAYS = 30
const MAX_CANDIDATES = 200
/** PayPal reads at once. Small: it is one account's API, and each read is bounded by a timeout. */
const CONCURRENCY = 4
/**
 * Stop starting new checks after this long, well inside maxDuration (60s), so a slow PayPal run
 * ends cleanly with its record written rather than being killed part-way. Each PayPal read has its
 * own 8 second timeout. The rest wait for the next run, oldest visit first.
 */
const TIME_BUDGET_MS = 40_000

type Candidate = TableDepositOrderBooking

/**
 * A run that cannot do its work throws: withCronRun records it as failed, answers 500 and emails
 * CRON_ALERT_EMAIL. Bookings that need a person are not failures of the job: the settle step has
 * already told the manager about each one.
 */
async function reconcileTableBookingDeposits(request: NextRequest): Promise<Response> {
  const authResult = authorizeCronRequest(request)
  if (!authResult.authorized) {
    return NextResponse.json({ error: authResult.reason ?? 'Unauthorized' }, { status: 401 })
  }

  const startedAt = Date.now()
  const supabase = createAdminClient()
  const since = new Date(startedAt - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()

  let checked = 0
  let recovered = 0
  let closedOrders = 0
  let skippedForTime = 0
  const needsAttention: string[] = []

  // Any booking that started a PayPal payment and has no capture recorded. Cancelled ones
  // are included deliberately: those are exactly the cases where the guest paid and the
  // timeout cron cancelled them anyway, and they are the ones a human must see. An order PayPal
  // has said can never be paid is left out (paypal_deposit_order_closed_at).
  const { data: candidates, error } = await supabase
    .from('table_bookings')
    .select(TABLE_DEPOSIT_ORDER_BOOKING_COLUMNS)
    .not('paypal_deposit_order_id', 'is', null)
    .is('paypal_deposit_capture_id', null)
    .is('paypal_deposit_order_closed_at', null)
    // By activity, not by when the booking was made (BK-047): a deposit order raised weeks after
    // booking (a party grown to 15, a Christmas booking made early) touches updated_at, and was
    // never checked when this read created_at.
    .gte('updated_at', since)
    // Oldest visit first, never-visited first of all: stuck orders cannot starve new ones.
    .order('paypal_deposit_checked_at', { ascending: true, nullsFirst: true })
    .limit(MAX_CANDIDATES)

  if (error) {
    throw new Error(`Could not load the deposits to check: ${error.message}`)
  }

  const queue = ((candidates ?? []) as Candidate[]).filter((booking) => Boolean(booking.paypal_deposit_order_id))

  async function visit(booking: Candidate): Promise<void> {
    checked++
    const result = await reconcileTableDepositOrder(supabase, booking, { source: 'reconciliation_cron' })

    // Stamp the visit; and an order PayPal says can never be paid is not asked about again.
    // Not touching updated_at, which is what the 30-day window reads.
    const nowIso = new Date().toISOString()
    const stamp: Record<string, string> = { paypal_deposit_checked_at: nowIso }
    if (result.outcome === 'not_paid' && result.terminal) {
      stamp.paypal_deposit_order_closed_at = nowIso
      closedOrders++
    }
    const { error: stampError } = await supabase
      .from('table_bookings')
      .update(stamp)
      .eq('id', booking.id)
      .eq('paypal_deposit_order_id', booking.paypal_deposit_order_id as string)
    if (stampError) {
      logger.warn('[table-booking-paypal-reconciliation] could not stamp a visit', {
        metadata: { bookingId: booking.id, error: stampError.message },
      })
    }

    if (result.outcome === 'needs_attention') {
      needsAttention.push(booking.booking_reference ?? booking.id)
    } else if (result.outcome === 'recorded') {
      recovered++
    } else if (result.outcome === 'closed_booking') {
      // Recorded on the closed booking and refunded, or left for a person; either way a person
      // has been told, by the settle step.
      needsAttention.push(booking.booking_reference ?? booking.id)
    }
  }

  // A small pool: each worker takes the next booking until the queue or the time runs out.
  let next = 0
  async function worker(): Promise<void> {
    while (next < queue.length) {
      if (Date.now() - startedAt > TIME_BUDGET_MS) return
      const booking = queue[next++]
      try {
        await visit(booking)
      } catch (visitError) {
        logger.error('[table-booking-paypal-reconciliation] a booking check threw', {
          error: visitError instanceof Error ? visitError : new Error(String(visitError)),
          metadata: { bookingId: booking.id },
        })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()))
  skippedForTime = queue.length - next

  if (needsAttention.length > 0) {
    logger.error('Table booking deposits were reconciled and need a human to check them', {
      metadata: { bookings: needsAttention },
    })
  }

  logger.info('[table-booking-paypal-reconciliation] completed', {
    metadata: { checked, recovered, closedOrders, skippedForTime, needsAttention: needsAttention.length },
  })

  return NextResponse.json({
    checked,
    recovered,
    needsAttention,
    ...(closedOrders > 0 ? { closedOrders } : {}),
    ...(skippedForTime > 0 ? { skippedForTime } : {}),
  })
}

export const GET = withCronRun('table-booking-paypal-reconciliation', reconcileTableBookingDeposits, {
  recording: 'every_run',
})
