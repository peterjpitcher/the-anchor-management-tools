import type { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import {
  PayPalApiError,
  capturePayPalPayment,
  createTillBillCardOrder,
  getPayPalOrder,
  getPayPalPublicClientId,
  isPayPalCardDeclinedError,
  isPayPalOrderAlreadyCapturedError,
  refundPayPalPayment,
} from '@/lib/paypal'
import { errorFields } from '@/lib/till/staff'
import {
  BILL_PAYMENT_COLUMNS,
  captureMatchesHold,
  customIdFor,
  orderMatchesHold,
  paymentAnswer,
  poundsTextToPence,
  readOrderFacts,
  refundStatusOf,
  refundedPenceOf,
  type BillPaymentRow,
  type CreateBillPaymentBody,
  type OrderFacts,
  type RefundBillPaymentBody,
} from '@/lib/till/bill-payments'

/**
 * What the four /api/till/bill-payments routes do (OJ-EPOS slice L24, A18). The routes only check
 * the key and the body; everything else is here so it can be tested with a fake database and a
 * mocked PayPal.
 *
 * The rules, in the order that matters for the customer's money:
 *  - A capture is attempted only after the PayPal order has been read and matches the hold (custom_id,
 *    amount, pounds) and the customer's card has confirmed it, so a mismatch never takes money.
 *  - "declined" is answered only when PayPal positively refuses the card, or reports the capture itself
 *    as declined. A timeout, a 5xx, a pending capture or an order not yet confirmed is an error or a
 *    `pending` answer, never `declined`: the till frees the customer's hold on `declined`.
 *  - Every write that moves a state is conditional on the state it read, so the webhook and the capture
 *    route cannot undo each other, and a state never moves backwards.
 *  - Nothing the customer typed reaches this app: card details go from PayPal's own fields to PayPal.
 */

type Db = ReturnType<typeof createAdminClient>

export type Outcome =
  | { ok: true; status: number; data: Record<string, unknown> }
  | { ok: false; status: number; code: string; message: string; details?: Record<string, unknown> }

const ok = (data: Record<string, unknown>, status = 200): Outcome => ({ ok: true, status, data })
const refuse = (status: number, code: string, message: string, details?: Record<string, unknown>): Outcome => ({
  ok: false,
  status,
  code,
  message,
  ...(details ? { details } : {}),
})

const PAYPAL_UNAVAILABLE = (): Outcome =>
  refuse(502, 'PAYPAL_UNAVAILABLE', 'PayPal could not be reached or did not answer. Nothing has been changed; try again.')
const INTERNAL = (): Outcome => refuse(500, 'INTERNAL_ERROR', 'Could not process the bill payment')

class DbFailure extends Error {
  constructor(readonly what: string, readonly cause: unknown) {
    super(`Could not ${what}`)
    this.name = 'BillPaymentDbFailure'
  }
}

function logFailure(message: string, error: unknown, metadata: Record<string, unknown> = {}): void {
  const cause = error instanceof DbFailure ? error.cause : error
  logger.error(message, {
    error: error instanceof Error ? error : new Error(String(error)),
    metadata: { ...errorFields(cause), ...metadata },
  })
}

async function readByHold(db: Db, onlinePaymentId: string): Promise<BillPaymentRow | null> {
  const { data, error } = await db
    .from('till_bill_payments')
    .select(BILL_PAYMENT_COLUMNS)
    .eq('till_online_payment_id', onlinePaymentId)
    .maybeSingle()
  if (error) throw new DbFailure('read the bill payment', error)
  return (data as BillPaymentRow | null) ?? null
}

/** Moves the row on, only from the state read. Answers the row as it is afterwards. */
async function updateFrom(
  db: Db,
  row: BillPaymentRow,
  fromState: BillPaymentRow['state'],
  changes: Record<string, unknown>,
): Promise<{ row: BillPaymentRow; changed: boolean }> {
  const { data, error } = await db
    .from('till_bill_payments')
    .update({ ...changes, updated_at: new Date().toISOString() })
    .eq('id', row.id)
    .eq('state', fromState)
    .select(BILL_PAYMENT_COLUMNS)
  if (error) throw new DbFailure('update the bill payment', error)
  const updated = (data as BillPaymentRow[] | null)?.[0]
  if (updated) return { row: updated, changed: true }
  // Another request (the webhook, or the same call twice) moved it first: answer from what is there now.
  const current = await readByHold(db, row.till_online_payment_id)
  return { row: current ?? row, changed: false }
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505'
}

// ---------------------------------------------------------------------------------------------
// POST /api/till/bill-payments
// ---------------------------------------------------------------------------------------------

/**
 * Creates (or finds again) the PayPal order for a hold. Idempotent on `onlinePaymentId`: the same
 * hold gives back the same order, and the same hold with a different amount is refused.
 */
export async function createBillPayment(db: Db, body: CreateBillPaymentBody): Promise<Outcome> {
  let clientId: string
  try {
    clientId = getPayPalPublicClientId()
  } catch (error) {
    logFailure('PayPal is not configured for till bill payments', error)
    return refuse(503, 'PAYPAL_NOT_CONFIGURED', 'Card payments are not set up on the management app.')
  }

  try {
    let row = await readByHold(db, body.onlinePaymentId)

    if (!row) {
      const { error } = await db.from('till_bill_payments').insert({
        till_online_payment_id: body.onlinePaymentId,
        amount_pence: body.amountPence,
        currency: 'GBP',
        label: body.label,
        state: 'created',
      })
      // A second request for the same hold made the row between the read and the insert.
      if (error && !isUniqueViolation(error)) throw new DbFailure('record the bill payment', error)
      row = await readByHold(db, body.onlinePaymentId)
    }
    if (!row) throw new DbFailure('read the bill payment just recorded', { message: 'row missing after insert' })

    if (row.amount_pence !== body.amountPence) {
      return refuse(409, 'AMOUNT_MISMATCH', 'This payment was started for a different amount.', {
        state: row.state,
        amountPence: row.amount_pence,
      })
    }
    if (row.state !== 'created') {
      return refuse(409, 'PAYMENT_NOT_OPEN', 'This payment has already finished.', { state: row.state })
    }
    if (row.paypal_order_id) {
      return ok({ paypalOrderId: row.paypal_order_id, clientId })
    }

    let orderId: string
    try {
      // The request id is fixed per hold, so PayPal gives back the same order if this is a retry.
      const created = await createTillBillCardOrder({
        customId: customIdFor(row.till_online_payment_id),
        description: body.label,
        amountPence: row.amount_pence,
        requestId: `till-bill-${row.till_online_payment_id}`,
      })
      orderId = created.orderId
    } catch (error) {
      logFailure('PayPal order creation failed for a till bill payment', error, {
        status: error instanceof PayPalApiError ? error.status : undefined,
      })
      return PAYPAL_UNAVAILABLE()
    }
    if (!orderId) return PAYPAL_UNAVAILABLE()

    const { error: saveError } = await db
      .from('till_bill_payments')
      .update({ paypal_order_id: orderId, updated_at: new Date().toISOString() })
      .eq('id', row.id)
      .is('paypal_order_id', null)
    if (saveError) throw new DbFailure('save the PayPal order id', saveError)

    // If a parallel request saved first it got the same order id (same PayPal-Request-Id).
    const saved = await readByHold(db, body.onlinePaymentId)
    return ok({ paypalOrderId: saved?.paypal_order_id ?? orderId, clientId })
  } catch (error) {
    logFailure('Failed to create a till bill payment', error)
    return INTERNAL()
  }
}

// ---------------------------------------------------------------------------------------------
// Settling a row from what PayPal says
// ---------------------------------------------------------------------------------------------

/**
 * A capture PayPal reports for this order, checked against the hold and recorded. A clean one
 * completes the row; one that does not match the hold keeps its capture id and a `problem`, so the
 * till can refund it, and the row is never completed.
 */
async function settleCompletedCapture(
  db: Db,
  row: BillPaymentRow,
  facts: OrderFacts,
): Promise<{ row: BillPaymentRow; mismatch: boolean }> {
  if (!facts.captureId || !captureMatchesHold(facts, row)) {
    const { row: updated } = await updateFrom(db, row, 'created', {
      capture_id: row.capture_id ?? facts.captureId,
      problem: 'capture_mismatch',
    })
    return { row: updated, mismatch: true }
  }
  const { row: updated, changed } = await updateFrom(db, row, 'created', {
    state: 'completed',
    capture_id: facts.captureId,
    completed_at: new Date().toISOString(),
    problem: null,
  })
  // Ids and pence only, never a card or a name.
  if (changed) {
    logger.info('A till bill payment was captured', {
      metadata: { onlinePaymentId: updated.till_online_payment_id, captureId: facts.captureId, amountPence: updated.amount_pence },
    })
  }
  return { row: updated, mismatch: false }
}

function mismatchOutcome(row: BillPaymentRow, facts: OrderFacts): Outcome {
  logger.error('PayPal took a till bill payment that does not match the hold', {
    metadata: {
      onlinePaymentId: row.till_online_payment_id,
      captureId: row.capture_id ?? facts.captureId,
      heldPence: row.amount_pence,
      capturedPence: facts.captureAmountPence,
    },
  })
  return refuse(409, 'CAPTURE_MISMATCH', 'PayPal took a payment that does not match this bill payment. Refund it.', {
    captureId: row.capture_id ?? facts.captureId,
    amountPence: row.amount_pence,
    capturedPence: facts.captureAmountPence,
  })
}

/** What a settled row answers. A row still `created` after a clean read is a pending capture. */
function settledOutcome(row: BillPaymentRow, orderStatus: string | null, captureStatus: string | null): Outcome {
  if (row.state === 'created') {
    return ok(paymentAnswer(row, { state: 'pending', paypalOrderStatus: orderStatus, paypalCaptureStatus: captureStatus }))
  }
  return ok(paymentAnswer(row))
}

// ---------------------------------------------------------------------------------------------
// POST /api/till/bill-payments/{onlinePaymentId}/capture
// ---------------------------------------------------------------------------------------------

export async function captureBillPayment(db: Db, onlinePaymentId: string): Promise<Outcome> {
  try {
    const row = await readByHold(db, onlinePaymentId)
    if (!row) return refuse(404, 'PAYMENT_NOT_FOUND', 'No bill payment was started with this id.')

    // A second call answers what the first did.
    if (row.state !== 'created') return ok(paymentAnswer(row))
    if (row.problem === 'capture_mismatch') return mismatchOutcome(row, readOrderFacts(null))
    if (!row.paypal_order_id) {
      return refuse(409, 'ORDER_NOT_CREATED', 'No PayPal order has been made for this payment yet.')
    }

    // Read the order first: nothing is captured unless it is this hold's order and the card has confirmed it.
    let facts: OrderFacts
    try {
      facts = readOrderFacts(await getPayPalOrder(row.paypal_order_id))
    } catch (error) {
      logFailure('Could not read the PayPal order before a till bill capture', error)
      return PAYPAL_UNAVAILABLE()
    }

    if (!orderMatchesHold(facts, row)) {
      logger.error('A PayPal order does not match its till bill hold; nothing was captured', {
        metadata: { onlinePaymentId, orderStatus: facts.status },
      })
      return refuse(409, 'ORDER_MISMATCH', 'The PayPal order does not match this bill payment. Nothing was taken.')
    }

    if (facts.status === 'COMPLETED') {
      // Captured already (this route twice, or the webhook): settle from the order.
      return (await settle(db, row, facts)).outcome
    }
    if (facts.status !== 'APPROVED') {
      return refuse(409, 'ORDER_NOT_APPROVED', 'The card has not been confirmed on this payment yet.', {
        paypalOrderStatus: facts.status,
      })
    }

    let captured: Awaited<ReturnType<typeof capturePayPalPayment>>
    try {
      captured = await capturePayPalPayment(row.paypal_order_id)
    } catch (error) {
      if (isPayPalOrderAlreadyCapturedError(error)) {
        try {
          return (await settle(db, row, readOrderFacts(await getPayPalOrder(row.paypal_order_id)))).outcome
        } catch (readError) {
          logFailure('Could not read the PayPal order after an already captured answer', readError)
          return PAYPAL_UNAVAILABLE()
        }
      }
      if (isPayPalCardDeclinedError(error)) {
        const { row: declined } = await updateFrom(db, row, 'created', {
          state: 'declined',
          declined_at: new Date().toISOString(),
        })
        return ok(paymentAnswer(declined))
      }
      logFailure('PayPal capture failed for a till bill payment', error, {
        status: error instanceof PayPalApiError ? error.status : undefined,
      })
      return PAYPAL_UNAVAILABLE()
    }

    const captureFacts: OrderFacts = {
      ...facts,
      customId: captured.customId ?? facts.customId,
      captureId: captured.transactionId ?? null,
      captureStatus: captured.captureStatus,
      captureAmountPence: readPounds(captured.amount),
      captureCurrency: captured.currency,
    }
    return (await settle(db, row, captureFacts)).outcome
  } catch (error) {
    logFailure('Failed to capture a till bill payment', error)
    return INTERNAL()
  }
}

/** A capture amount PayPal sends as pounds text, as whole pence. */
function readPounds(value: unknown): number | null {
  return poundsTextToPence(value)
}

async function settle(
  db: Db,
  row: BillPaymentRow,
  facts: OrderFacts,
): Promise<{ row: BillPaymentRow; outcome: Outcome }> {
  const status = facts.captureStatus
  if (status === 'COMPLETED') {
    const { row: updated, mismatch } = await settleCompletedCapture(db, row, facts)
    return { row: updated, outcome: mismatch ? mismatchOutcome(updated, facts) : ok(paymentAnswer(updated)) }
  }
  if (status === 'DECLINED' || status === 'FAILED') {
    const { row: updated } = await updateFrom(db, row, 'created', {
      state: 'declined',
      declined_at: new Date().toISOString(),
    })
    return { row: updated, outcome: ok(paymentAnswer(updated)) }
  }
  // No capture yet, or one PayPal is holding (PENDING): the webhook finishes it, and the till can ask again.
  let current = row
  if (facts.captureId && !row.capture_id) {
    current = (await updateFrom(db, row, 'created', { capture_id: facts.captureId })).row
  }
  return { row: current, outcome: settledOutcome(current, facts.status, status) }
}

// ---------------------------------------------------------------------------------------------
// GET /api/till/bill-payments/{onlinePaymentId}
// ---------------------------------------------------------------------------------------------

/**
 * What this app holds, checked against what PayPal says now when the capture is not settled here.
 * This is how the till finds out about a capture whose answer it never received.
 */
export async function readBillPayment(db: Db, onlinePaymentId: string): Promise<Outcome> {
  try {
    const row = await readByHold(db, onlinePaymentId)
    if (!row) return refuse(404, 'PAYMENT_NOT_FOUND', 'No bill payment was started with this id.')
    if (row.state !== 'created' || !row.paypal_order_id) return ok(paymentAnswer(row, { paypalOrderStatus: null }))

    let facts: OrderFacts
    try {
      facts = readOrderFacts(await getPayPalOrder(row.paypal_order_id))
    } catch (error) {
      logFailure('Could not read the PayPal order for a till bill payment status', error)
      return PAYPAL_UNAVAILABLE()
    }
    if (!orderMatchesHold(facts, row)) {
      return refuse(409, 'ORDER_MISMATCH', 'The PayPal order does not match this bill payment.')
    }
    if (facts.captureStatus) return (await settle(db, row, facts)).outcome
    return ok(paymentAnswer(row, { paypalOrderStatus: facts.status, paypalCaptureStatus: null }))
  } catch (error) {
    logFailure('Failed to read a till bill payment', error)
    return INTERNAL()
  }
}

// ---------------------------------------------------------------------------------------------
// POST /api/till/bill-payments/{onlinePaymentId}/refund
// ---------------------------------------------------------------------------------------------

interface RefundRow {
  id: string
  bill_payment_id: string
  request_id: string
  amount_pence: number
  paypal_refund_id: string | null
  status: string
}

const REFUND_COLUMNS = 'id, bill_payment_id, request_id, amount_pence, paypal_refund_id, status'

export async function refundBillPayment(db: Db, onlinePaymentId: string, body: RefundBillPaymentBody): Promise<Outcome> {
  try {
    const row = await readByHold(db, onlinePaymentId)
    if (!row) return refuse(404, 'PAYMENT_NOT_FOUND', 'No bill payment was started with this id.')
    if (!row.capture_id) return refuse(409, 'NOT_CAPTURED', 'No money has been taken on this payment, so there is nothing to refund.')

    const { data: existingData, error: existingError } = await db
      .from('till_bill_payment_refunds')
      .select(REFUND_COLUMNS)
      .eq('request_id', body.requestId)
      .maybeSingle()
    if (existingError) throw new DbFailure('read the refund', existingError)
    let refund = (existingData as RefundRow | null) ?? null

    if (refund) {
      if (refund.bill_payment_id !== row.id || refund.amount_pence !== body.amountPence) {
        return refuse(409, 'REQUEST_ID_REUSED', 'This request id was used for a different refund.')
      }
      // Settled already: a second call answers what the first did. A pending one with no PayPal
      // refund id is a call that died before PayPal answered: send it again with the same request id.
      if (refund.paypal_refund_id) return ok(refundAnswer(row, refund))
    } else {
      const { data: others, error: othersError } = await db
        .from('till_bill_payment_refunds')
        .select('amount_pence, status')
        .eq('bill_payment_id', row.id)
      if (othersError) throw new DbFailure('read the refunds so far', othersError)
      const already = refundedPenceOf((others ?? []) as Array<{ amount_pence: number; status: string }>)
      if (body.amountPence > row.amount_pence - already) {
        return refuse(409, 'REFUND_EXCEEDS_PAYMENT', 'That is more than is left to refund on this payment.', {
          amountPence: row.amount_pence,
          refundedPence: already,
        })
      }
      const { data: inserted, error: insertError } = await db
        .from('till_bill_payment_refunds')
        .insert({
          bill_payment_id: row.id,
          request_id: body.requestId,
          amount_pence: body.amountPence,
          status: 'pending',
        })
        .select(REFUND_COLUMNS)
        .maybeSingle()
      if (insertError && !isUniqueViolation(insertError)) throw new DbFailure('record the refund', insertError)
      if (insertError || !inserted) {
        // The same request id arrived twice at once: the other call owns it; ask the caller to retry.
        return refuse(409, 'REFUND_IN_PROGRESS', 'This refund is already being processed. Try again shortly.')
      }
      refund = inserted as RefundRow
    }

    let paypal: Awaited<ReturnType<typeof refundPayPalPayment>>
    try {
      // The request id goes to PayPal as PayPal-Request-Id, so a retry never refunds twice there either.
      paypal = await refundPayPalPayment(row.capture_id, body.amountPence / 100, body.requestId, row.currency)
    } catch (error) {
      // Left pending on purpose: PayPal may have processed it, and a retry with the same request id is safe.
      logFailure('PayPal refund failed for a till bill payment', error, { requestId: body.requestId })
      return refuse(502, 'PAYPAL_REFUND_FAILED', 'PayPal did not confirm the refund. Try again with the same request id.')
    }

    const status = refundStatusOf(paypal.status) ?? 'pending'
    const { data: savedData, error: saveError } = await db
      .from('till_bill_payment_refunds')
      .update({ paypal_refund_id: paypal.refundId, status, updated_at: new Date().toISOString() })
      .eq('id', refund.id)
      .select(REFUND_COLUMNS)
      .maybeSingle()
    if (saveError) throw new DbFailure('save the refund', saveError)
    const saved = (savedData as RefundRow | null) ?? { ...refund, paypal_refund_id: paypal.refundId, status }

    const updatedRow = await recomputeRefunded(db, row)
    logger.info('A till bill payment refund was sent to PayPal', {
      metadata: { onlinePaymentId, requestId: body.requestId, amountPence: body.amountPence, status },
    })
    return ok(refundAnswer(updatedRow, saved))
  } catch (error) {
    logFailure('Failed to refund a till bill payment', error)
    return INTERNAL()
  }
}

function refundAnswer(row: BillPaymentRow, refund: RefundRow) {
  return {
    state: refund.status,
    refundId: refund.paypal_refund_id,
    amountPence: refund.amount_pence,
    refundedPence: row.refunded_pence,
    paymentState: row.state,
  }
}

/**
 * Brings `refunded_pence` and the row's state in line with its refunds (pending and completed
 * count). Fully refunded means `refunded`; a refund that later fails puts it back to `completed`.
 * Shared with the webhook handler.
 */
export async function recomputeRefunded(db: Db, row: BillPaymentRow): Promise<BillPaymentRow> {
  const { data, error } = await db
    .from('till_bill_payment_refunds')
    .select('amount_pence, status')
    .eq('bill_payment_id', row.id)
  if (error) throw new DbFailure('read the refunds', error)
  const refunded = Math.min(refundedPenceOf((data ?? []) as Array<{ amount_pence: number; status: string }>), row.amount_pence)

  const fully = refunded >= row.amount_pence
  const now = new Date().toISOString()
  const changes: Record<string, unknown> = { refunded_pence: refunded, updated_at: now }
  if (fully) {
    changes.state = 'refunded'
    changes.refunded_at = now
  } else if (row.state === 'refunded') {
    changes.state = 'completed'
    changes.refunded_at = null
  }
  const { data: updated, error: updateError } = await db
    .from('till_bill_payments')
    .update(changes)
    .eq('id', row.id)
    .select(BILL_PAYMENT_COLUMNS)
    .maybeSingle()
  if (updateError) throw new DbFailure('update the refunded amount', updateError)
  return (updated as BillPaymentRow | null) ?? { ...row, refunded_pence: refunded }
}
