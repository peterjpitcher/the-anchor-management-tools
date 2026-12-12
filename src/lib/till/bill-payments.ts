import { z } from 'zod'

/**
 * The till's phone payments of part of a bill (OJ-EPOS slices L24 and A18): the request bodies,
 * the custom_id, the pence and pounds conversions and the answers. No I/O: the service passes in
 * what it has read.
 *
 * Money is whole pence in and out of every route. PayPal speaks pounds as text ("12.50"), so the
 * conversions here are integer maths, never a float divided and rounded.
 */

export const TILL_BILL_CUSTOM_ID_PREFIX = 'till_bill:'

/** Largest single phone payment, in pence (10,000 pounds). A guard against a typo, not a limit on a bill. */
const MAX_BILL_PAYMENT_PENCE = 1_000_000

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

export const createBillPaymentBodySchema = z.object({
  onlinePaymentId: z.string().regex(UUID_PATTERN, 'not a valid id'),
  amountPence: z.number().int().min(1).max(MAX_BILL_PAYMENT_PENCE),
  // "Order 123": never a name. Shown to PayPal as the order's description.
  label: z.string().trim().min(1).max(127),
})
export type CreateBillPaymentBody = z.infer<typeof createBillPaymentBodySchema>

export const refundBillPaymentBodySchema = z.object({
  amountPence: z.number().int().min(1).max(MAX_BILL_PAYMENT_PENCE),
  // The till's own id for this refund: a retry with the same id never refunds twice.
  requestId: z.string().trim().min(1).max(100),
})
export type RefundBillPaymentBody = z.infer<typeof refundBillPaymentBodySchema>

/** The `custom_id` (and `reference_id`) on the PayPal order: `till_bill:{onlinePaymentId}`. */
export function customIdFor(onlinePaymentId: string): string {
  return `${TILL_BILL_CUSTOM_ID_PREFIX}${onlinePaymentId}`
}

/** The hold id in a `till_bill:` custom_id, or null when it is not one. */
export function onlinePaymentIdFromCustomId(customId: string | null | undefined): string | null {
  if (typeof customId !== 'string') return null
  const trimmed = customId.trim()
  if (!trimmed.startsWith(TILL_BILL_CUSTOM_ID_PREFIX)) return null
  const id = trimmed.slice(TILL_BILL_CUSTOM_ID_PREFIX.length)
  return id.length > 0 ? id : null
}

/** PayPal's amount text ("12.5", "12.50", "12") as whole pence, or null when it is not an exact amount. */
export function poundsTextToPence(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const raw = String(value).trim()
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(raw)
  if (!match) return null
  const pence = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0') || '0')
  return Number.isSafeInteger(pence) ? pence : null
}

/** Whole pence as PayPal's amount text with two decimals, by integer maths. */
export function penceToPayPalValue(pence: number): string {
  return `${Math.trunc(pence / 100)}.${String(pence % 100).padStart(2, '0')}`
}

type BillPaymentState = 'created' | 'completed' | 'declined' | 'refunded'

/** What this app holds about one till bill payment (the columns the routes read). */
export interface BillPaymentRow {
  id: string
  till_online_payment_id: string
  paypal_order_id: string | null
  capture_id: string | null
  amount_pence: number
  currency: string
  state: BillPaymentState
  refunded_pence: number
  fee_pence: number | null
  problem: string | null
}

export const BILL_PAYMENT_COLUMNS =
  'id, till_online_payment_id, paypal_order_id, capture_id, amount_pence, currency, state, refunded_pence, fee_pence, problem'

/** The facts about a PayPal order the routes check, read from the order PayPal sends back. */
export interface OrderFacts {
  status: string | null
  customId: string | null
  currency: string | null
  amountPence: number | null
  captureId: string | null
  captureStatus: string | null
  captureAmountPence: number | null
  captureCurrency: string | null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** The order's facts from `GET /v2/checkout/orders/{id}`. Never throws on a shape it does not know. */
export function readOrderFacts(order: unknown): OrderFacts {
  // PayPal's order body is untyped here, as it is everywhere else in this app.
  const body = (order ?? {}) as Record<string, any> // any: PayPal's order body is untyped
  const unit = Array.isArray(body.purchase_units) ? body.purchase_units[0] : undefined
  const capture = Array.isArray(unit?.payments?.captures) ? unit.payments.captures[0] : undefined
  const upper = (value: unknown): string | null => {
    const found = text(value)
    return found ? found.toUpperCase() : null
  }
  return {
    status: upper(body.status),
    customId: text(unit?.custom_id),
    currency: upper(unit?.amount?.currency_code),
    amountPence: poundsTextToPence(unit?.amount?.value),
    captureId: text(capture?.id),
    captureStatus: upper(capture?.status),
    captureAmountPence: poundsTextToPence(capture?.amount?.value),
    captureCurrency: upper(capture?.amount?.currency_code),
  }
}

/** True when a PayPal order is the one this hold made: same custom_id, pounds, and amount. */
export function orderMatchesHold(facts: OrderFacts, row: Pick<BillPaymentRow, 'till_online_payment_id' | 'amount_pence' | 'currency'>): boolean {
  return (
    facts.customId === customIdFor(row.till_online_payment_id) &&
    facts.currency === row.currency &&
    facts.amountPence === row.amount_pence
  )
}

/** True when the capture on the order is for exactly this hold's amount and currency. */
export function captureMatchesHold(facts: OrderFacts, row: Pick<BillPaymentRow, 'amount_pence' | 'currency'>): boolean {
  return facts.captureAmountPence === row.amount_pence && facts.captureCurrency === row.currency
}

/** The answer of the capture and status routes for one row. */
export function paymentAnswer(row: BillPaymentRow, extra: Record<string, unknown> = {}) {
  return {
    state: row.state,
    captureId: row.capture_id,
    amountPence: row.amount_pence,
    refundedPence: row.refunded_pence,
    ...extra,
  }
}

export type RefundStatus = 'pending' | 'completed' | 'failed' | 'cancelled'

/** A PayPal refund status as one this app stores, or null when PayPal sent one we do not know. */
export function refundStatusOf(value: unknown): RefundStatus | null {
  const upper = text(value)?.toUpperCase()
  switch (upper) {
    case 'COMPLETED':
      return 'completed'
    case 'PENDING':
      return 'pending'
    case 'FAILED':
      return 'failed'
    case 'CANCELLED':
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
