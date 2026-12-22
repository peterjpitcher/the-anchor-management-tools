import type { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import {
  StripeApiError,
  cancelStripePaymentIntent,
  captureStripePaymentIntent,
  createStripeRefund,
  createStripeTillBillPaymentIntent,
  getStripePublishableKey,
  isStripeConfigured,
  listStripeRefundsForPaymentIntent,
  readStripeListedRefund,
  retrieveStripePaymentIntent,
  type StripeListedRefund,
  retrieveStripeRefund,
  type StripePaymentIntent,
} from '@/lib/payments/stripe'
import { errorFields } from '@/lib/till/staff'
import {
  BILL_PAYMENT_COLUMNS,
  captureMatchesHold,
  intentMatchesHold,
  paymentAnswer,
  readIntentFacts,
  refundStatusOf,
  refundedPenceOf,
  type BillPaymentRow,
  type CreateBillPaymentBody,
  type IntentFacts,
  type RefundBillPaymentBody,
} from '@/lib/till/bill-payments'

/**
 * What the /api/till/bill-payments routes do (OJ-EPOS slice L24, A18). The routes only check the key
 * and the body; everything else is here so it can be tested with a fake database and a mocked Stripe.
 *
 * The rules, in the order that matters for the customer's money:
 *  - The PaymentIntent is made with manual capture, so the phone only authorises; nothing is taken
 *    until the till asks for the capture.
 *  - A capture is attempted only after the intent has been read and matches the hold (metadata hold
 *    id, amount, currency) and is authorised (`requires_capture`), so a mismatch never takes money.
 *  - "declined" is answered only when Stripe says the intent has no usable card (`requires_payment_method`)
 *    or is cancelled. A timeout, a 5xx, a 429, a Stripe 4xx or an intent still being processed is an
 *    error or a `pending` answer, never `declined`: the till frees the customer's hold on `declined`.
 *  - Every write that moves a state is conditional on the state it read, so the routes cannot undo
 *    each other, and a state never moves backwards (a cancelled or declined row only ever stays or
 *    becomes cancelled, a completed row never changes except to refunded).
 *  - Nothing the customer typed reaches this app: card details go from Stripe's own Payment Element to Stripe.
 *  - No customer, email or name is sent to Stripe; the description is "Order 123".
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

const STRIPE_UNAVAILABLE = (): Outcome =>
  refuse(502, 'STRIPE_UNAVAILABLE', 'Stripe could not be reached or did not answer. Nothing has been changed; try again.')
const STRIPE_REFUSED = (): Outcome =>
  refuse(502, 'STRIPE_REQUEST_REFUSED', 'Stripe refused the request. Nothing has been changed.')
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
// Stripe calls, with their failures turned into answers
// ---------------------------------------------------------------------------------------------

/** A Stripe failure as an answer: an outage, a timeout or a 5xx is 502 unavailable, a 4xx is 502 refused. Never `declined`. */
function stripeFailure(message: string, error: unknown, metadata: Record<string, unknown> = {}): Outcome {
  logFailure(message, error, {
    status: error instanceof StripeApiError ? error.status : undefined,
    code: error instanceof StripeApiError ? error.code : undefined,
    ...metadata,
  })
  if (error instanceof StripeApiError && !error.isOutage) return STRIPE_REFUSED()
  return STRIPE_UNAVAILABLE()
}

type IntentRead = { ok: true; intent: StripePaymentIntent; facts: IntentFacts } | { ok: false; outcome: Outcome }

async function readIntent(intentId: string, what: string): Promise<IntentRead> {
  try {
    const intent = await retrieveStripePaymentIntent(intentId)
    return { ok: true, intent, facts: readIntentFacts(intent) }
  } catch (error) {
    return { ok: false, outcome: stripeFailure(`Could not read the Stripe payment intent ${what}`, error) }
  }
}

// ---------------------------------------------------------------------------------------------
// POST /api/till/bill-payments
// ---------------------------------------------------------------------------------------------

/**
 * Creates (or finds again) the PaymentIntent for a hold. Idempotent on `onlinePaymentId`: the same
 * hold gives back the same intent (with its client secret read fresh from Stripe, never stored), and
 * the same hold with a different amount is refused.
 */
export async function createBillPayment(db: Db, body: CreateBillPaymentBody): Promise<Outcome> {
  let publishableKey: string
  try {
    if (!isStripeConfigured()) throw new Error('STRIPE_SECRET_KEY is not configured')
    publishableKey = getStripePublishableKey()
  } catch (error) {
    logFailure('Stripe is not configured for till bill payments', error)
    return refuse(503, 'STRIPE_NOT_CONFIGURED', 'Card payments are not set up on the management app.')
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

    let intent: StripePaymentIntent
    if (row.stripe_payment_intent_id) {
      const found = await readIntent(row.stripe_payment_intent_id, 'for a repeated create')
      if (!found.ok) return found.outcome
      if (found.facts.status === 'canceled' || found.facts.status === 'succeeded') {
        return refuse(409, 'PAYMENT_NOT_OPEN', 'This payment has already finished.', { stripeStatus: found.facts.status })
      }
      intent = found.intent
    } else {
      try {
        // The stored amount and label are sent, never the request's: Stripe refuses one key with different
        // parameters, and the key is fixed per hold so a retry gives back the same intent.
        intent = await createStripeTillBillPaymentIntent({
          onlinePaymentId: row.till_online_payment_id,
          amountMinor: row.amount_pence,
          description: row.label,
        })
      } catch (error) {
        return stripeFailure('Stripe payment intent creation failed for a till bill payment', error)
      }
      const { error: saveError } = await db
        .from('till_bill_payments')
        .update({ stripe_payment_intent_id: intent.id, updated_at: new Date().toISOString() })
        .eq('id', row.id)
        .is('stripe_payment_intent_id', null)
      if (saveError) throw new DbFailure('save the Stripe payment intent id', saveError)
      // If a parallel request saved first it got the same intent id (same Idempotency-Key).
    }

    if (!intent.client_secret) return STRIPE_UNAVAILABLE()
    return ok({ paymentIntentId: intent.id, clientSecret: intent.client_secret, publishableKey })
  } catch (error) {
    logFailure('Failed to create a till bill payment', error)
    return INTERNAL()
  }
}

// ---------------------------------------------------------------------------------------------
// Settling a row from what Stripe says
// ---------------------------------------------------------------------------------------------

/**
 * A captured intent (status `succeeded`), checked against the hold and recorded. A clean one completes
 * the row; one that does not match the hold keeps its charge id and a `problem`, so the till can
 * refund it, and the row is never completed. The fee is recorded when Stripe gives it and never
 * needed.
 */
async function settleSucceeded(
  db: Db,
  row: BillPaymentRow,
  facts: IntentFacts,
): Promise<{ row: BillPaymentRow; mismatch: boolean }> {
  if (!facts.chargeId || !captureMatchesHold(facts, row)) {
    const { row: updated } = await updateFrom(db, row, 'created', {
      stripe_charge_id: row.stripe_charge_id ?? facts.chargeId,
      problem: 'capture_mismatch',
    })
    return { row: updated, mismatch: true }
  }
  const { row: updated, changed } = await updateFrom(db, row, 'created', {
    state: 'completed',
    stripe_charge_id: facts.chargeId,
    fee_pence: facts.feePence,
    completed_at: new Date().toISOString(),
    problem: null,
  })
  // Ids and pence only, never a card or a name.
  if (changed) {
    logger.info('A till bill payment was captured', {
      metadata: { onlinePaymentId: updated.till_online_payment_id, chargeId: facts.chargeId, amountPence: updated.amount_pence },
    })
  }
  return { row: updated, mismatch: false }
}

function mismatchOutcome(row: BillPaymentRow, facts: IntentFacts | null): Outcome {
  logger.error('Stripe took a till bill payment that does not match the hold', {
    metadata: {
      onlinePaymentId: row.till_online_payment_id,
      chargeId: row.stripe_charge_id ?? facts?.chargeId ?? null,
      heldPence: row.amount_pence,
      receivedPence: facts?.amountReceivedPence ?? null,
    },
  })
  return refuse(409, 'CAPTURE_MISMATCH', 'Stripe took a payment that does not match this bill payment. Refund it.', {
    captureId: row.stripe_charge_id ?? facts?.chargeId ?? null,
    amountPence: row.amount_pence,
    capturedPence: facts?.amountReceivedPence ?? null,
  })
}

async function settledOutcome(db: Db, row: BillPaymentRow, facts: IntentFacts): Promise<Outcome> {
  const { row: updated, mismatch } = await settleSucceeded(db, row, facts)
  return mismatch ? mismatchOutcome(updated, facts) : ok(paymentAnswer(updated))
}

/** `declined`: the card was refused or the intent is cancelled. Moves a created row on, never backwards. */
async function declinedOutcome(db: Db, row: BillPaymentRow, facts: IntentFacts): Promise<Outcome> {
  const { row: declined } = await updateFrom(db, row, 'created', {
    state: 'declined',
    declined_at: new Date().toISOString(),
  })
  return ok(paymentAnswer(declined, { stripeStatus: facts.status }))
}

/** What a created row answers for an intent that is not (yet) authorised and not refused: still going. */
function pendingOutcome(row: BillPaymentRow, facts: IntentFacts): Outcome {
  return ok(paymentAnswer(row, { state: 'pending', stripeStatus: facts.status }))
}

/**
 * The answer for an intent that has no capture left to make: captured (succeeded), refused or cancelled
 * (declined), or still going (pending). `requires_capture` is handled by the caller, which captures it.
 */
async function answerFromIntent(db: Db, row: BillPaymentRow, facts: IntentFacts): Promise<Outcome> {
  switch (facts.status) {
    case 'succeeded':
      return settledOutcome(db, row, facts)
    case 'requires_payment_method':
    case 'canceled':
      return declinedOutcome(db, row, facts)
    default:
      // processing, requires_action, requires_confirmation, or a status this app does not know:
      // never declined and never completed. The till asks again, or reads GET.
      return pendingOutcome(row, facts)
  }
}

// ---------------------------------------------------------------------------------------------
// POST /api/till/bill-payments/{onlinePaymentId}/capture
// ---------------------------------------------------------------------------------------------

export async function captureBillPayment(db: Db, onlinePaymentId: string): Promise<Outcome> {
  try {
    const row = await readByHold(db, onlinePaymentId)
    if (!row) return refuse(404, 'PAYMENT_NOT_FOUND', 'No bill payment was started with this id.')

    // A second call answers what the first did. A row this app cancelled took no money: to a caller
    // asking for a capture that is a declined payment, and the till frees the hold on it.
    if (row.state === 'cancelled') return ok(paymentAnswer(row, { state: 'declined' }))
    if (row.state !== 'created') return ok(paymentAnswer(row))
    if (row.problem === 'capture_mismatch') return mismatchOutcome(row, null)
    if (!row.stripe_payment_intent_id) {
      return refuse(409, 'INTENT_NOT_CREATED', 'No Stripe payment has been made for this payment yet.')
    }

    // Read the intent first: nothing is captured unless it is this hold's intent and the phone has authorised it.
    const found = await readIntent(row.stripe_payment_intent_id, 'before a till bill capture')
    if (!found.ok) return found.outcome
    const { facts } = found

    if (!intentMatchesHold(facts, row)) {
      logger.error('A Stripe payment intent does not match its till bill hold; nothing was captured', {
        metadata: { onlinePaymentId, stripeStatus: facts.status },
      })
      return refuse(409, 'INTENT_MISMATCH', 'The Stripe payment does not match this bill payment. Nothing was taken.')
    }

    if (facts.status !== 'requires_capture') return answerFromIntent(db, row, facts)

    // Authorised. Only this hold's exact amount may be captured.
    if (facts.amountCapturablePence !== row.amount_pence) {
      logger.error('A Stripe authorisation does not match its till bill hold; nothing was captured', {
        metadata: { onlinePaymentId, heldPence: row.amount_pence, capturablePence: facts.amountCapturablePence },
      })
      return refuse(409, 'INTENT_MISMATCH', 'The Stripe payment does not match this bill payment. Nothing was taken.')
    }

    try {
      const captured = await captureStripePaymentIntent(row.stripe_payment_intent_id, `till-bill-capture-${row.till_online_payment_id}`)
      const capturedFacts = readIntentFacts(captured)
      // A capture Stripe answers for some other intent or amount is never recorded as this hold's.
      if (!intentMatchesHold(capturedFacts, row)) return refuse(409, 'INTENT_MISMATCH', 'The Stripe payment does not match this bill payment.')
      return answerFromIntent(db, row, capturedFacts)
    } catch (error) {
      // A 5xx, a timeout or a network failure: Stripe may or may not have captured. Nothing changes here;
      // the till asks again (the capture key is fixed, so Stripe will not capture twice) or reads GET.
      if (!(error instanceof StripeApiError) || error.isOutage) {
        return stripeFailure('Stripe capture failed for a till bill payment', error)
      }
      // A 4xx, for example the intent moved state between the read and the capture: read it again and answer from that.
      logFailure('Stripe refused a till bill capture; reading the intent again', error, { status: error.status, code: error.code })
      const again = await readIntent(row.stripe_payment_intent_id, 'after a refused till bill capture')
      if (!again.ok) return again.outcome
      if (!intentMatchesHold(again.facts, row) || again.facts.status === 'requires_capture') return STRIPE_REFUSED()
      return answerFromIntent(db, row, again.facts)
    }
  } catch (error) {
    logFailure('Failed to capture a till bill payment', error)
    return INTERNAL()
  }
}

// ---------------------------------------------------------------------------------------------
// POST /api/till/bill-payments/{onlinePaymentId}/cancel
// ---------------------------------------------------------------------------------------------

/**
 * Releases an uncaptured payment: cancels the intent at Stripe (which releases the authorisation, so the
 * customer is never charged) and marks the row cancelled. Idempotent. Refused (409) once captured. A
 * declined row still reaches Stripe, because an authorisation may still be live.
 */
export async function cancelBillPayment(db: Db, onlinePaymentId: string): Promise<Outcome> {
  try {
    const row = await readByHold(db, onlinePaymentId)
    if (!row) return refuse(404, 'PAYMENT_NOT_FOUND', 'No bill payment was started with this id.')

    if (row.state === 'cancelled') return ok(paymentAnswer(row))
    if (row.state === 'completed' || row.state === 'refunded' || row.stripe_charge_id) {
      return refuse(409, 'ALREADY_CAPTURED', 'Money has already been taken on this payment. Refund it instead.', { state: row.state })
    }

    // No intent was ever made: nothing at Stripe to release.
    if (!row.stripe_payment_intent_id) {
      const { row: cancelled } = await updateFrom(db, row, row.state, { state: 'cancelled' })
      return ok(paymentAnswer(cancelled))
    }

    let released = false
    try {
      const intent = await cancelStripePaymentIntent(row.stripe_payment_intent_id, `till-bill-cancel-${row.till_online_payment_id}`)
      released = readIntentFacts(intent).status === 'canceled'
    } catch (error) {
      if (!(error instanceof StripeApiError) || error.isOutage) {
        return stripeFailure('Stripe cancel failed for a till bill payment', error)
      }
      // A 4xx (usually "already cancelled" or "already captured"): the intent's own status decides.
      logFailure('Stripe refused a till bill cancel; reading the intent again', error, { status: error.status, code: error.code })
    }
    if (!released) {
      const again = await readIntent(row.stripe_payment_intent_id, 'after a refused till bill cancel')
      if (!again.ok) return again.outcome
      if (again.facts.status === 'succeeded' && intentMatchesHold(again.facts, row)) {
        // The money was taken and the capture's answer was lost: record it, and refuse the cancel.
        const { row: settled, mismatch } = await settleSucceeded(db, row, again.facts)
        if (mismatch) logger.error('A till bill payment captured before its cancel does not match the hold', { metadata: { onlinePaymentId } })
        return refuse(409, 'ALREADY_CAPTURED', 'Money has already been taken on this payment. Refund it instead.', { state: settled.state })
      }
      if (again.facts.status !== 'canceled') return STRIPE_REFUSED()
    }

    const { row: cancelled } = await updateFrom(db, row, row.state, { state: 'cancelled' })
    logger.info('A till bill payment was cancelled', { metadata: { onlinePaymentId } })
    return ok(paymentAnswer(cancelled))
  } catch (error) {
    logFailure('Failed to cancel a till bill payment', error)
    return INTERNAL()
  }
}

// ---------------------------------------------------------------------------------------------
// GET /api/till/bill-payments/{onlinePaymentId}
// ---------------------------------------------------------------------------------------------

/**
 * What this app holds, checked against what Stripe says now. This is how the till finds out about a
 * capture whose answer it never received (Stripe `succeeded` settles a created row to completed). It
 * never captures and never records a decline: only the capture route does that.
 */
export async function readBillPayment(db: Db, onlinePaymentId: string): Promise<Outcome> {
  try {
    const row = await readByHold(db, onlinePaymentId)
    if (!row) return refuse(404, 'PAYMENT_NOT_FOUND', 'No bill payment was started with this id.')
    if (!row.stripe_payment_intent_id) return ok(paymentAnswer(row, { stripeStatus: null }))

    const found = await readIntent(row.stripe_payment_intent_id, 'for a till bill payment status')
    if (!found.ok) {
      // A finished row is answered from what is held; an open one needs Stripe's word.
      return row.state === 'created' ? found.outcome : ok(paymentAnswer(row, { stripeStatus: null }))
    }
    const { facts } = found
    if (!intentMatchesHold(facts, row)) {
      return refuse(409, 'INTENT_MISMATCH', 'The Stripe payment does not match this bill payment.')
    }

    if (row.state === 'created') {
      if (facts.status === 'succeeded') return settledOutcome(db, row, facts)
      return ok(paymentAnswer(row, { stripeStatus: facts.status }))
    }

    // A completed row whose fee was not ready at capture: fill it in now. Best effort, never an error.
    if (row.state === 'completed' && row.fee_pence === null && facts.feePence !== null) {
      const { error: feeError } = await db
        .from('till_bill_payments')
        .update({ fee_pence: facts.feePence, updated_at: new Date().toISOString() })
        .eq('id', row.id)
        .is('fee_pence', null)
      if (feeError) logFailure('Could not fill in the Stripe fee on a till bill payment', new DbFailure('fill in the fee', feeError))
    }
    return ok(paymentAnswer(row, { stripeStatus: facts.status }))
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
  stripe_refund_id: string | null
  status: string
}

const REFUND_COLUMNS = 'id, bill_payment_id, request_id, amount_pence, stripe_refund_id, status'

export async function refundBillPayment(db: Db, onlinePaymentId: string, body: RefundBillPaymentBody): Promise<Outcome> {
  try {
    const row = await readByHold(db, onlinePaymentId)
    if (!row) return refuse(404, 'PAYMENT_NOT_FOUND', 'No bill payment was started with this id.')
    if (!row.stripe_charge_id || !row.stripe_payment_intent_id) return refuse(409, 'NOT_CAPTURED', 'No money has been taken on this payment, so there is nothing to refund.')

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
      // Settled already: a second call answers what the first did. A pending one goes on: with a Stripe
      // refund id it is read again from Stripe; without one the call died before Stripe answered, so it
      // is sent again with the same request id. A failed refund is never sent again under its id.
      // The payment is worked out again first: the write that follows a refund's status may have failed,
      // and without this every repeat would answer the payment as that failed write left it.
      if (refund.stripe_refund_id && refund.status !== 'pending') {
        return ok(refundAnswer(await recomputeRefunded(db, row), refund))
      }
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

    const sentRefundId = refund.stripe_refund_id
    let stripeRefund: Awaited<ReturnType<typeof createStripeRefund>>
    try {
      // The request id goes to Stripe as the Idempotency-Key, so a retry never refunds twice there either.
      stripeRefund = sentRefundId
        ? await retrieveStripeRefund(sentRefundId)
        : await createStripeRefund({
            paymentIntentId: row.stripe_payment_intent_id as string,
            amountMinor: body.amountPence,
            idempotencyKey: body.requestId,
            metadata: { till_online_payment_id: row.till_online_payment_id },
          })
    } catch (error) {
      // Left pending on purpose: Stripe may have processed it, and a retry with the same request id is safe.
      logFailure(
        sentRefundId ? 'Could not read a pending till bill refund from Stripe' : 'Stripe refund failed for a till bill payment',
        error,
        { requestId: body.requestId },
      )
      return refuse(502, 'STRIPE_REFUND_FAILED', 'Stripe did not confirm the refund. Try again with the same request id.')
    }

    const status = refundStatusOf(stripeRefund.status) ?? 'pending'
    // Nothing new: write nothing, so a repeat call never puts `pending` over a final status saved meanwhile.
    if (sentRefundId && status === refund.status) return ok(refundAnswer(row, refund))
    const { data: savedData, error: saveError } = await db
      .from('till_bill_payment_refunds')
      .update({ stripe_refund_id: stripeRefund.id, status, updated_at: new Date().toISOString() })
      .eq('id', refund.id)
      .select(REFUND_COLUMNS)
      .maybeSingle()
    if (saveError) throw new DbFailure('save the refund', saveError)
    const saved = (savedData as RefundRow | null) ?? { ...refund, stripe_refund_id: stripeRefund.id, status }

    const updatedRow = await recomputeRefunded(db, row)
    logger.info(sentRefundId ? 'A pending till bill refund was read again from Stripe' : 'A till bill payment refund was sent to Stripe', {
      metadata: { onlinePaymentId, requestId: body.requestId, amountPence: body.amountPence, status },
    })
    return ok(refundAnswer(updatedRow, saved))
  } catch (error) {
    logFailure('Failed to refund a till bill payment', error)
    return INTERNAL()
  }
}

// ---------------------------------------------------------------------------------------------
// Stripe webhook safety net: refunds made in the Stripe dashboard
// ---------------------------------------------------------------------------------------------

/** The request id given to a refund this app learns of from Stripe rather than from the till. */
export function dashboardRefundRequestId(stripeRefundId: string): string {
  return `stripe-dashboard:${stripeRefundId}`
}

/**
 * Records refunds of a till bill payment that were made outside this app, in the Stripe dashboard,
 * when Stripe sends `charge.refunded` (cross-app review, 19 December 2026), and takes the later
 * status of any refund it already holds when Stripe sends `refund.updated` or `refund.failed`, so a
 * pending refund that fails or is cancelled stops counting against the payment. Without this the row
 * stayed `completed` with nothing refunded, while the customer had the money back.
 *
 * Returns false when the intent is not a till bill payment, so the webhook carries on with its
 * other ledgers. Idempotent: a refund is recorded once, keyed on its Stripe refund id (unique) and
 * a fixed request id. A refund this app made itself carries `till_online_payment_id` in its Stripe
 * metadata and is left to the refund route that made it, so the two never race to record it; only
 * its status is updated here once the route has saved it.
 * Throws on a database or Stripe failure, so Stripe retries the event.
 */
export async function syncTillBillPaymentRefundsFromStripe(
  db: Db,
  paymentIntentId: string,
  chargeRefunds?: unknown,
): Promise<boolean> {
  const { data, error } = await db
    .from('till_bill_payments')
    .select(BILL_PAYMENT_COLUMNS)
    .eq('stripe_payment_intent_id', paymentIntentId)
    .maybeSingle()
  if (error) throw new DbFailure('read the bill payment for a Stripe refund', error)
  const row = (data as BillPaymentRow | null) ?? null
  if (!row) return false

  // Newer Stripe API versions leave `refunds` off the charge in webhook events, so list them.
  const listed = Array.isArray((chargeRefunds as { data?: unknown } | null)?.data)
    ? ((chargeRefunds as { data: unknown[] }).data.map(readStripeListedRefund).filter(Boolean) as StripeListedRefund[])
    : await listStripeRefundsForPaymentIntent(paymentIntentId)

  let recorded = 0
  for (const refund of listed) {
    const madeByTill = Boolean(refund.metadata.till_online_payment_id)
    const status = refundStatusOf(refund.status) ?? 'pending'
    const amount = typeof refund.amount === 'number' && Number.isSafeInteger(refund.amount) ? refund.amount : null
    if (!madeByTill && (amount === null || amount <= 0)) continue

    const { data: existing, error: existingError } = await db
      .from('till_bill_payment_refunds')
      .select(REFUND_COLUMNS)
      .eq('stripe_refund_id', refund.id)
      .maybeSingle()
    if (existingError) throw new DbFailure('read a dashboard refund', existingError)
    if (existing) {
      if ((existing as RefundRow).status !== status) {
        const { error: statusError } = await db
          .from('till_bill_payment_refunds')
          .update({ status, updated_at: new Date().toISOString() })
          .eq('id', (existing as RefundRow).id)
        if (statusError) throw new DbFailure('update a dashboard refund', statusError)
      }
      continue
    }
    // A refund the till asked for is recorded by the refund route that made it; only its later
    // status (a pending refund that fails or is cancelled) is taken from Stripe here.
    if (madeByTill) continue

    const { error: insertError } = await db.from('till_bill_payment_refunds').insert({
      bill_payment_id: row.id,
      request_id: dashboardRefundRequestId(refund.id),
      amount_pence: amount as number,
      stripe_refund_id: refund.id,
      status,
    })
    if (insertError && !isUniqueViolation(insertError)) throw new DbFailure('record a dashboard refund', insertError)
    if (!insertError) recorded += 1
  }

  await recomputeRefunded(db, row)
  if (recorded > 0) {
    logger.warn('A till bill payment was refunded in the Stripe dashboard; recorded from the webhook', {
      metadata: { onlinePaymentId: row.till_online_payment_id, refunds: recorded },
    })
  }
  return true
}

function refundAnswer(row: BillPaymentRow, refund: RefundRow) {
  return {
    state: refund.status,
    refundId: refund.stripe_refund_id,
    amountPence: refund.amount_pence,
    refundedPence: row.refunded_pence,
    paymentState: row.state,
  }
}

/**
 * Brings `refunded_pence` and the row's state in line with its refunds (pending and completed
 * count). Fully refunded means `refunded`; a refund that later fails puts it back to `completed`.
 */
async function recomputeRefunded(db: Db, row: BillPaymentRow): Promise<BillPaymentRow> {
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
    // Kept when it is already refunded, so that a repeat call does not move the time.
    if (row.state !== 'refunded') changes.refunded_at = now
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
