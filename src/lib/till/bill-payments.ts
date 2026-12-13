import { z } from 'zod'

/**
 * The till's phone payments of part of a bill (OJ-EPOS slices L24 and A18): the request bodies,
 * what is read from a Stripe PaymentIntent, the checks against the hold and the answers. No I/O: the
 * service passes in what it has read.
 *
 * Money is whole pence in and out of every route, and Stripe also speaks whole pence, so no
 * conversion is ever needed.
 */

/** Largest single phone payment, in pence (10,000 pounds). A guard against a typo, not a limit on a bill. */
const MAX_BILL_PAYMENT_PENCE = 1_000_000

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

export const createBillPaymentBodySchema = z.object({
  onlinePaymentId: z.string().regex(UUID_PATTERN, 'not a valid id'),
  amountPence: z.number().int().min(1).max(MAX_BILL_PAYMENT_PENCE),
  // "Order 123": never a name. Sent to Stripe as the intent's description.
  label: z.string().trim().min(1).max(127),
})
export type CreateBillPaymentBody = z.infer<typeof createBillPaymentBodySchema>

export const refundBillPaymentBodySchema = z.object({
  amountPence: z.number().int().min(1).max(MAX_BILL_PAYMENT_PENCE),
  // The till's own id for this refund: a retry with the same id never refunds twice.
  requestId: z.string().trim().min(1).max(100),
})
export type RefundBillPaymentBody = z.infer<typeof refundBillPaymentBodySchema>

type BillPaymentState = 'created' | 'completed' | 'declined' | 'cancelled' | 'refunded'

/** What this app holds about one till bill payment (the columns the routes read). */
export interface BillPaymentRow {
  id: string
  till_online_payment_id: string
  label: string
  stripe_payment_intent_id: string | null
  stripe_charge_id: string | null
  amount_pence: number
  currency: string
  state: BillPaymentState
  refunded_pence: number
  fee_pence: number | null
  problem: string | null
}

export const BILL_PAYMENT_COLUMNS =
  'id, till_online_payment_id, label, stripe_payment_intent_id, stripe_charge_id, amount_pence, currency, state, refunded_pence, fee_pence, problem'

/** The facts about a Stripe PaymentIntent the routes check, read from what Stripe sent back. */
export interface IntentFacts {
  status: string | null
  /** metadata.till_online_payment_id: which hold this intent belongs to. */
  onlinePaymentId: string | null
  currency: string | null
  amountPence: number | null
  amountCapturablePence: number | null
  amountReceivedPence: number | null
  chargeId: string | null
  chargeAmountPence: number | null
  chargeCurrency: string | null
  /** Stripe's fee in pence, only when it is in pounds (GBP) and Stripe has made the balance transaction. */
  feePence: number | null
}

/** The shape of a PaymentIntent that `readIntentFacts` needs (the Stripe helper's own type fits it). */
interface IntentLike {
  status: string | null
  amount: number | null
  amount_received: number | null
  amount_capturable: number | null
  currency: string | null
  metadata: Record<string, string>
  latest_charge: { id: string; amount: number | null; currency: string | null; fee: number | null; feeCurrency: string | null } | null
}

function lower(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null
}

function pence(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

/** The intent's facts. Stripe answers currency in lower case ("gbp"); they are upper-cased here to match the row. */
export function readIntentFacts(intent: IntentLike): IntentFacts {
  const charge = intent.latest_charge
  const currency = lower(intent.currency)
  const chargeCurrency = lower(charge?.currency)
  // A fee in any other currency is not pence of ours; leave it empty rather than record a wrong number.
  const feePence = charge && lower(charge.feeCurrency) === 'gbp' && pence(charge.fee) !== null && (charge.fee as number) >= 0 ? (charge.fee as number) : null
  return {
    status: lower(intent.status),
    onlinePaymentId: intent.metadata?.till_online_payment_id?.trim() || null,
    currency: currency ? currency.toUpperCase() : null,
    amountPence: pence(intent.amount),
    amountCapturablePence: pence(intent.amount_capturable),
    amountReceivedPence: pence(intent.amount_received),
    chargeId: charge?.id ?? null,
    chargeAmountPence: pence(charge?.amount),
    chargeCurrency: chargeCurrency ? chargeCurrency.toUpperCase() : null,
    feePence,
  }
}

/** True when a PaymentIntent is the one this hold made: same metadata hold id, currency and amount. */
export function intentMatchesHold(facts: IntentFacts, row: Pick<BillPaymentRow, 'till_online_payment_id' | 'amount_pence' | 'currency'>): boolean {
  return (
    facts.onlinePaymentId === row.till_online_payment_id &&
    facts.currency === row.currency.toUpperCase() &&
    facts.amountPence === row.amount_pence
  )
}

/** True when the money actually taken is exactly this hold's amount and currency. */
export function captureMatchesHold(facts: IntentFacts, row: Pick<BillPaymentRow, 'amount_pence' | 'currency'>): boolean {
  return (
    facts.amountReceivedPence === row.amount_pence &&
    facts.chargeAmountPence === row.amount_pence &&
    facts.chargeCurrency === row.currency.toUpperCase()
  )
}

/** The answer of the capture, cancel and status routes for one row. */
export function paymentAnswer(row: BillPaymentRow, extra: Record<string, unknown> = {}) {
  return {
    state: row.state,
    captureId: row.stripe_charge_id,
    amountPence: row.amount_pence,
    refundedPence: row.refunded_pence,
    ...extra,
  }
}

export type RefundStatus = 'pending' | 'completed' | 'failed' | 'cancelled'

/** A Stripe refund status as one this app stores, or null when Stripe sent one we do not know. */
export function refundStatusOf(value: unknown): RefundStatus | null {
  const lowered = typeof value === 'string' ? value.trim().toLowerCase() : null
  switch (lowered) {
    case 'succeeded':
      return 'completed'
    // requires_action is a refund waiting on the customer's bank: still on its way, so it counts as pending.
    case 'pending':
    case 'requires_action':
      return 'pending'
    case 'failed':
      return 'failed'
    case 'canceled':
      return 'cancelled'
    default:
      return null
  }
}

/** Pence in refunds that count against the payment: pending and completed, never failed or cancelled. */
export function refundedPenceOf(refunds: ReadonlyArray<{ amount_pence: number; status: string }>): number {
  return refunds.reduce(
    (sum, refund) => (refund.status === 'pending' || refund.status === 'completed' ? sum + refund.amount_pence : sum),
    0,
  )
}
