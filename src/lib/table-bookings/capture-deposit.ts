import type { SupabaseClient } from '@supabase/supabase-js'
import { logAuditEvent } from '@/app/actions/audit'
import { logger } from '@/lib/logger'
import { PAYPAL_DEFAULT_CURRENCY, capturePayPalPayment, getPayPalOrder, isPayPalOrderAlreadyCapturedError } from '@/lib/paypal'
import { checkPayPalCapture, readAlreadyCapturedOrder } from '@/lib/payments/paypal-capture-checks'
import { HOLD_GRACE_MS, confirmPaidLapsedHold, isLapsedHold, lapsedHoldTablesStillFree } from '@/lib/table-bookings/lapsed-hold'
import { payPalCaptureOutcome } from '@/lib/paypal-capture-outcome'
import { describePayPalError, type PayPalErrorDetail } from '@/lib/paypal-error-detail'
import { alertTableDepositNeedsAPerson } from '@/lib/table-bookings/deposit-alerts'
import { isClosedTableBookingStatus, settleDepositOnClosedBooking } from '@/lib/table-bookings/late-deposit'
import {
  buildPayPalDepositCompletedUpdate,
  extractPayPalOrderAmountGbp,
  getPayPalDepositCaptureBlockReason,
  parsePayPalAmountGbp,
  sendTableBookingDepositCapturedNotifications,
  type PayPalDepositCaptureBlockReason,
} from '@/lib/table-bookings/paypal-deposit'
import {
  expectedTableDepositGbp,
  reconcileTableDepositOrder,
  TABLE_DEPOSIT_ORDER_BOOKING_COLUMNS,
  type TableDepositOrderBooking,
} from '@/lib/table-bookings/paypal-deposit-reconcile'

/**
 * Takes a table deposit through PayPal: the one capture path for table bookings (BK-129,
 * customer bookings review of 24 October 2026).
 *
 * The website's capture route (api/external/table-bookings/[id]/paypal/capture-order) and the
 * guest payment page (g/[token]/table-payment) each carried their own copy of these steps, and
 * they had already drifted: only the page checked that the PayPal order named this booking. Both
 * now call this, and each turns the result into its own words for its own caller.
 *
 * The steps, in order, each stopping the capture when it fails:
 *  1. read the booking; a deposit already recorded is a success, so a retry is harmless;
 *  2. the order must be the one stored on the booking, and the booking must still be payable;
 *  3. the PayPal order's amount must match what the booking owes, BEFORE anything is captured;
 *  4. capture; only a COMPLETED capture is money taken (BK-019);
 *  5. the capture must name this booking and its amount must be readable and match;
 *  6. record it on the booking, guarded so a booking cancelled meanwhile is never marked paid;
 *  7. tell the guest.
 *
 * Every failure after money may have moved tells the manager (alertTableDepositNeedsAPerson), and
 * the caller is told not to let the guest retry. Never throws.
 */

export type TableDepositCaptureFailureCode =
  | 'BOOKING_NOT_FOUND'
  | 'ORDER_MISMATCH'
  | 'NOT_PAYABLE'
  | 'PAYPAL_ORDER_LOOKUP_FAILED'
  | 'AMOUNT_MISMATCH'
  | 'CAPTURE_FAILED'
  | 'CAPTURE_PENDING'
  | 'CAPTURE_DECLINED'
  | 'CAPTURE_BOOKING_MISMATCH'
  | 'CAPTURED_AMOUNT_UNVERIFIED'
  | 'CAPTURED_AMOUNT_MISMATCH'
  | 'CAPTURED_BOOKING_UPDATE_FAILED'

export type CaptureTableDepositResult =
  | {
      ok: true
      alreadyRecorded: boolean
      /**
       * The channel the deposit confirmation reached the guest by, or null when none is known to
       * have (a send that failed, or a deposit already recorded by an earlier trigger). The payment
       * page names it, and never claims a text went when it was an email (R11).
       */
      confirmationChannel: 'email' | 'sms' | null
    }
  | { ok: false; code: 'NOT_PAYABLE'; blockReason: PayPalDepositCaptureBlockReason }
  | { ok: false; code: Exclude<TableDepositCaptureFailureCode, 'NOT_PAYABLE'>; detail?: TableDepositCaptureFailureDetail }

/**
 * Why PayPal stopped a capture, for the record of the pay page's steps (owner decision,
 * 22 November 2026). Ids, codes and PayPal's own wording only; callers must not show it to a guest.
 */
export type TableDepositCaptureFailureDetail = {
  paypal?: PayPalErrorDetail
  captureStatus?: string | null
  captureStatusReason?: string | null
}

export type CaptureTableDepositInput = {
  bookingId: string
  orderId: string
  /** Named on the manager alert, e.g. 'website capture' or 'guest payment link'. */
  source: string
  /** Recorded with the guest notifications, e.g. 'api' or 'guest_table_payment'. */
  createdVia: string
  currency?: string
}

const BOOKING_COLUMNS =
  'id, status, payment_status, hold_expires_at, paypal_deposit_order_id, paypal_deposit_capture_id, customer_id, party_size, deposit_amount, deposit_amount_locked, deposit_waived, booking_type, christmas_diner_count'

function auditFailure(bookingId: string, operationType: string, info: Record<string, unknown>): void {
  void logAuditEvent({
    operation_type: operationType,
    resource_type: 'table_booking',
    resource_id: bookingId,
    operation_status: 'failure',
    additional_info: info,
  })
}

/**
 * A deposit taken on a lapsed hold whose tables have since gone, or could not be checked. Recorded
 * through the reconciliation path, which leaves the booking unconfirmed, flags it "deposit to
 * check" and tells a person. The guest is told the team knows, never to pay again.
 */
async function recordLapsedHoldCaptureForReview(
  supabase: SupabaseClient<any, 'public', any>,
  input: { bookingId: string; orderId: string; captureId: string | null; amountGbp: number; source: string },
): Promise<CaptureTableDepositResult> {
  try {
    const { data: fresh, error } = await supabase
      .from('table_bookings')
      .select(TABLE_DEPOSIT_ORDER_BOOKING_COLUMNS)
      .eq('id', input.bookingId)
      .maybeSingle()
    if (!error && fresh) {
      const result = await reconcileTableDepositOrder(supabase, fresh as TableDepositOrderBooking, { source: input.source })
      if (result.outcome === 'recorded') return { ok: true, alreadyRecorded: true, confirmationChannel: null }
      if (result.outcome === 'needs_attention' || result.outcome === 'closed_booking' || result.outcome === 'already_recorded') {
        return { ok: false, code: 'CAPTURED_BOOKING_UPDATE_FAILED' }
      }
    }
  } catch (error) {
    logger.error('Could not record a deposit taken on a lapsed hold', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId: input.bookingId, orderId: input.orderId },
    })
  }
  await alertTableDepositNeedsAPerson(supabase, {
    bookingId: input.bookingId,
    kind: 'capture_not_recorded',
    amountGbp: input.amountGbp,
    orderId: input.orderId,
    captureId: input.captureId,
    detail: 'its hold had run out and its tables could not be confirmed',
    source: input.source,
  })
  return { ok: false, code: 'CAPTURED_BOOKING_UPDATE_FAILED' }
}

export async function captureTableDeposit(
  supabase: SupabaseClient<any, 'public', any>,
  input: CaptureTableDepositInput,
): Promise<CaptureTableDepositResult> {
  const { bookingId, orderId, source } = input
  // Set once PayPal reports the money taken: from then on a failure means money taken and not
  // recorded, which a person must hear about and the guest must not retry.
  let moneyTaken = false
  let captureId: string | null = null
  let capturedAmountGbp: number | null = null

  try {
    const { data: booking, error: fetchError } = await supabase
      .from('table_bookings')
      .select(BOOKING_COLUMNS)
      .eq('id', bookingId)
      .maybeSingle()

    if (fetchError || !booking) {
      if (fetchError) {
        logger.error('Table deposit capture could not read the booking', {
          error: new Error(fetchError.message),
          metadata: { bookingId, code: fetchError.code, details: fetchError.details },
        })
      }
      return { ok: false, code: 'BOOKING_NOT_FOUND' }
    }

    // Already recorded: a retry, or the webhook got there first.
    if (booking.payment_status === 'completed' && booking.paypal_deposit_capture_id) {
      return { ok: true, alreadyRecorded: true, confirmationChannel: null }
    }

    if (booking.paypal_deposit_order_id !== orderId) {
      return { ok: false, code: 'ORDER_MISMATCH' }
    }

    // A guest still inside PayPal when the hold ends may pay within the same grace the timeout cron
    // waits, but only while the booking's tables are still free: a lapsed hold no longer holds them.
    const now = new Date()
    const blockReason = getPayPalDepositCaptureBlockReason(booking, now, { graceMs: HOLD_GRACE_MS })
    if (blockReason) {
      return { ok: false, code: 'NOT_PAYABLE', blockReason }
    }
    const paidOnLapsedHold = isLapsedHold(booking, now)
    if (paidOnLapsedHold && (await lapsedHoldTablesStillFree(supabase, bookingId, now)) !== true) {
      return { ok: false, code: 'NOT_PAYABLE', blockReason: 'hold_expired' }
    }

    const expectedAmount = expectedTableDepositGbp(booking)

    let orderAmount: number | null
    try {
      orderAmount = extractPayPalOrderAmountGbp(await getPayPalOrder(orderId))
    } catch (error) {
      logger.error('Table deposit capture could not read the PayPal order before capturing', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { bookingId, orderId },
      })
      return { ok: false, code: 'PAYPAL_ORDER_LOOKUP_FAILED', detail: { paypal: describePayPalError(error) } }
    }

    if (orderAmount === null || !checkPayPalCapture(
      { customId: null, currency: 'GBP', amountValue: orderAmount },
      { bookingId, expectedGbp: expectedAmount, requireCustomId: false },
    ).ok) {
      auditFailure(bookingId, 'payment.capture_amount_mismatch', {
        orderId,
        orderAmount,
        expectedAmount,
        action_needed: 'PayPal order amount did not match current booking deposit before capture',
      })
      return { ok: false, code: 'AMOUNT_MISMATCH' }
    }

    let capture: Awaited<ReturnType<typeof capturePayPalPayment>>
    try {
      capture = await capturePayPalPayment(orderId, input.currency ?? PAYPAL_DEFAULT_CURRENCY)
    } catch (error) {
      // Already captured: a double submit, or a retry after a dropped connection. The money is in
      // PayPal, so carry on with the order's completed capture rather than telling a paid guest it
      // failed.
      const recovered = isPayPalOrderAlreadyCapturedError(error) ? await readAlreadyCapturedOrder(orderId) : null
      if (recovered) {
        capture = recovered
      } else {
      auditFailure(bookingId, 'payment.capture_failed', {
        orderId,
        error: error instanceof Error ? error.message : String(error),
      })
      return { ok: false, code: 'CAPTURE_FAILED', detail: { paypal: describePayPalError(error) } }
      }
    }
    captureId = capture.transactionId ?? null

    // Only a COMPLETED capture is a paid deposit (BK-019). A PENDING one is recorded by the
    // PAYMENT.CAPTURE.COMPLETED webhook if PayPal releases it; a refused one took no money. Either
    // way the booking is left as it is.
    const captureOutcome = payPalCaptureOutcome(capture.captureStatus)
    if (captureOutcome !== 'completed') {
      logger.error('PayPal did not complete a table deposit capture', {
        error: new Error(`table_deposit_capture_${captureOutcome}`),
        metadata: { bookingId, orderId, captureId, captureStatus: capture.captureStatus ?? null, reason: capture.captureStatusReason ?? null },
      })
      auditFailure(bookingId, captureOutcome === 'pending' ? 'payment.capture_pending' : 'payment.capture_declined', {
        orderId,
        transactionId: captureId,
        captureStatus: capture.captureStatus ?? null,
        captureStatusReason: capture.captureStatusReason ?? null,
        action_needed: captureOutcome === 'pending'
          ? 'PayPal is holding this deposit for review. The booking is not marked paid; the PayPal webhook records it if PayPal completes it. Check the payment in PayPal if it does not clear.'
          : 'PayPal refused this deposit capture. No money was taken and the booking is not marked paid.',
      })
      if (captureOutcome === 'pending') {
        await alertTableDepositNeedsAPerson(supabase, {
          bookingId,
          kind: 'capture_pending',
          amountGbp: parsePayPalAmountGbp(capture.amount),
          orderId,
          captureId,
          detail: capture.captureStatusReason ?? null,
          source,
        })
        return { ok: false, code: 'CAPTURE_PENDING' }
      }
      return {
        ok: false,
        code: 'CAPTURE_DECLINED',
        detail: { captureStatus: capture.captureStatus ?? null, captureStatusReason: capture.captureStatusReason ?? null },
      }
    }
    moneyTaken = true

    // The order must belong to THIS booking. Without this a mis-stored order id would record
    // another booking's payment against this one. Only the guest page checked it before BK-129.
    if (capture.customId && capture.customId !== bookingId) {
      auditFailure(bookingId, 'payment.capture_booking_mismatch', {
        orderId,
        expectedBookingId: bookingId,
        actualCustomId: capture.customId,
        transactionId: captureId,
        action_needed: 'Manual investigation: PayPal order custom_id does not match booking',
      })
      await alertTableDepositNeedsAPerson(supabase, {
        bookingId,
        kind: 'capture_booking_mismatch',
        amountGbp: parsePayPalAmountGbp(capture.amount),
        orderId,
        captureId,
        detail: 'the PayPal order names a different booking',
        source,
      })
      return { ok: false, code: 'CAPTURE_BOOKING_MISMATCH' }
    }

    // The captured figure is what gets locked on the booking. Fail closed when it cannot be read:
    // falling back to the booking's own figure is how a stale amount gets locked.
    capturedAmountGbp = parsePayPalAmountGbp(capture.amount)
    if (capturedAmountGbp === null) {
      logger.error('Table deposit capture succeeded but no GBP amount could be read', {
        metadata: { bookingId, orderId, transactionId: captureId, rawAmount: capture.amount ?? null },
      })
      auditFailure(bookingId, 'payment.capture_amount_unparseable', {
        orderId,
        transactionId: captureId,
        rawAmount: String(capture.amount ?? 'null'),
        action_needed: 'PayPal capture succeeded but the captured amount was missing or unparseable. Manual reconciliation required.',
      })
      await alertTableDepositNeedsAPerson(supabase, {
        bookingId,
        kind: 'captured_amount_problem',
        orderId,
        captureId,
        detail: 'the captured amount could not be read',
        source,
      })
      return { ok: false, code: 'CAPTURED_AMOUNT_UNVERIFIED' }
    }

    if (!checkPayPalCapture(
      // capturePayPalPayment has already refused any other currency than the one asked for.
      { customId: capture.customId ?? null, currency: capture.currency ?? input.currency ?? PAYPAL_DEFAULT_CURRENCY, amountValue: capturedAmountGbp },
      { bookingId, expectedGbp: expectedAmount, requireCustomId: false },
    ).ok) {
      auditFailure(bookingId, 'payment.capture_amount_mismatch', {
        orderId,
        transactionId: captureId,
        capturedAmount: capturedAmountGbp,
        expectedAmount,
        action_needed: 'PayPal capture succeeded for an amount that no longer matches the booking. Manual reconciliation required.',
      })
      await alertTableDepositNeedsAPerson(supabase, {
        bookingId,
        kind: 'captured_amount_problem',
        amountGbp: capturedAmountGbp,
        orderId,
        captureId,
        detail: `the booking owes £${expectedAmount.toFixed(2)}`,
        source,
      })
      return { ok: false, code: 'CAPTURED_AMOUNT_MISMATCH' }
    }

    // A lapsed hold does not hold its tables, so another booking may have taken them while the guest
    // was in PayPal. Recheck and confirm in one database transaction, under the same table locks as
    // the assignment trigger. If the tables have gone (or cannot be checked), record the payment
    // through the reconciliation path, which flags it for a person and never confirms onto a taken
    // table.
    let updated: { id: string } | null = null
    let updateError: { message: string } | null = null
    if (paidOnLapsedHold && captureId) {
      const confirmed = await confirmPaidLapsedHold(supabase, {
        bookingId,
        orderId,
        captureId,
        amountGbp: capturedAmountGbp,
        capturedAtIso: capture.createTime ?? null,
      })
      if (confirmed.outcome === 'tables_taken' || confirmed.outcome === 'tables_unknown') {
        return recordLapsedHoldCaptureForReview(supabase, { bookingId, orderId, captureId, amountGbp: capturedAmountGbp, source })
      }
      if (confirmed.outcome === null) updateError = { message: confirmed.error }
      else if (confirmed.outcome === 'confirmed') updated = { id: bookingId }
      // already_recorded, closed, order_mismatch or not_found: nothing written; handled below as "no row updated".
    } else {
      const result = await supabase
        .from('table_bookings')
        .update(buildPayPalDepositCompletedUpdate({
          captureId: capture.transactionId,
          lockedAmountGbp: capturedAmountGbp,
          // When PayPal took it, not when this write ran.
          capturedAtIso: capture.createTime ?? undefined,
        }))
        .eq('id', bookingId)
        .eq('paypal_deposit_order_id', orderId)
        .is('paypal_deposit_capture_id', null)
        .neq('status', 'cancelled')
        .neq('status', 'no_show')
        .neq('status', 'completed')
        .select('id')
        .maybeSingle()
      updated = result.data
      updateError = result.error
    }

    // Cancelled while the guest was paying (BK-047): the booking stays cancelled, the deposit is
    // recorded on it and refunded in full, and the manager is told. The guest is still told the
    // team has been notified, which is now true.
    if (!updateError && !updated && captureId) {
      const { data: current } = await supabase
        .from('table_bookings')
        .select('status, paypal_deposit_capture_id')
        .eq('id', bookingId)
        .maybeSingle()
      // The webhook (or the sweep) recorded this same capture first: that is a success, not money
      // lost, so no alert and no "it failed" for a guest who has paid.
      if (current?.paypal_deposit_capture_id && current.paypal_deposit_capture_id === captureId) {
        return { ok: true, alreadyRecorded: true, confirmationChannel: null }
      }
      if (isClosedTableBookingStatus(current?.status)) {
        await settleDepositOnClosedBooking(supabase, {
          bookingId,
          captureId,
          orderId,
          amountGbp: capturedAmountGbp,
          source,
        })
        return { ok: false, code: 'CAPTURED_BOOKING_UPDATE_FAILED' }
      }
    }

    if (updateError || !updated) {
      return await captureNotRecorded(supabase, input, {
        captureId,
        amountGbp: capturedAmountGbp,
        detail: updateError?.message || 'the booking was no longer payable at update time',
      })
    }

    void logAuditEvent({
      operation_type: 'payment.captured',
      resource_type: 'table_booking',
      resource_id: bookingId,
      operation_status: 'success',
      additional_info: { orderId, transactionId: captureId, bookingId, lockedAmountGbp: capturedAmountGbp, source },
    })

    const { confirmationChannel } = await sendTableBookingDepositCapturedNotifications(supabase, {
      tableBookingId: bookingId,
      customerId: booking.customer_id,
      createdVia: input.createdVia,
    })

    return { ok: true, alreadyRecorded: false, confirmationChannel }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (moneyTaken) {
      // The money has moved: never tell the guest to try again.
      return await captureNotRecorded(supabase, input, { captureId, amountGbp: capturedAmountGbp, detail: message })
    }
    auditFailure(bookingId, 'payment.capture_failed', { orderId, error: message, bookingId })
    return { ok: false, code: 'CAPTURE_FAILED', detail: { paypal: describePayPalError(error) } }
  }
}

async function captureNotRecorded(
  supabase: SupabaseClient<any, 'public', any>,
  input: CaptureTableDepositInput,
  failure: { captureId: string | null; amountGbp: number | null; detail: string },
): Promise<CaptureTableDepositResult> {
  auditFailure(input.bookingId, 'payment.capture_local_update_failed', {
    orderId: input.orderId,
    transactionId: failure.captureId,
    dbError: failure.detail,
    action_needed: 'Manual reconciliation required: PayPal capture succeeded but the booking was not updated',
  })
  // The guest is told the team has been notified: make that true (BK-114).
  await alertTableDepositNeedsAPerson(supabase, {
    bookingId: input.bookingId,
    kind: 'capture_not_recorded',
    amountGbp: failure.amountGbp,
    orderId: input.orderId,
    captureId: failure.captureId,
    detail: failure.detail,
    source: input.source,
  })
  return { ok: false, code: 'CAPTURED_BOOKING_UPDATE_FAILED' }
}

