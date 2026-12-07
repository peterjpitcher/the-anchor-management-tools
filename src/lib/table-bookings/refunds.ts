import { createStripeRefund } from '@/lib/payments/stripe'
import { PAYPAL_DEFAULT_CURRENCY, refundPayPalPayment } from '@/lib/paypal'
import { formatPounds } from '@/lib/money-alerts'
import { createAdminClient } from '@/lib/supabase/admin'
import { alertTableDepositNeedsAPerson } from '@/lib/table-bookings/deposit-alerts'
import { AuditService } from '@/services/audit'
import { logger } from '@/lib/logger'
import { londonCalendarDaysUntil, toLocalIsoDate } from '@/lib/dateUtils'
import { resolveSeasonalDepositRefund } from './deposit-refund'
import { GROUP_DEPOSIT_REFUND_CUTOFF_DAYS } from './deposit'

/**
 * `chosen` is an amount a manager picked (owner decision D7), which is neither tier: the message
 * then states the amount without naming a rule.
 */
type RefundTier = 'full' | 'half' | 'none' | 'chosen'

/** Who cancelled the booking, which decides the rule the refund follows (BK-046). */
export type TableCancelledBy = 'guest' | 'venue'

/**
 * The terms a cancellation refund is worked out on (BK-046 and BK-041, owner decision D7).
 *
 *  - A guest's cancellation (the default) follows the booking's own terms: the seasonal cutoff
 *    it was sold on, or the group rule (all of it 2 or more days before, none after).
 *  - A cancellation by the pub refunds the whole deposit. The guest did nothing wrong; applying
 *    their own terms told them they had lost money and left staff to refund by hand.
 *  - A manager may choose the amount instead, starting from what the guest actually paid. It is
 *    capped at what is still held. The route checks the manager's permission before passing it.
 */
export type DepositRefundTerms = {
  cancelledBy?: TableCancelledBy
  managerAmountGbp?: number | null
  /**
   * PayPal took the deposit after the booking was cancelled (BK-047, owner decision D19). The
   * guest paid for a table that was no longer theirs, so all of it goes back.
   */
  paidAfterCancellation?: boolean
}

export type RefundResult =
  | {
      refunded: false
      /**
       * `terms_unreadable` means the seasonal refund snapshot could not be read, so nothing was
       * refunded on purpose. It is a refusal, not a "no deposit found": a person has to look.
       *
       * `refund_failed` means a deposit WAS paid and we tried to return it and could not. It is the
       * one reason that means money is owed, so it must never be reported to the guest as if no
       * deposit existed.
       *
       * `cash_refund_due` is a deposit taken in cash at the bar (BK-041). There is nothing to send
       * back automatically, so the amount owed is returned for a person to hand back at the bar,
       * and a manager has been told (owner decision D19).
       *
       * `seasonal_cutoff` is a seasonal booking cancelled inside the cutoff it was sold on (for
       * Christmas, fewer than 7 days before). It is kept apart from `zero_tier`, the group rule's
       * "fewer than 2 days before", so the guest is told the rule that actually applied.
       */
      reason:
        | 'no_deposit'
        | 'zero_tier'
        | 'seasonal_cutoff'
        | 'already_refunded'
        | 'terms_unreadable'
        | 'refund_failed'
        | 'cash_refund_due'
      /** Who cancelled, when the pub did, so the message can say so. */
      cancelledBy?: TableCancelledBy
      /** The booking's own refund cutoff in days, with `seasonal_cutoff`. */
      cutoffDays?: number
      /** True when the guest has money with us that this call did not return. */
      depositOwed?: boolean
      /** Pence still held, when known, so the caller can say so. */
      amountOwedPence?: number
    }
  | {
      refunded: true
      amountPence: number
      refundId: string
      tier: RefundTier
      /** Who cancelled, when the pub did, so the message can say so. */
      cancelledBy?: TableCancelledBy
      /**
       * Pence that had already gone back before this refund (a staff part refund), when any had.
       * `amountPence` is then only the rest of what the guest was due, and the message says so.
       */
      alreadyReturnedPence?: number
    }

/**
 * The group deposit's refund rule (owner decision, 6 December 2026): the whole deposit back
 * GROUP_DEPOSIT_REFUND_CUTOFF_DAYS (2) or more days before the booking, nothing closer than that.
 *
 * It replaced the sliding bands (7 or more days in full, 3 to 6 days half, inside 3 days none).
 * Nothing produces the `half` tier any more; the type and the guest wording keep it only so a
 * cancellation message from before the change can still be restated from its recorded facts.
 */
function calculateRefundTier(bookingDate: Date): { percent: number; tier: RefundTier } {
  // Whole Europe/London calendar days, the same count the seasonal cutoff uses (BK-111).
  const days = londonCalendarDaysUntil(bookingDate) ?? 0
  if (days >= GROUP_DEPOSIT_REFUND_CUTOFF_DAYS) return { percent: 100, tier: 'full' }
  return { percent: 0, tier: 'none' }
}

/**
 * Refunds a table booking deposit if one was paid, on whichever provider took it.
 *
 * WHY THIS READS TWO LEDGERS
 *
 * Deposits used to be taken by Stripe, which wrote a `payments` row carrying a
 * `stripe_payment_intent_id`. They are now taken by PayPal, which writes nothing to
 * `payments` at all: the capture is recorded on the booking itself, as
 * `paypal_deposit_capture_id` plus `deposit_amount_locked`.
 *
 * This function only ever looked at the Stripe ledger, so from the day the flow moved it
 * returned `no_deposit` for every real deposit. Cancelling a booking silently kept the
 * guest's money, and because `no_deposit` is also what a genuinely deposit-free booking
 * returns, the cancellation SMS told them nothing at all. The last Stripe deposit was
 * 2026-03-14; everything since has been PayPal.
 *
 * The Stripe branch is kept for those historical rows, which can still be cancelled.
 *
 * amount in the payments table is stored in pounds (e.g. 70.00 for £70).
 * Stripe refund amounts are in pence (minor units).
 */
export async function refundTableBookingDeposit(
  tableBookingId: string,
  bookingDate: Date,
  terms: DepositRefundTerms = {},
): Promise<RefundResult> {
  const result = await refundTableBookingDepositOnTerms(tableBookingId, bookingDate, terms)
  // The pub cancelled: the message apologises and says so, whatever happened to the money.
  return terms.cancelledBy === 'venue' ? { ...result, cancelledBy: 'venue' } : result
}

async function refundTableBookingDepositOnTerms(
  tableBookingId: string,
  bookingDate: Date,
  terms: DepositRefundTerms,
): Promise<RefundResult> {
  // The service-role client, not the caller's session. A guest cancelling through their manage
  // link, or answering "no" to the confirm text, has no session, and RLS hides table_bookings and
  // payments from anon: the reads came back empty, so a paid PayPal deposit read as no deposit and
  // was never refunded (BK-002, 24 October review). Every caller authorises before getting here:
  // the staff routes check permissions and the guest routes check the hashed token.
  const supabase = createAdminClient()

  const { data: payment } = await supabase
    .from('payments')
    .select('id, amount, stripe_payment_intent_id, status')
    .eq('table_booking_id', tableBookingId)
    .eq('charge_type', 'table_deposit')
    .eq('status', 'succeeded')
    .maybeSingle()

  if (!payment?.stripe_payment_intent_id) {
    // No Stripe deposit. Before concluding there is no deposit at all, check the
    // ledger the money actually lives in now, and for a deposit taken in cash.
    return await refundPayPalDeposit(supabase, tableBookingId, bookingDate, terms, {
      cashLedgerAmountGbp: payment ? toGbp(payment.amount) : null,
    })
  }

  // Stripe is historical (the last deposit was 2026-03-14 and no Stripe-paid booking is still to
  // come), so its path keeps the guest's own terms and nothing new is built on it.
  if (payment.status === 'refunded') return { refunded: false, reason: 'already_refunded' }

  // A booking that snapshotted a seasonal refund cutoff is governed by the promise the guest was
  // actually shown when they paid: full refund up to N days before the booking date, nothing
  // inside it. Not the group rule, which is a different promise and was never made to
  // them. The cutoff is read from the BOOKING, never from booking_periods, so a manager editing or
  // archiving the period afterwards cannot rewrite terms someone has already paid against.
  const { data: bookingTerms, error: bookingTermsError } = await supabase
    .from('table_bookings')
    .select('booking_date, deposit_refund_cutoff_days, booking_period_code')
    .eq('id', tableBookingId)
    .maybeSingle()

  // FAIL CLOSED. An unreadable snapshot is not evidence that there is no promise to keep. The
  // obvious trigger is a stale PostgREST schema cache in the minutes after the migration adds these
  // columns, and reading that as "no seasonal terms" would refund a cutoff-14 booking in full ten
  // days out, with no override and no audit row. Refusing costs a manual refund; guessing costs
  // money that should never have gone back.
  if (bookingTermsError) {
    logger.error('Could not read the seasonal refund terms, so no automatic refund was issued', {
      metadata: { tableBookingId, error: bookingTermsError.message },
    })
    return { refunded: false, reason: 'terms_unreadable' }
  }

  const seasonalCutoff = bookingTerms?.deposit_refund_cutoff_days
  if (seasonalCutoff !== null && seasonalCutoff !== undefined) {
    const decision = resolveSeasonalDepositRefund({
      bookingDate: bookingTerms?.booking_date ?? toLocalIsoDate(bookingDate),
      refundCutoffDays: Number(seasonalCutoff),
      depositAmount: Number(payment.amount) || 0,
    })

    if (!decision.entitled) {
      logger.info('Seasonal deposit not refunded: inside the window the guest was told about', {
        metadata: {
          tableBookingId,
          bookingPeriodCode: bookingTerms?.booking_period_code ?? null,
          daysBefore: decision.daysBefore,
          cutoffDays: decision.cutoffDays,
        },
      })
      return { refunded: false, reason: 'seasonal_cutoff', cutoffDays: decision.cutoffDays }
    }

    // The seasonal promise is all or nothing, so an entitled refund is the whole deposit.
    return await issueStripeRefund(supabase, {
      tableBookingId,
      payment,
      refundAmountPence: Math.round(decision.amount * 100),
      tier: 'full',
    })
  }

  const { percent, tier } = calculateRefundTier(bookingDate)
  if (percent === 0) return { refunded: false, reason: 'zero_tier' }

  // amount is in pounds; Stripe needs pence
  const refundAmountPence = Math.round(payment.amount * percent)

  return await issueStripeRefund(supabase, { tableBookingId, payment, refundAmountPence, tier })
}

type DepositPaymentRow = {
  id: string
  amount: number
  stripe_payment_intent_id: string
  status: string
}

/**
 * Issues the Stripe refund and reconciles our record of it.
 *
 * Shared by the seasonal rule and the legacy tier so there is one place that talks to Stripe and
 * one place that handles the dangerous state: money returned to the guest, our own row not updated.
 */
async function issueStripeRefund(
  supabase: ReturnType<typeof createAdminClient>,
  args: {
    tableBookingId: string
    payment: DepositPaymentRow
    refundAmountPence: number
    tier: RefundTier
  },
): Promise<RefundResult> {
  const { tableBookingId, payment, refundAmountPence, tier } = args

  if (refundAmountPence <= 0) return { refunded: false, reason: 'zero_tier' }

  const stripeRefund = await createStripeRefund({
    paymentIntentId: payment.stripe_payment_intent_id,
    amountMinor: refundAmountPence,
    reason: 'requested_by_customer',
    metadata: { table_booking_id: tableBookingId, refund_tier: tier },
    idempotencyKey: `tbl-refund-${payment.id}-${tier}`,
  })

  // Stripe refund succeeded, so attempt the DB update. If that fails, the customer has received
  // their money but our records are inconsistent. We log a critical audit event for manual
  // reconciliation and rethrow so the caller knows the state is dirty.
  const { error: dbUpdateError } = await supabase
    .from('payments')
    .update({
      status: tier === 'full' ? 'refunded' : 'partially_refunded',
      refund_amount: refundAmountPence / 100,
      updated_at: new Date().toISOString(),
    })
    .eq('id', payment.id)

  if (dbUpdateError) {
    logger.error('Stripe refund succeeded but the DB payment update failed, so manual reconciliation is required', {
      metadata: {
        tableBookingId,
        paymentId: payment.id,
        stripeRefundId: stripeRefund.id,
        amountPence: refundAmountPence,
        tier,
        dbError: dbUpdateError.message,
      },
    })

    await AuditService.logAuditEvent({
      operation_type: 'table_booking.refund_stripe_success_db_failed',
      resource_type: 'table_booking',
      resource_id: tableBookingId,
      operation_status: 'failure',
      error_message: dbUpdateError.message,
      additional_info: {
        stripe_refund_id: stripeRefund.id,
        payment_id: payment.id,
        amount_pence: refundAmountPence,
        tier,
      },
    })

    throw new Error(
      `Stripe refund ${stripeRefund.id} succeeded (${refundAmountPence}p) but DB update failed: ${dbUpdateError.message}`
    )
  }

  return { refunded: true, amountPence: refundAmountPence, refundId: stripeRefund.id, tier }
}

/* ------------------------------------------------------------------ */
/*  PayPal deposits                                                     */
/* ------------------------------------------------------------------ */

type PayPalDepositBooking = {
  paypal_deposit_capture_id: string | null
  payment_method: string | null
  deposit_amount_locked: number | string | null
  deposit_amount: number | string | null
  payment_status: string | null
  deposit_refund_status: string | null
  booking_date: string | null
  deposit_refund_cutoff_days: number | null
  booking_period_code: string | null
}

function toGbp(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * Refunds a deposit that PayPal took, using the same entitlement rules as the Stripe path.
 *
 * The money is recorded on the booking, not in `payments`, so that is what this reads. A
 * failure here returns `refund_failed` with `depositOwed`, never `no_deposit`: the caller
 * has to be able to tell "there was nothing to refund" apart from "we owe this guest money
 * and could not send it", because those two produce very different messages to a customer.
 */
async function refundPayPalDeposit(
  supabase: ReturnType<typeof createAdminClient>,
  tableBookingId: string,
  bookingDate: Date,
  terms: DepositRefundTerms,
  ledger: { cashLedgerAmountGbp: number | null },
): Promise<RefundResult> {
  const { data: booking, error: bookingError } = await supabase
    .from('table_bookings')
    .select(
      'paypal_deposit_capture_id, payment_method, deposit_amount_locked, deposit_amount, payment_status, deposit_refund_status, booking_date, deposit_refund_cutoff_days, booking_period_code',
    )
    .eq('id', tableBookingId)
    .maybeSingle<PayPalDepositBooking>()

  // Same fail-closed reasoning as the Stripe path: an unreadable booking is not evidence
  // that no deposit was taken.
  if (bookingError) {
    logger.error('Could not read the booking to check for a PayPal deposit, so no refund was issued', {
      metadata: { tableBookingId, error: bookingError.message },
    })
    return { refunded: false, reason: 'terms_unreadable' }
  }

  const captureId = booking?.paypal_deposit_capture_id
  if (!captureId) {
    // A deposit taken in cash at the bar has no capture to refund (BK-041). It used to read as
    // no deposit at all: nothing was worked out, nobody was told, and the guest heard nothing
    // about their money.
    if (booking && isCashDeposit(booking, ledger.cashLedgerAmountGbp)) {
      return await cashDepositOwed(supabase, tableBookingId, bookingDate, booking, terms, ledger.cashLedgerAmountGbp)
    }
    return { refunded: false, reason: 'no_deposit' }
  }

  const depositGbp = toGbp(booking?.deposit_amount_locked) ?? toGbp(booking?.deposit_amount)
  if (depositGbp === null || depositGbp <= 0) {
    // A capture id with no amount is a broken record, not an absent deposit. Say so.
    logger.error('Booking has a PayPal capture but no readable deposit amount, so no refund was issued', {
      metadata: { tableBookingId, captureId },
    })
    return { refunded: false, reason: 'refund_failed', depositOwed: true }
  }

  const alreadyRefunded = booking?.deposit_refund_status === 'refunded'
  if (alreadyRefunded) return { refunded: false, reason: 'already_refunded' }

  const entitlement = resolveEntitlement(tableBookingId, bookingDate, booking, depositGbp, terms)
  if ('refused' in entitlement) return entitlement.refused
  const { entitledGbp, tier, requestKey, ledgerReason } = entitlement

  /*
   * What the guest is due now is their entitlement LESS what has already gone back.
   *
   * Staff can part refund a deposit before the booking is cancelled. This used to ask PayPal for
   * the whole entitlement regardless; PayPal refused anything past what was left on the capture,
   * and the guest was told we owed them the full figure. A part refund made in cash would not
   * have been refused at all, and the guest would have been paid twice.
   */
  const soFar = await readDepositRefundsSoFar(tableBookingId)
  if (!soFar) {
    // FAIL CLOSED, as with unreadable terms: not knowing what has gone back is not evidence that
    // nothing has. A person has to look, and the guest is told we will be in touch.
    await AuditService.logAuditEvent({
      operation_type: 'table_booking.refund_ledger_unreadable',
      resource_type: 'table_booking',
      resource_id: tableBookingId,
      operation_status: 'failure',
      additional_info: {
        paypal_capture_id: captureId,
        entitled_gbp: entitledGbp,
        tier,
        action_needed:
          'The booking was cancelled but no deposit refund was issued, because the refunds already made could not be read. Check the Refund History and refund what is due by hand',
      },
    })
    await alertTableDepositNeedsAPerson(supabase, {
      bookingId: tableBookingId,
      kind: 'refund_ledger_unreadable',
      amountGbp: entitledGbp,
      captureId,
      source: 'table booking cancellation',
    })
    return { refunded: false, reason: 'terms_unreadable' }
  }

  const refundGbp = amountDueNow(entitlement, depositGbp, soFar.reservedGbp)
  // Everything they were due has already gone back, or is on its way.
  if (refundGbp <= 0) return { refunded: false, reason: 'already_refunded' }

  let refund: Awaited<ReturnType<typeof refundPayPalPayment>>
  try {
    refund = await refundPayPalPayment(
      captureId,
      refundGbp,
      // Deterministic, so a retry of the same cancellation cannot refund twice.
      // A manager's later choice after an earlier refund is a new refund, so it gets its own key.
      entitlement.chosenNow && soFar.reservedGbp > 0
        ? `${requestKey}-after-${Math.round(soFar.reservedGbp * 100)}`
        : requestKey,
      PAYPAL_DEFAULT_CURRENCY,
    )
  } catch (error) {
    // The guest's money is still with us and the caller is about to cancel their booking.
    // Record it loudly and tell the caller money is owed.
    logger.error('PayPal deposit refund failed, so the guest is owed money', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { tableBookingId, captureId, refundGbp, tier },
    })
    await AuditService.logAuditEvent({
      operation_type: 'table_booking.refund_failed_deposit_owed',
      resource_type: 'table_booking',
      resource_id: tableBookingId,
      operation_status: 'failure',
      error_message: error instanceof Error ? error.message : String(error),
      additional_info: {
        paypal_capture_id: captureId,
        amount_gbp: refundGbp,
        tier,
        action_needed: 'Refund this guest manually: the booking was cancelled but the deposit was not returned',
      },
    })
    await alertTableDepositNeedsAPerson(supabase, {
      bookingId: tableBookingId,
      kind: 'refund_failed',
      amountGbp: refundGbp,
      captureId,
      detail: error instanceof Error ? error.message.slice(0, 200) : null,
      source: 'table booking cancellation',
    })
    return {
      refunded: false,
      reason: 'refund_failed',
      depositOwed: true,
      amountOwedPence: Math.round(refundGbp * 100),
    }
  }

  await recordPayPalDepositRefund({ tableBookingId, captureId, refund, refundGbp, depositGbp, tier, reason: ledgerReason })

  // Over everything that has gone back, not this refund alone: the rest of a part-refunded
  // deposit completes it.
  const isFull = soFar.completedGbp + refundGbp >= depositGbp - 0.005

  /*
   * Reconcile BOTH columns.
   *
   * `deposit_refund_status` alone was not enough: `payment_status` stayed `completed`, so a
   * fully refunded booking still read as paid to `hasUnpaidRequiredDeposit` and to the
   * deposit-timeout cron's `hasCapturedDeposit`. The parking flow already updates both; table
   * bookings were left out of that same fix in two files.
   */
  const { error: updateError } = await supabase
    .from('table_bookings')
    .update({
      deposit_refund_status: isFull ? 'refunded' : 'partially_refunded',
      payment_status: isFull ? 'refunded' : 'partial_refund',
      updated_at: new Date().toISOString(),
    })
    .eq('id', tableBookingId)

  if (updateError) {
    // Money HAS gone back. Do not report failure to the caller, or a retry would refund
    // again; record it for reconciliation instead.
    logger.error('PayPal refund succeeded but the booking update failed, so manual reconciliation is required', {
      metadata: { tableBookingId, captureId, refundId: refund.refundId, dbError: updateError.message },
    })
    await AuditService.logAuditEvent({
      operation_type: 'table_booking.refund_paypal_success_db_failed',
      resource_type: 'table_booking',
      resource_id: tableBookingId,
      operation_status: 'failure',
      error_message: updateError.message,
      additional_info: {
        paypal_refund_id: refund.refundId,
        paypal_capture_id: captureId,
        amount_gbp: refundGbp,
        tier,
        action_needed: 'PayPal refund succeeded but the booking row was not updated',
      },
    })
    await alertTableDepositNeedsAPerson(supabase, {
      bookingId: tableBookingId,
      kind: 'refund_not_recorded',
      amountGbp: refundGbp,
      captureId,
      refundId: refund.refundId,
      detail: 'the booking row was not updated',
      source: 'table booking cancellation',
    })
  }

  await AuditService.logAuditEvent({
    operation_type: 'table_booking.deposit_refunded',
    resource_type: 'table_booking',
    resource_id: tableBookingId,
    operation_status: 'success',
    additional_info: {
      provider: 'paypal',
      paypal_refund_id: refund.refundId,
      paypal_capture_id: captureId,
      amount_gbp: refundGbp,
      tier,
    },
  })

  return {
    refunded: true,
    amountPence: Math.round(refundGbp * 100),
    refundId: refund.refundId,
    tier,
    ...(soFar.reservedGbp > 0 ? { alreadyReturnedPence: Math.round(soFar.reservedGbp * 100) } : {}),
  }
}

export type SmallerPartyRefundResult =
  | {
      refunded: true
      /** What went back on this change. */
      amountGbp: number
      /** What is still held after it: the deposit the smaller party owes. */
      heldGbp: number
      refundId: string
    }
  | {
      refunded: false
      /**
       * `not_automatic`: the rule does not cover this booking (not a PayPal group deposit, seasonal
       * terms, fewer than 2 days before, the new size owes nothing, or the record could not be
       * read), so a person decides, as before. `nothing_due`: what is held is already no more than
       * the new size owes. `refund_failed`: the guest is due money and PayPal would not send it.
       */
      reason: 'not_automatic' | 'nothing_due' | 'refund_failed'
      /** Pounds the guest is due and did not get, with `refund_failed`. */
      amountGbp?: number
    }

/**
 * A paid group deposit follows a party that gets smaller (owner decision, 6 December 2026): when
 * the party is reduced GROUP_DEPOSIT_REFUND_CUTOFF_DAYS (2) or more days before the booking, the
 * deposit for the places dropped goes back to the guest's PayPal straight away. It is the same
 * promise as a cancellation, made per place: a party of 10 that becomes 8 two days ahead could
 * have cancelled and rebooked for 8, so they are not made to.
 *
 * Deliberately narrow, and it refuses rather than guesses:
 *  - PayPal captures only. Cash goes back across the bar, so a person does that.
 *  - The group rule only (`deposit_rule = 'group'`, no seasonal cutoff). A seasonal deposit was sold
 *    on its own terms and stays with a manager.
 *  - Only while the smaller party still owes a deposit. A party that drops under the line is due
 *    the whole deposit back, and a manager sends that from the booking: a fully refunded booking
 *    still carries its capture, so one that then grew again would never be asked to pay.
 *  - Closer than the cutoff, nothing moves: the deposit is settled on the bill, as before.
 *
 * `owedAtNewSizeGbp` is what the new size owes, priced by the caller from the one deposit rule.
 * What goes back is what is still held (the capture less every refund already made or on its way)
 * less that figure, so a second reduction, or a staff part refund made earlier, is never paid twice.
 */
export async function refundDepositForSmallerParty(
  tableBookingId: string,
  input: { newPartySize: number; owedAtNewSizeGbp: number; now?: Date },
): Promise<SmallerPartyRefundResult> {
  const notAutomatic: SmallerPartyRefundResult = { refunded: false, reason: 'not_automatic' }
  const owedGbp = Math.round(input.owedAtNewSizeGbp * 100) / 100
  if (!Number.isFinite(owedGbp) || owedGbp <= 0) return notAutomatic

  const supabase = createAdminClient()
  const { data: booking, error: bookingError } = await supabase
    .from('table_bookings')
    .select(
      'paypal_deposit_capture_id, payment_method, deposit_amount_locked, deposit_amount, payment_status, deposit_refund_status, booking_date, deposit_refund_cutoff_days, deposit_rule',
    )
    .eq('id', tableBookingId)
    .maybeSingle<
      Pick<
        PayPalDepositBooking,
        | 'paypal_deposit_capture_id'
        | 'payment_method'
        | 'deposit_amount_locked'
        | 'deposit_amount'
        | 'payment_status'
        | 'deposit_refund_status'
        | 'booking_date'
        | 'deposit_refund_cutoff_days'
      > & { deposit_rule: string | null }
    >()

  if (bookingError || !booking) {
    logger.error('Could not read the booking to refund a smaller party, so nothing was refunded', {
      metadata: { tableBookingId, error: bookingError?.message ?? 'booking not found' },
    })
    return notAutomatic
  }

  const captureId = booking.paypal_deposit_capture_id
  if (!captureId || booking.payment_method === 'cash') return notAutomatic
  if (booking.deposit_rule !== 'group') return notAutomatic
  if (booking.deposit_refund_cutoff_days !== null && booking.deposit_refund_cutoff_days !== undefined) return notAutomatic
  if (booking.deposit_refund_status === 'refunded' || booking.payment_status === 'refunded') return notAutomatic

  const daysBefore = booking.booking_date ? londonCalendarDaysUntil(booking.booking_date, input.now) : null
  if (daysBefore === null || daysBefore < GROUP_DEPOSIT_REFUND_CUTOFF_DAYS) return notAutomatic

  const depositGbp = toGbp(booking.deposit_amount_locked) ?? toGbp(booking.deposit_amount)
  if (depositGbp === null || depositGbp <= 0) return notAutomatic

  // FAIL CLOSED, as a cancellation does: not knowing what has gone back is not evidence that
  // nothing has.
  const soFar = await readDepositRefundsSoFar(tableBookingId)
  if (!soFar) return notAutomatic

  const heldGbp = Math.round((depositGbp - soFar.reservedGbp) * 100) / 100
  const refundGbp = Math.round((heldGbp - owedGbp) * 100) / 100
  if (refundGbp <= 0) return { refunded: false, reason: 'nothing_due' }

  /*
   * RESERVE BEFORE PAYING, under the ledger's own lock.
   *
   * Two reductions made at the same moment (10 to 9, then 9 to 8) would each read the same ledger
   * and each send its own difference: GBP 10 and GBP 20 against a deposit that should keep GBP 80.
   * reserve_refund_balance takes an advisory lock per booking, adds up what is already reserved
   * and refuses an amount past the balance it is given. The balance given here is not the whole
   * deposit but the most that may ever go back while this party still owes `owedGbp`, so the
   * second of two overlapping changes is refused and left for a manager, never paid on a stale sum.
   */
  const requestKey = `tbl-paypal-refund-${tableBookingId}-smaller-${Math.round(soFar.reservedGbp * 100)}-${Math.round(refundGbp * 100)}`
  const refundableWhileOwed = Math.round((depositGbp - owedGbp) * 100) / 100
  const reason = `Party reduced to ${input.newPartySize}: deposit refunded for the places dropped`
  const { data: reserved, error: reserveError } = await supabase.rpc('reserve_refund_balance', {
    p_source_type: 'table_booking',
    p_source_id: tableBookingId,
    p_original_amount: refundableWhileOwed,
    p_amount: refundGbp,
    p_refund_method: 'paypal',
    p_reason: reason,
    p_initiated_by: null,
    p_paypal_capture_id: captureId,
    p_paypal_request_id: requestKey,
  })
  const reservedRow = (Array.isArray(reserved) ? reserved[0] : reserved) as { refund_id?: string } | null
  if (reserveError || !reservedRow?.refund_id) {
    logger.warn('Could not reserve the refund for a smaller party, so nothing was refunded', {
      metadata: { tableBookingId, refundGbp, error: reserveError?.message ?? 'no row returned' },
    })
    return notAutomatic
  }
  const refundRowId = reservedRow.refund_id

  // The row as the Refund History should read it: against the amount captured, made by the rule
  // and not by a member of staff, and with no generic refund notice to follow.
  const { error: labelError } = await supabase
    .from('payment_refunds')
    .update({ original_amount: depositGbp, initiated_by_type: 'system', notification_status: 'skipped' })
    .eq('id', refundRowId)
  if (labelError) {
    logger.error('Could not label the reserved refund row for a smaller party', {
      metadata: { tableBookingId, refundRowId, dbError: labelError.message },
    })
  }

  let refund: Awaited<ReturnType<typeof refundPayPalPayment>>
  try {
    refund = await refundPayPalPayment(captureId, refundGbp, requestKey, PAYPAL_DEFAULT_CURRENCY)
  } catch (error) {
    // PayPal refused, so no money moved: release the reservation.
    const failureMessage = error instanceof Error ? error.message : String(error)
    const { error: releaseError } = await supabase
      .from('payment_refunds')
      .update({ status: 'failed', failed_at: new Date().toISOString(), failure_message: failureMessage.slice(0, 500) })
      .eq('id', refundRowId)
    logger.error('PayPal refund for a smaller party failed, so the guest is owed money', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { tableBookingId, captureId, refundGbp, newPartySize: input.newPartySize, releaseError: releaseError?.message ?? null },
    })
    await AuditService.logAuditEvent({
      operation_type: 'table_booking.refund_failed_deposit_owed',
      resource_type: 'table_booking',
      resource_id: tableBookingId,
      operation_status: 'failure',
      error_message: failureMessage,
      additional_info: {
        paypal_capture_id: captureId,
        amount_gbp: refundGbp,
        new_party_size: input.newPartySize,
        action_needed: 'Refund this guest manually: the party got smaller in time but the deposit for the places dropped was not returned',
      },
    })
    await alertTableDepositNeedsAPerson(supabase, {
      bookingId: tableBookingId,
      kind: 'refund_failed',
      amountGbp: refundGbp,
      captureId,
      detail: failureMessage.slice(0, 200),
      source: 'table booking party size change',
    })
    return { refunded: false, reason: 'refund_failed', amountGbp: refundGbp }
  }

  // PayPal answered, so money may have moved: from here a failure is bookkeeping, never "failed".
  const paypalStatus = PAYPAL_REFUND_STATUSES.find((status) => status === String(refund.status ?? '').toUpperCase()) ?? null
  const rowStatus = paypalStatus === 'COMPLETED'
    ? 'completed'
    : paypalStatus === 'FAILED' || paypalStatus === 'CANCELLED' ? 'failed' : 'pending'
  const settledAt = new Date().toISOString()
  const { error: settleError } = await supabase
    .from('payment_refunds')
    .update({
      status: rowStatus,
      paypal_refund_id: refund.refundId,
      paypal_status: paypalStatus,
      paypal_status_details: refund.statusDetails ?? null,
      completed_at: rowStatus === 'completed' ? settledAt : null,
      failed_at: rowStatus === 'failed' ? settledAt : null,
      failure_message: rowStatus === 'failed' ? (refund.statusDetails ?? `PayPal status: ${paypalStatus}`) : null,
    })
    .eq('id', refundRowId)
  if (settleError) {
    logger.error('PayPal refund for a smaller party went through but its Refund History row was not settled', {
      metadata: { tableBookingId, captureId, refundId: refund.refundId, refundRowId, dbError: settleError.message },
    })
    await alertTableDepositNeedsAPerson(supabase, {
      bookingId: tableBookingId,
      kind: 'refund_not_recorded',
      amountGbp: refundGbp,
      captureId,
      refundId: refund.refundId,
      detail: 'the Refund History row is still pending',
      source: 'table booking party size change',
    })
  }
  if (rowStatus === 'failed') {
    // PayPal took the request and then declined it: nothing went back.
    await alertTableDepositNeedsAPerson(supabase, {
      bookingId: tableBookingId,
      kind: 'refund_failed',
      amountGbp: refundGbp,
      captureId,
      refundId: refund.refundId,
      detail: refund.statusDetails ?? `PayPal status: ${paypalStatus}`,
      source: 'table booking party size change',
    })
    return { refunded: false, reason: 'refund_failed', amountGbp: refundGbp }
  }

  // payment_status says part of the deposit has gone back; the amount captured stays on
  // deposit_amount_locked, which is what a later cancellation works its refund out from.
  const { error: updateError } = await supabase
    .from('table_bookings')
    .update({
      deposit_refund_status: 'partially_refunded',
      payment_status: 'partial_refund',
      updated_at: new Date().toISOString(),
    })
    .eq('id', tableBookingId)

  if (updateError) {
    // Money HAS gone back, and the Refund History has it. Do not report failure, or a retry
    // would be attempted; record it for reconciliation instead.
    logger.error('PayPal refund for a smaller party succeeded but the booking update failed', {
      metadata: { tableBookingId, captureId, refundId: refund.refundId, dbError: updateError.message },
    })
    await alertTableDepositNeedsAPerson(supabase, {
      bookingId: tableBookingId,
      kind: 'refund_not_recorded',
      amountGbp: refundGbp,
      captureId,
      refundId: refund.refundId,
      detail: 'the booking row was not updated',
      source: 'table booking party size change',
    })
  }

  await AuditService.logAuditEvent({
    operation_type: 'table_booking.deposit_refunded',
    resource_type: 'table_booking',
    resource_id: tableBookingId,
    operation_status: 'success',
    additional_info: {
      provider: 'paypal',
      paypal_refund_id: refund.refundId,
      paypal_capture_id: captureId,
      amount_gbp: refundGbp,
      held_gbp: owedGbp,
      reason: 'party_reduced',
      new_party_size: input.newPartySize,
    },
  })

  return { refunded: true, amountGbp: refundGbp, heldGbp: owedGbp, refundId: refund.refundId }
}

type Entitlement =
  | { entitledGbp: number; tier: RefundTier; requestKey: string; ledgerReason?: string; chosenNow?: boolean }
  | { refused: RefundResult }

/**
 * What goes back now. An entitlement covers the deposit's whole life, so earlier refunds come off
 * it. A manager's chosen amount is different: they pick it from what is still held, so it is this
 * refund, capped at what is left, and earlier refunds are not taken off a second time.
 */
function amountDueNow(
  entitlement: { entitledGbp: number; chosenNow?: boolean },
  depositGbp: number,
  reservedGbp: number,
): number {
  const due = entitlement.chosenNow
    ? Math.min(entitlement.entitledGbp, depositGbp - reservedGbp)
    : entitlement.entitledGbp - reservedGbp
  return Math.round(due * 100) / 100
}

/**
 * What the guest is due: the whole deposit when the pub cancelled, or the booking's own terms when
 * the guest did, before anything already returned is taken off; or a manager's chosen amount for
 * this refund alone (`chosenNow`, see amountDueNow).
 */
function resolveEntitlement(
  tableBookingId: string,
  bookingDate: Date,
  booking: Pick<PayPalDepositBooking, 'booking_date' | 'deposit_refund_cutoff_days' | 'booking_period_code'> | null,
  depositGbp: number,
  terms: DepositRefundTerms,
): Entitlement {
  if (terms.paidAfterCancellation) {
    return {
      entitledGbp: depositGbp,
      tier: 'full',
      requestKey: `tbl-paypal-refund-${tableBookingId}-late`,
      ledgerReason: 'Paid after the booking was cancelled: refunded in full',
    }
  }

  const managerGbp = terms.managerAmountGbp
  if (typeof managerGbp === 'number' && Number.isFinite(managerGbp) && managerGbp > 0) {
    const entitledGbp = Math.min(Math.round(managerGbp * 100) / 100, depositGbp)
    const tier: RefundTier = entitledGbp >= depositGbp - 0.005 ? 'full' : 'chosen'
    return {
      entitledGbp,
      tier,
      chosenNow: true,
      requestKey: `tbl-paypal-refund-${tableBookingId}-chosen-${Math.round(entitledGbp * 100)}`,
    }
  }

  if (terms.cancelledBy === 'venue') {
    return { entitledGbp: depositGbp, tier: 'full', requestKey: `tbl-paypal-refund-${tableBookingId}-venue` }
  }

  // Entitlement: the seasonal promise the guest was shown wins over the sliding tier,
  // exactly as on the Stripe path.
  const seasonalCutoff = booking?.deposit_refund_cutoff_days
  if (seasonalCutoff !== null && seasonalCutoff !== undefined) {
    const decision = resolveSeasonalDepositRefund({
      bookingDate: booking?.booking_date ?? toLocalIsoDate(bookingDate),
      refundCutoffDays: Number(seasonalCutoff),
      depositAmount: depositGbp,
    })
    if (!decision.entitled) {
      logger.info('Seasonal deposit not refunded: inside the window the guest was told about', {
        metadata: {
          tableBookingId,
          bookingPeriodCode: booking?.booking_period_code ?? null,
          daysBefore: decision.daysBefore,
          cutoffDays: decision.cutoffDays,
        },
      })
      return { refused: { refunded: false, reason: 'seasonal_cutoff', cutoffDays: decision.cutoffDays } }
    }
    return { entitledGbp: decision.amount, tier: 'full', requestKey: `tbl-paypal-refund-${tableBookingId}-full` }
  }

  const { percent, tier } = calculateRefundTier(bookingDate)
  if (percent === 0) return { refused: { refunded: false, reason: 'zero_tier' } }
  const entitledGbp = Math.round(depositGbp * percent) / 100
  if (entitledGbp <= 0) return { refused: { refunded: false, reason: 'zero_tier' } }
  return { entitledGbp, tier, requestKey: `tbl-paypal-refund-${tableBookingId}-${tier}` }
}

/**
 * A deposit taken in cash at the bar (record_table_cash_deposit_v05): the booking says cash and
 * paid, or a succeeded deposit row with no provider id exists.
 */
function isCashDeposit(booking: PayPalDepositBooking, cashLedgerAmountGbp: number | null): boolean {
  // Refunded counts too, so a deposit already handed back reads as that, not as no deposit.
  const paid = ['completed', 'partial_refund', 'refunded'].includes(booking.payment_status ?? '')
  if (booking.payment_method === 'cash' && paid) return true
  return cashLedgerAmountGbp !== null && cashLedgerAmountGbp > 0 && booking.payment_method !== 'paypal'
}

/**
 * Works out what is owed on a cash deposit, under the same terms as a PayPal one, and puts it in
 * front of a person (BK-041, owner decision D19): cash goes back across the bar, so nothing can be
 * sent automatically. An audit row marks it `action_needed` and the manager is emailed once, so
 * they can hand it back and offer to rebook. The guest is told what is owed.
 */
async function cashDepositOwed(
  supabase: ReturnType<typeof createAdminClient>,
  tableBookingId: string,
  bookingDate: Date,
  booking: PayPalDepositBooking,
  terms: DepositRefundTerms,
  cashLedgerAmountGbp: number | null,
): Promise<RefundResult> {
  if (booking.payment_status === 'refunded' || booking.deposit_refund_status === 'refunded') {
    return { refunded: false, reason: 'already_refunded' }
  }

  // What the guest actually handed over, which the cash deposit row records.
  const paidGbp = cashLedgerAmountGbp ?? toGbp(booking.deposit_amount_locked) ?? toGbp(booking.deposit_amount)
  if (paidGbp === null || paidGbp <= 0) {
    logger.error('Booking has a cash deposit but no readable amount, so a person has to work out the refund', {
      metadata: { tableBookingId },
    })
    await recordCashRefundOwed(supabase, tableBookingId, null, terms)
    return { refunded: false, reason: 'cash_refund_due', depositOwed: true }
  }

  const entitlement = resolveEntitlement(tableBookingId, bookingDate, booking, paidGbp, terms)
  if ('refused' in entitlement) return entitlement.refused

  const soFar = await readDepositRefundsSoFar(tableBookingId)
  if (!soFar) {
    // Not knowing what has already been handed back is not evidence that nothing has.
    await recordCashRefundOwed(supabase, tableBookingId, entitlement.entitledGbp, terms, 'the refunds already made could not be read')
    return { refunded: false, reason: 'terms_unreadable' }
  }

  const owedGbp = amountDueNow(entitlement, paidGbp, soFar.reservedGbp)
  if (owedGbp <= 0) return { refunded: false, reason: 'already_refunded' }

  await recordCashRefundOwed(supabase, tableBookingId, owedGbp, terms)
  return {
    refunded: false,
    reason: 'cash_refund_due',
    depositOwed: true,
    amountOwedPence: Math.round(owedGbp * 100),
  }
}

async function recordCashRefundOwed(
  supabase: ReturnType<typeof createAdminClient>,
  tableBookingId: string,
  owedGbp: number | null,
  terms: DepositRefundTerms,
  problem?: string,
): Promise<void> {
  const amount = formatPounds(owedGbp)
  await AuditService.logAuditEvent({
    operation_type: 'table_booking.cash_refund_due',
    resource_type: 'table_booking',
    resource_id: tableBookingId,
    operation_status: 'failure',
    additional_info: {
      amount_gbp: owedGbp,
      cancelled_by: terms.cancelledBy ?? 'guest',
      manager_amount_gbp: terms.managerAmountGbp ?? null,
      action_needed: problem
        ? `The booking was cancelled with a cash deposit, but ${problem}. Check the Refund History and hand back what is due at the bar`
        : `Hand back the ${amount} cash deposit at the bar, then record it on the booking with Process Refund (method: cash)`,
    },
  }).catch(() => undefined)
  await alertTableDepositNeedsAPerson(supabase, {
    bookingId: tableBookingId,
    kind: 'cash_refund_due',
    amountGbp: owedGbp,
    detail: problem ?? (terms.cancelledBy === 'venue' ? 'the pub cancelled the booking' : null),
    source: 'table booking cancellation',
  })
}

/**
 * What the refund ledger says has already gone back on this deposit, or null when it cannot be read.
 *
 * `reservedGbp` counts completed and pending refunds, the same sum `reserve_refund_balance` caps a
 * staff refund against, so a refund still settling at PayPal is not sent a second time.
 * `completedGbp` is money that has actually been returned.
 */
async function readDepositRefundsSoFar(
  tableBookingId: string,
): Promise<{ reservedGbp: number; completedGbp: number } | null> {
  try {
    // payment_refunds is service-role only under RLS.
    const { data, error } = await createAdminClient()
      .from('payment_refunds')
      .select('amount, status')
      .eq('source_type', 'table_booking')
      .eq('source_id', tableBookingId)
      .in('status', ['completed', 'pending'])

    if (error) throw new Error(error.message)

    let reservedGbp = 0
    let completedGbp = 0
    for (const row of data ?? []) {
      const amount = Number(row.amount) || 0
      reservedGbp += amount
      if (row.status === 'completed') completedGbp += amount
    }
    return {
      reservedGbp: Math.round(reservedGbp * 100) / 100,
      completedGbp: Math.round(completedGbp * 100) / 100,
    }
  } catch (error) {
    logger.error('Could not read the refunds already made on this deposit, so no automatic refund was issued', {
      metadata: { tableBookingId, error: error instanceof Error ? error.message : String(error) },
    })
    return null
  }
}

/** What the Refund History shows as the reason. Internal only, never sent to the guest. */
const CANCELLATION_REFUND_REASON: Record<Exclude<RefundTier, 'none'>, string> = {
  full: 'Booking cancelled: deposit refunded in full',
  half: 'Booking cancelled: half the deposit refunded',
  chosen: 'Booking cancelled: a manager chose the refund',
}

const PAYPAL_REFUND_STATUSES = ['PENDING', 'COMPLETED', 'FAILED', 'CANCELLED'] as const

/**
 * Writes the refund to `payment_refunds`, the ledger the booking page and the staff refund dialog
 * read, at the moment it is made.
 *
 * Without this the ledger only learned of a cancellation refund if the PayPal webhook was
 * delivered, and then recorded it as a refund made in the PayPal dashboard. Until that arrived the
 * ledger said the whole deposit was still held, which is the figure a staff refund is checked
 * against. The webhook finds this row by its PayPal refund id and settles it, so there is still
 * one row per refund.
 *
 * Never throws. The money has already gone back, so a failure here must not turn into "the refund
 * failed" for the caller: it is logged and audited for a person to look at.
 */
async function recordPayPalDepositRefund(args: {
  tableBookingId: string
  captureId: string
  refund: Awaited<ReturnType<typeof refundPayPalPayment>>
  refundGbp: number
  depositGbp: number
  tier: RefundTier
  /** Overrides the reason the tier gives, for a refund the tier does not describe. */
  reason?: string
}): Promise<void> {
  const { tableBookingId, captureId, refund, refundGbp, depositGbp, tier } = args
  const reason = args.reason ?? CANCELLATION_REFUND_REASON[tier === 'none' ? 'full' : tier]

  const paypalStatus = PAYPAL_REFUND_STATUSES.find((status) => status === String(refund.status ?? '').toUpperCase()) ?? null
  // The same reading of PayPal's status as the refund webhook: only COMPLETED is money returned.
  const status = paypalStatus === 'COMPLETED'
    ? 'completed'
    : paypalStatus === 'FAILED' || paypalStatus === 'CANCELLED' ? 'failed' : 'pending'
  const now = new Date().toISOString()

  try {
    // payment_refunds is service-role only under RLS.
    const admin = createAdminClient()
    const { error } = await admin.from('payment_refunds').insert({
      source_type: 'table_booking',
      source_id: tableBookingId,
      paypal_capture_id: captureId,
      paypal_refund_id: refund.refundId,
      paypal_status: paypalStatus,
      paypal_status_details: refund.statusDetails ?? null,
      refund_method: 'paypal',
      amount: refundGbp,
      original_amount: depositGbp,
      reason,
      status,
      // Nobody chose this refund: the cancellation terms did. initiated_by references auth.users,
      // so there is nothing to put there.
      initiated_by: null,
      initiated_by_type: 'system',
      completed_at: status === 'completed' ? now : null,
      failed_at: status === 'failed' ? now : null,
      failure_message: status === 'failed' ? (refund.statusDetails ?? `PayPal status: ${paypalStatus}`) : null,
    })

    if (!error) return

    if (error.code === '23505') {
      // One PayPal refund id is one row (unique index): the webhook recorded this refund first, as
      // a dashboard refund. Keep its row and say what the refund really was.
      const { error: reasonError } = await admin
        .from('payment_refunds')
        .update({ reason })
        .eq('paypal_refund_id', refund.refundId)
      if (reasonError) {
        logger.error('Could not relabel the refund row the PayPal webhook recorded for a cancellation', {
          metadata: { tableBookingId, refundId: refund.refundId, dbError: reasonError.message },
        })
      }
      return
    }

    throw new Error(error.message)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error('PayPal refund succeeded but was not written to the refund ledger', {
      metadata: { tableBookingId, captureId, refundId: refund.refundId, refundGbp, dbError: message },
    })
    await AuditService.logAuditEvent({
      operation_type: 'table_booking.refund_paypal_success_ledger_failed',
      resource_type: 'table_booking',
      resource_id: tableBookingId,
      operation_status: 'failure',
      error_message: message,
      additional_info: {
        paypal_refund_id: refund.refundId,
        paypal_capture_id: captureId,
        amount_gbp: refundGbp,
        tier,
        action_needed:
          'PayPal refund succeeded but is missing from the Refund History. The PayPal webhook normally records it; check before refunding this booking again',
      },
    }).catch(() => undefined)
    await alertTableDepositNeedsAPerson(createAdminClient(), {
      bookingId: tableBookingId,
      kind: 'refund_not_recorded',
      amountGbp: refundGbp,
      captureId,
      refundId: refund.refundId,
      detail: 'missing from the Refund History',
      source: 'table booking cancellation',
    })
  }
}
