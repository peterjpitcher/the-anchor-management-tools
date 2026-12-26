import type { SupabaseClient } from '@supabase/supabase-js'
import { getPayPalOrder, isPayPalOrderNotFoundError } from '@/lib/paypal'
import { checkPayPalCapture, completedCaptureFromOrder } from '@/lib/payments/paypal-capture-checks'
import { confirmPaidLapsedHold, isLapsedHold } from '@/lib/table-bookings/lapsed-hold'
import { logger } from '@/lib/logger'
import { logAuditEvent } from '@/app/actions/audit'
import {
  buildPayPalDepositCompletedUpdate,
  sendTableBookingDepositCapturedNotifications,
} from '@/lib/table-bookings/paypal-deposit'
import { getCanonicalDeposit } from '@/lib/table-bookings/deposit'
import { alertMoneyNeedsAPerson, formatPounds } from '@/lib/money-alerts'
import {
  isClosedTableBookingStatus,
  settleDepositOnClosedBooking,
  type ClosedBookingDepositOutcome,
} from '@/lib/table-bookings/late-deposit'

/**
 * Records a table deposit PayPal has already taken but this app never recorded.
 *
 * Shared by the hourly reconciliation sweep (api/cron/table-booking-paypal-reconciliation) and the
 * deposit hold timeout (api/cron/table-booking-deposit-timeout), which asks it about every lapsed
 * hold with a PayPal order before cancelling (BK-113): a guest who paid must never be cancelled
 * and told their table has gone.
 *
 * SAFETY: it never captures. It reads PayPal and records a capture PayPal has already made, so the
 * worst case is that it does nothing. The write is guarded on `paypal_deposit_capture_id IS NULL`,
 * so racing the browser or the webhook records nothing twice, and the amount is read from PayPal
 * rather than recomputed. The order must name this booking, be in pounds, and match what the
 * booking owes; anything else is left for a person, who is told once (BK-114).
 */

export type TableDepositOrderBooking = {
  id: string
  booking_reference: string | null
  customer_id: string | null
  status: string | null
  payment_status: string | null
  paypal_deposit_order_id: string | null
  paypal_deposit_capture_id: string | null
  // Read only to work out what this booking actually owes, so a capture can be checked against it
  // before the figure is locked in.
  party_size: number | null
  deposit_amount: number | null
  deposit_amount_locked: number | null
  deposit_waived: boolean | null
  booking_type: string | null
  /** Christmas bookings: how many of the seats are having Christmas dinner. Null means every seat. */
  christmas_diner_count?: number | null
  /** Read to tell a lapsed hold, whose tables must be checked before a capture confirms it. */
  hold_expires_at?: string | null
}

/** The columns reconcileTableDepositOrder reads, for callers that select a booking for it. */
export const TABLE_DEPOSIT_ORDER_BOOKING_COLUMNS =
  'id, booking_reference, customer_id, status, payment_status, paypal_deposit_order_id, paypal_deposit_capture_id, party_size, deposit_amount, deposit_amount_locked, deposit_waived, booking_type, christmas_diner_count, hold_expires_at'

export type TableDepositOrderOutcome =
  /**
   * No completed capture on the order, or an order PayPal has never heard of: nothing was paid.
   * `terminal` when the order can never be paid (unknown to PayPal, or VOIDED), so a sweep can stop
   * asking about it.
   */
  | { outcome: 'not_paid'; terminal?: boolean }
  /** PayPal could not be read. Nothing is known either way. */
  | { outcome: 'lookup_failed' }
  /**
   * PayPal took money that cannot be recorded automatically. A person has been told. `retryable`
   * when the cause was a failed write, which a later delivery or run may get through.
   */
  | { outcome: 'needs_attention'; retryable?: boolean }
  /** Another path recorded the capture first. */
  | { outcome: 'already_recorded' }
  /** The capture is now recorded and the booking confirmed. */
  | { outcome: 'recorded'; amountGbp: number }
  /**
   * The booking had closed (cancelled, no-show or completed) before the money landed. It stays
   * closed: the capture is recorded, a cancelled booking is refunded in full, and a person is told
   * (BK-047). Never confirmed.
   */
  | { outcome: 'closed_booking'; settled: ClosedBookingDepositOutcome }

/** A completed PayPal capture, as every recording path sees it. */
export type TableDepositCapture = {
  id: string
  orderId: string
  /** custom_id from the capture or its order; null when PayPal sent none. */
  customId: string | null
  currency: string | null
  amountValue: string | number | null | undefined
  /** PayPal's create_time for the capture, stamped on the booking as when it was paid. */
  createTime: string | null
}

export async function reconcileTableDepositOrder(
  supabase: SupabaseClient<any, 'public', any>,
  booking: TableDepositOrderBooking,
  options: {
    /** Written on audit rows and passed to the guest notifications, e.g. 'reconciliation_cron'. */
    source: string
  },
): Promise<TableDepositOrderOutcome> {
  const orderId = booking.paypal_deposit_order_id
  if (!orderId) return { outcome: 'not_paid' }

  let order: any
  try {
    order = await getPayPalOrder(orderId)
  } catch (err) {
    // An order PayPal has never heard of is an abandoned checkout, which is the normal case and
    // not worth an alert. It can never be paid now.
    if (isPayPalOrderNotFoundError(err)) return { outcome: 'not_paid', terminal: true }
    logger.warn('Table booking PayPal reconciliation could not read an order', {
      error: err instanceof Error ? err : new Error(String(err)),
      metadata: { bookingId: booking.id, orderId, source: options.source },
    })
    return { outcome: 'lookup_failed' }
  }

  const capture = completedCaptureFromOrder(order)
  if (!capture) {
    const status = typeof order?.status === 'string' ? order.status.toUpperCase() : null
    return { outcome: 'not_paid', terminal: status === 'VOIDED' }
  }

  // custom_id here is the bare booking id, read from the order itself, so it is always required.
  return recordTableDepositCapture(supabase, booking, { ...capture, orderId }, {
    source: options.source,
    requireCustomId: true,
  })
}

/** What this booking owes, from the single deposit rule. */
export function expectedTableDepositGbp(
  booking: Pick<
    TableDepositOrderBooking,
    'party_size' | 'deposit_amount' | 'deposit_amount_locked' | 'status' | 'payment_status' | 'deposit_waived' | 'booking_type' | 'christmas_diner_count'
  >,
): number {
  return Number(
    getCanonicalDeposit({
      party_size: Math.max(1, Number(booking.party_size || 1)),
      deposit_amount: booking.deposit_amount ?? null,
      deposit_amount_locked: booking.deposit_amount_locked ?? null,
      status: booking.status ?? null,
      payment_status: booking.payment_status ?? null,
      deposit_waived: booking.deposit_waived ?? null,
      // Christmas bookings owe a deposit at any party size.
      booking_type: booking.booking_type ?? null,
      christmas_diner_count: booking.christmas_diner_count ?? null,
    }).toFixed(2),
  )
}

/**
 * Records a completed PayPal capture on its table booking: the one recording step behind the
 * webhook and both sweeps (bookings review, 19 December 2026; the webhook used to record any
 * amount, in any currency, for any booking). It never captures.
 *
 * In order: the capture must name this booking (custom_id), be in pounds and have a readable
 * amount; a closed booking is settled and never confirmed (BK-047); the amount must match what the
 * booking owes; a lapsed hold is confirmed only while its tables are still free; then the write,
 * guarded on no capture recorded yet and the booking still open, then the audit row and the guest.
 * Anything that needs a person tells the manager once (BK-114).
 */
export async function recordTableDepositCapture(
  supabase: SupabaseClient<any, 'public', any>,
  booking: TableDepositOrderBooking,
  capture: TableDepositCapture,
  options: {
    source: string
    /** False only for a webhook event, which can arrive without custom_id (see checkPayPalCapture). */
    requireCustomId: boolean
    now?: Date
  },
): Promise<TableDepositOrderOutcome> {
  const { orderId } = capture
  const now = options.now ?? new Date()

  async function flag(
    alert: { kind: string; title: string; summary: string; context: Record<string, unknown> },
    audit: Parameters<typeof logAuditEvent>[0],
    extra: { retryable?: boolean } = {},
  ): Promise<TableDepositOrderOutcome> {
    const outcome = await alertMoneyNeedsAPerson(supabase, {
      domain: 'table_bookings',
      bookingId: booking.id,
      kind: alert.kind,
      title: alert.title,
      summary: alert.summary,
      context: { Booking: booking.booking_reference ?? booking.id, ...alert.context },
    })
    if (!outcome.duplicate) {
      await logAuditEvent(audit).catch(() => undefined)
    }
    // An unpaid hold that needs a person is flagged "deposit to check": staff see it on the back
    // office, and the timeout cron stops asking PayPal about it every five minutes.
    if (!extra.retryable && booking.status === 'pending_payment') {
      const { error: flagError } = await supabase
        .from('table_bookings')
        .update({ deposit_review_needed_at: new Date().toISOString(), deposit_review_note: alert.summary })
        .eq('id', booking.id)
        .is('deposit_review_needed_at', null)
      if (flagError) {
        logger.error('Could not flag a table deposit for a manager', {
          error: new Error(flagError.message),
          metadata: { bookingId: booking.id, kind: alert.kind },
        })
      }
    }
    return extra.retryable ? { outcome: 'needs_attention', retryable: true } : { outcome: 'needs_attention' }
  }

  const facts = checkPayPalCapture(capture, {
    bookingId: booking.id,
    expectedGbp: null,
    requireCustomId: options.requireCustomId,
  })

  if (!facts.ok && facts.reason === 'booking_mismatch') {
    return flag({
      kind: 'capture_booking_mismatch',
      title: 'A PayPal deposit names a different booking',
      summary: 'PayPal shows a completed deposit on the order stored for this table booking, but the order names a different booking, so nothing was recorded. Check the order in PayPal.',
      context: { 'PayPal order': orderId, 'PayPal capture': capture.id },
    }, {
      operation_type: 'payment.capture_booking_mismatch',
      resource_type: 'table_booking',
      resource_id: booking.id,
      operation_status: 'failure',
      additional_info: {
        source: options.source,
        order_id: orderId,
        capture_id: capture.id,
        actual_custom_id: facts.customId,
        action_needed: 'PayPal order custom_id does not match this booking. Manual investigation required.',
      },
    })
  }

  // Everything downstream assumes pounds: deposit_amount_locked has no currency column, so a
  // non-GBP capture would be stored as though it were sterling.
  if (!facts.ok && facts.reason === 'currency_mismatch') {
    return flag({
      kind: 'capture_currency_mismatch',
      title: 'A PayPal deposit was taken in the wrong currency',
      summary: `PayPal took this table deposit in ${facts.currency ?? 'an unknown currency'}, not pounds, so it was not recorded on the booking. Refund it, or record it by hand.`,
      context: { 'PayPal order': orderId, 'PayPal capture': capture.id },
    }, {
      operation_type: 'payment.capture_currency_mismatch',
      resource_type: 'table_booking',
      resource_id: booking.id,
      operation_status: 'failure',
      additional_info: {
        source: options.source,
        order_id: orderId,
        capture_id: capture.id,
        currency: facts.currency,
        action_needed: 'PayPal captured in a currency other than GBP, so it was not recorded.',
      },
    })
  }

  if (!facts.ok) {
    return flag({
      kind: 'capture_amount_unreadable',
      title: 'A PayPal deposit could not be read',
      summary: 'PayPal shows a completed deposit for this table booking but its amount could not be read, so it was not recorded. Check it in PayPal and record it by hand.',
      context: { 'PayPal order': orderId, 'PayPal capture': capture.id },
    }, {
      operation_type: 'payment.capture_amount_unparseable',
      resource_type: 'table_booking',
      resource_id: booking.id,
      operation_status: 'failure',
      additional_info: {
        source: options.source,
        order_id: orderId,
        capture_id: capture.id,
        raw_amount: capture.amountValue ?? null,
        action_needed: 'PayPal shows a completed capture but the amount was unreadable, so it was not recorded',
      },
    })
  }

  const lockedAmountGbp = facts.amountGbp

  /*
   * A booking that had closed before the money landed is never confirmed by a payment (BK-047,
   * owner decision D19). The guest is refunded in full instead, and a person is told.
   */
  if (isClosedTableBookingStatus(booking.status)) {
    const settled = await settleDepositOnClosedBooking(supabase, {
      bookingId: booking.id,
      captureId: capture.id,
      orderId,
      amountGbp: lockedAmountGbp,
      capturedAtIso: capture.createTime,
      source: options.source,
    })
    return { outcome: 'closed_booking', settled }
  }

  /*
   * The captured figure is about to be written into deposit_amount_locked, which is what the venue
   * then treats as owed and what any refund is measured against. It must agree with what this
   * booking actually owes: a stale order created before the party size changed would otherwise
   * lock the old, wrong amount.
   */
  const expectedAmount = expectedTableDepositGbp(booking)
  const amountCheck = checkPayPalCapture(capture, {
    bookingId: booking.id,
    expectedGbp: expectedAmount,
    requireCustomId: options.requireCustomId,
  })
  if (!amountCheck.ok) {
    return flag({
      kind: 'capture_amount_mismatch',
      title: `A PayPal deposit of ${formatPounds(lockedAmountGbp)} does not match its booking`,
      summary: `PayPal took ${formatPounds(lockedAmountGbp)} for this table booking, which owes ${formatPounds(expectedAmount)}, so it was not recorded. Refund the difference, or correct the booking and record it by hand.`,
      context: { 'PayPal order': orderId, 'PayPal capture': capture.id, Captured: formatPounds(lockedAmountGbp), Owed: formatPounds(expectedAmount) },
    }, {
      operation_type: 'payment.capture_amount_mismatch',
      resource_type: 'table_booking',
      resource_id: booking.id,
      operation_status: 'failure',
      additional_info: {
        source: options.source,
        order_id: orderId,
        capture_id: capture.id,
        captured_amount: lockedAmountGbp,
        expected_amount: expectedAmount,
        action_needed: 'PayPal captured an amount that does not match this booking. Manual reconciliation required.',
      },
    })
  }

  /*
   * A lapsed hold no longer holds its table (public.is_booking_live), so another party may have it.
   * Confirm only while the tables are still free (checked and confirmed in one transaction). Otherwise the money is recorded on the booking
   * without confirming it, the booking is flagged "deposit to check", and a person decides whether to
   * re-seat the guest or refund them. Never confirm a double-booked table.
   */
  let updated: { id: string } | null = null
  let updateError: { message: string } | null = null
  if (isLapsedHold(booking, now)) {
    // Recheck the tables and confirm in one transaction, under the same table locks as the
    // assignment trigger, so nothing can take them in between.
    const confirmed = await confirmPaidLapsedHold(supabase, {
      bookingId: booking.id,
      orderId,
      captureId: capture.id,
      amountGbp: lockedAmountGbp,
      capturedAtIso: capture.createTime ?? null,
    })
    if (confirmed.outcome === 'tables_taken' || confirmed.outcome === 'tables_unknown') {
      return recordPaidLapsedHoldForReview(supabase, booking, capture, lockedAmountGbp, {
        source: options.source,
        unknown: confirmed.outcome === 'tables_unknown',
        flag,
      })
    }
    if (confirmed.outcome === null) updateError = { message: confirmed.error }
    else if (confirmed.outcome === 'confirmed') updated = { id: booking.id }
    // already_recorded, closed, order_mismatch or not_found: nothing written; handled below as "no row updated".
  } else {
    const result = await supabase
      .from('table_bookings')
      .update(
        buildPayPalDepositCompletedUpdate({
          captureId: capture.id,
          lockedAmountGbp,
          capturedAtIso: capture.createTime ?? undefined,
        }),
      )
      .eq('id', booking.id)
      // Guard against the browser or the webhook winning the race in between.
      .is('paypal_deposit_capture_id', null)
      // And against the booking being cancelled since it was read: a payment never reopens one.
      .not('status', 'in', '(cancelled,no_show,completed)')
      .select('id')
      .maybeSingle()
    updated = result.data
    updateError = result.error
  }

  if (updateError) {
    logger.error('Table booking PayPal reconciliation failed to record a capture', {
      error: new Error(updateError.message),
      metadata: { bookingId: booking.id, orderId, captureId: capture.id, source: options.source },
    })
    return flag({
      kind: 'capture_not_recorded',
      title: `A PayPal deposit of ${formatPounds(lockedAmountGbp)} could not be recorded`,
      summary: `PayPal took ${formatPounds(lockedAmountGbp)} for this table booking but the booking could not be updated. It is retried every hour; record it by hand if this repeats.`,
      context: { 'PayPal order': orderId, 'PayPal capture': capture.id },
    }, {
      operation_type: 'payment.capture_local_update_failed',
      resource_type: 'table_booking',
      resource_id: booking.id,
      operation_status: 'failure',
      additional_info: {
        source: options.source,
        order_id: orderId,
        capture_id: capture.id,
        db_error: updateError.message,
        action_needed: 'PayPal took this deposit but it could not be recorded on the booking.',
      },
    }, { retryable: true })
  }

  // Nothing written: another path recorded it first, or the booking closed in between. Only the
  // first is a success; the second must not pass silently.
  if (!updated) {
    const { data: current } = await supabase
      .from('table_bookings')
      .select('status, paypal_deposit_capture_id')
      .eq('id', booking.id)
      .maybeSingle()
    if (current?.paypal_deposit_capture_id) return { outcome: 'already_recorded' }
    if (current && isClosedTableBookingStatus(current.status)) {
      const settled = await settleDepositOnClosedBooking(supabase, {
        bookingId: booking.id,
        captureId: capture.id,
        orderId,
        amountGbp: lockedAmountGbp,
        capturedAtIso: capture.createTime,
        source: options.source,
      })
      return { outcome: 'closed_booking', settled }
    }
    return flag({
      kind: 'capture_not_recorded',
      title: `A PayPal deposit of ${formatPounds(lockedAmountGbp)} could not be recorded`,
      summary: `PayPal took ${formatPounds(lockedAmountGbp)} for this table booking but the booking changed while it was being recorded, so nothing was written. Check the booking and record it by hand.`,
      context: { 'PayPal order': orderId, 'PayPal capture': capture.id },
    }, {
      operation_type: 'payment.capture_local_update_failed',
      resource_type: 'table_booking',
      resource_id: booking.id,
      operation_status: 'failure',
      additional_info: {
        source: options.source,
        order_id: orderId,
        capture_id: capture.id,
        db_error: 'no row updated',
        action_needed: 'PayPal took this deposit but it could not be recorded on the booking.',
      },
    }, { retryable: true })
  }

  await logAuditEvent({
    operation_type: 'payment.captured',
    resource_type: 'table_booking',
    resource_id: booking.id,
    operation_status: 'success',
    additional_info: {
      source: options.source,
      order_id: orderId,
      capture_id: capture.id,
      locked_amount_gbp: lockedAmountGbp,
      previous_status: booking.status,
    },
  }).catch(() => undefined)

  try {
    await sendTableBookingDepositCapturedNotifications(supabase, {
      tableBookingId: booking.id,
      customerId: booking.customer_id,
      createdVia: options.source,
    })
  } catch (err) {
    // Error, not warn: production drops warn, and this guest has paid without being told.
    logger.error('Recorded a table booking deposit but the confirmation failed to send', {
      error: err instanceof Error ? err : new Error(String(err)),
      metadata: { bookingId: booking.id, source: options.source },
    })
  }

  return { outcome: 'recorded', amountGbp: lockedAmountGbp }
}

/**
 * PayPal took the deposit after the hold lapsed and the table has gone (or could not be checked).
 * The money goes on the booking so a refund can find it; the booking is NOT confirmed, keeps an
 * unpaid status so it holds no table, and is flagged "deposit to check" for a manager to re-seat or
 * refund. The guest is not sent a confirmation.
 */
async function recordPaidLapsedHoldForReview(
  supabase: SupabaseClient<any, 'public', any>,
  booking: TableDepositOrderBooking,
  capture: TableDepositCapture,
  amountGbp: number,
  options: {
    source: string
    unknown: boolean
    flag: (
      alert: { kind: string; title: string; summary: string; context: Record<string, unknown> },
      audit: Parameters<typeof logAuditEvent>[0],
      extra?: { retryable?: boolean },
    ) => Promise<TableDepositOrderOutcome>
  },
): Promise<TableDepositOrderOutcome> {
  const nowIso = new Date().toISOString()
  const why = options.unknown
    ? 'its hold had run out and the tables could not be checked'
    : 'its hold had run out and its table has since been booked by another party'
  const note = `PayPal took ${formatPounds(amountGbp)} after ${why}. Not confirmed: re-seat the guest and confirm, or refund the deposit.`

  const { data: recorded, error } = await supabase
    .from('table_bookings')
    .update({
      paypal_deposit_capture_id: capture.id,
      deposit_amount_locked: amountGbp,
      payment_method: 'paypal',
      card_capture_completed_at: capture.createTime ?? nowIso,
      deposit_review_needed_at: nowIso,
      deposit_review_note: note,
      updated_at: nowIso,
    })
    .eq('id', booking.id)
    .is('paypal_deposit_capture_id', null)
    .select('id')
    .maybeSingle()

  const recordedHere = !error && Boolean(recorded)
  if (!error && !recorded) return { outcome: 'already_recorded' }

  return options.flag({
    kind: 'paid_after_hold_table_taken',
    title: `A ${formatPounds(amountGbp)} deposit arrived after the hold ran out`,
    summary: `PayPal took ${formatPounds(amountGbp)} for this table booking after ${why}, so the booking was not confirmed. ${recordedHere ? 'The payment is recorded on the booking, which is flagged "deposit to check".' : 'The payment could not be recorded on the booking.'} Re-seat the guest and confirm the booking, or refund the deposit.`,
    context: { 'PayPal order': capture.orderId, 'PayPal capture': capture.id },
  }, {
    operation_type: 'payment.captured_after_hold_lapsed',
    resource_type: 'table_booking',
    resource_id: booking.id,
    operation_status: 'failure',
    additional_info: {
      source: options.source,
      order_id: capture.orderId,
      capture_id: capture.id,
      amount_gbp: amountGbp,
      recorded: recordedHere,
      tables_unknown: options.unknown,
      db_error: error?.message ?? null,
      action_needed: 'Re-seat the guest and confirm, or refund the deposit.',
    },
  }, { retryable: Boolean(error) })
}
