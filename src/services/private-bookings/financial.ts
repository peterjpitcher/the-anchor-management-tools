import { readBookingPaymentLedger } from '@/lib/private-bookings/payment-ledger'
import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'

/**
 * Possible financial outcomes when cancelling a private booking.
 *
 * - `no_money` — nothing has been paid yet (no deposit, no balance). Customer
 *   loses nothing and is simply told the hold is gone.
 * - `refundable` — balance payment(s) exist and can be refunded; no deposit
 *   retention decision is needed (no deposit was paid).
 * - `deposit_partial_refund` — cancelled 30+ days before event. Deposit
 *   refunded less 5% cancellation administration deduction and any direct
 *   costs already incurred.
 * - `gm_review_required` — cancelled less than 30 days before event with a
 *   deposit paid. The Anchor MAY retain up to the full deposit where
 *   reasonable and evidenced, but retention is a General Manager decision,
 *   never automatic (SOP §14). The caller must supply the decided retained
 *   amount (0..max_retainable) and a reason before the customer is told.
 * - `manual_review` — there is something unusual (an open dispute/chargeback
 *   noted on a payment) and a human must decide. Customer is told a team
 *   member will be in touch.
 */
export type CancellationFinancialOutcome =
  | 'no_money'
  | 'refundable'
  | 'deposit_partial_refund'
  | 'gm_review_required'
  | 'manual_review'

export type PrivateBookingPaidTotals = {
  deposit_paid: number
  balance_payments_total: number
  /**
   * Completed refunds already sent back for this booking (payment_refunds). deposit_paid,
   * balance_payments_total and total_paid are all net of these: before 19 December 2026 they
   * were not, so cancelling after a refund told the guest they would get money back twice.
   */
  refunds_total: number
  total_paid: number
  has_open_dispute: boolean
  event_date: string | null
  /**
   * True while the date is still to be confirmed. event_date then holds a placeholder (the day
   * the enquiry came in), not the event, so it must not decide how much notice was given (BK-157).
   */
  date_tbd: boolean
}

export type PrivateBookingCancellationOutcome = {
  outcome: CancellationFinancialOutcome
  refund_amount: number
  retained_amount: number
  deposit_deduction: number
  /** Deposit amount a manager may retain (only set for gm_review_required). */
  max_retainable: number
  /**
   * Completed refunds already sent back before this cancellation. refund_amount is net of them,
   * but refund_due_amount is measured against every completed refund on the booking, so
   * cancelBooking stores refund_amount plus this as the total the refunds must reach.
   */
  refunds_already_made?: number
}

/**
 * Compute the paid totals for a private booking.
 *
 * `deposit_paid` is sourced from `private_bookings.deposit_amount` and is only
 * counted when `deposit_paid_date` is set (i.e. the deposit has actually
 * landed). `balance_payments_total` includes original booking payments and
 * money received directly against the linked invoice. Invoice copies and the
 * applied deposit credit are excluded here so actual receipts count once.
 *
 * Dispute detection is sourced from `private_bookings.has_open_dispute`; staff
 * and future webhook handlers should set that structured flag rather than
 * relying on free-text payment notes.
 */
export async function getPrivateBookingPaidTotals(
  bookingId: string,
): Promise<PrivateBookingPaidTotals> {
  const db = createAdminClient()

  const { data: booking, error: bookingError } = await db
    .from('private_bookings')
    .select('deposit_amount, deposit_paid_date, event_date, date_tbd, has_open_dispute')
    .eq('id', bookingId)
    .single()

  if (bookingError || !booking) {
    logger.error('getPrivateBookingPaidTotals: booking not found', {
      metadata: { bookingId, error: bookingError?.message ?? null },
    })
    throw new Error('Could not load booking payment totals')
  }

  const grossDeposit = booking.deposit_paid_date
    ? Number(booking.deposit_amount ?? 0)
    : 0

  const ledger = await readBookingPaymentLedger(bookingId)
  const grossBalance = ledger.balancePaymentsTotal

  // Money already sent back is not money held. A private booking refund is recorded against the
  // deposit first (it sets deposit_refund_status), so it comes off the deposit and only what is
  // left over comes off the balance payments.
  const { data: refunds, error: refundsError } = await db
    .from('payment_refunds')
    .select('amount')
    .eq('source_type', 'private_booking')
    .eq('source_id', bookingId)
    .eq('status', 'completed')
  if (refundsError) {
    // Without the refunds the outcome could promise money already returned. Fail closed.
    logger.error('getPrivateBookingPaidTotals: could not read refunds', {
      metadata: { bookingId, error: refundsError.message },
    })
    throw new Error('Could not load booking payment totals')
  }
  const refundsTotal = roundMoney(
    ((refunds ?? []) as Array<{ amount: number | string | null }>).reduce(
      (sum, row) => sum + (Number(row.amount) || 0),
      0,
    ),
  )
  const refundFromDeposit = Math.min(grossDeposit, refundsTotal)
  const depositPaid = roundMoney(grossDeposit - refundFromDeposit)
  const balancePaymentsTotal = roundMoney(Math.max(0, grossBalance - (refundsTotal - refundFromDeposit)))

  return {
    deposit_paid: depositPaid,
    balance_payments_total: balancePaymentsTotal,
    refunds_total: refundsTotal,
    total_paid: roundMoney(depositPaid + balancePaymentsTotal),
    has_open_dispute: booking.has_open_dispute === true,
    event_date: booking.event_date ?? null,
    date_tbd: booking.date_tbd === true,
  }
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100
}

const CANCELLATION_ADMIN_DEDUCTION_RATE = 0.05
const CANCELLATION_THRESHOLD_DAYS = 30
const LONDON_TIMEZONE = 'Europe/London'
const MS_PER_DAY = 24 * 60 * 60 * 1000

function londonDateString(value: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: LONDON_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value)

  const lookup = new Map(parts.map(part => [part.type, part.value]))
  return `${lookup.get('year')}-${lookup.get('month')}-${lookup.get('day')}`
}

function dateStringToDayNumber(value: string): number {
  const [year, month, day] = value.split('-').map(Number)
  if (!year || !month || !day) return Number.NaN
  return Math.floor(Date.UTC(year, month - 1, day) / MS_PER_DAY)
}

function eventDateString(eventDate: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) return eventDate
  const parsed = new Date(eventDate)
  if (Number.isNaN(parsed.getTime())) return null
  return londonDateString(parsed)
}

function daysUntilEvent(eventDate: string): number {
  const today = londonDateString(new Date())
  const event = eventDateString(eventDate)
  if (!event) return 0
  return dateStringToDayNumber(event) - dateStringToDayNumber(today)
}

/**
 * Derive the cancellation financial outcome for a private booking.
 *
 * Deposit refund policy (tiered by cancellation timing, SOP §14):
 *   - 30+ calendar days before event → deposit refunded less 5%
 *     cancellation administration deduction (+ any direct costs incurred)
 *   - Less than 30 calendar days → The Anchor MAY retain up to the full
 *     deposit where reasonable and evidenced. The retained amount is a
 *     General Manager decision recorded at cancellation time — never an
 *     automatic full retention.
 *
 * Balance payments are always refundable (unless dispute exists).
 *
 * Precedence:
 *   1. `has_open_dispute` → `manual_review`
 *   2. nothing paid → `no_money`
 *   3. 30+ days before event → `deposit_partial_refund` (balance also refunded)
 *   4. <30 days before event with deposit paid → `gm_review_required`
 *      (balance refundable; deposit retention 0..deposit decided by manager)
 *   5. <30 days, balance payments only → `refundable`
 */
export async function getPrivateBookingCancellationOutcome(
  bookingId: string,
): Promise<PrivateBookingCancellationOutcome> {
  const totals = await getPrivateBookingPaidTotals(bookingId)
  const outcome = cancellationOutcomeFromTotals(totals)
  return { ...outcome, refunds_already_made: totals.refunds_total }
}

function cancellationOutcomeFromTotals(
  totals: PrivateBookingPaidTotals,
): PrivateBookingCancellationOutcome {

  if (totals.has_open_dispute) {
    return {
      outcome: 'manual_review',
      refund_amount: 0,
      retained_amount: totals.total_paid,
      deposit_deduction: 0,
      max_retainable: 0,
    }
  }

  if (totals.total_paid === 0) {
    return { outcome: 'no_money', refund_amount: 0, retained_amount: 0, deposit_deduction: 0, max_retainable: 0 }
  }

  // A booking whose date is still to be confirmed has no event date yet, only a placeholder, so
  // the guest is cancelling well ahead of any event: the 30-days-or-more rule applies (BK-157).
  const days = totals.date_tbd
    ? CANCELLATION_THRESHOLD_DAYS
    : totals.event_date ? daysUntilEvent(totals.event_date) : 0

  if (days >= CANCELLATION_THRESHOLD_DAYS && totals.deposit_paid > 0) {
    // 30+ days: deposit refunded less 5% admin deduction
    const deduction = Math.round(totals.deposit_paid * CANCELLATION_ADMIN_DEDUCTION_RATE * 100) / 100
    const depositRefund = totals.deposit_paid - deduction
    return {
      outcome: 'deposit_partial_refund',
      refund_amount: depositRefund + totals.balance_payments_total,
      retained_amount: deduction,
      deposit_deduction: deduction,
      max_retainable: 0,
    }
  }

  if (totals.deposit_paid > 0) {
    // <30 days with a deposit: retention is a manager decision, up to the
    // full deposit. Balance payments remain refundable.
    return {
      outcome: 'gm_review_required',
      refund_amount: totals.balance_payments_total,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: totals.deposit_paid,
    }
  }

  // <30 days, balance payments only: refund the balance
  return {
    outcome: 'refundable',
    refund_amount: totals.balance_payments_total,
    retained_amount: 0,
    deposit_deduction: 0,
    max_retainable: 0,
  }
}
