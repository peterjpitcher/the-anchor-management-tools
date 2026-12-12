import type { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { readPayPalCaptureFee } from '@/lib/payments/paypal-fees'
import { readPayPalRefundResource } from '@/lib/paypal-refund-resource'
import {
  BILL_PAYMENT_COLUMNS,
  onlinePaymentIdFromCustomId,
  poundsTextToPence,
  refundStatusOf,
  type BillPaymentRow,
} from '@/lib/till/bill-payments'
import { recomputeRefunded } from '@/lib/till/bill-payments-service'

/**
 * PayPal webhook handlers for till bill payments (A18): a customer paying part of a bill on their
 * phone. The webhook router sends `till_bill:` captures here, and refunds of their captures.
 *
 * The capture route usually settles a payment before PayPal's event arrives, so each handler is safe
 * to run before, after or instead of it: a write is conditional on the state it read, and a state
 * never moves backwards. The fee is stored on the row in pence; the dispatcher also records it in
 * `paypal_capture_fees` with the other captures (only ever read by a join from a source row, so this
 * app's online income never counts it).
 *
 * A capture's key is the till's hold id (from custom_id); a refund's key is the payment row's id.
 */

type Db = ReturnType<typeof createAdminClient>

export type TillBillOutcome = { state: string; manualReview?: boolean; reason?: string }

async function readByHold(db: Db, holdId: string): Promise<BillPaymentRow | null> {
  const { data, error } = await db
    .from('till_bill_payments')
    .select(BILL_PAYMENT_COLUMNS)
    .eq('till_online_payment_id', holdId)
    .maybeSingle()
  if (error) throw new Error(`Failed to load till bill payment: ${error.message}`)
  return (data as BillPaymentRow | null) ?? null
}

async function readById(db: Db, id: string): Promise<BillPaymentRow | null> {
  const { data, error } = await db.from('till_bill_payments').select(BILL_PAYMENT_COLUMNS).eq('id', id).maybeSingle()
  if (error) throw new Error(`Failed to load till bill payment: ${error.message}`)
  return (data as BillPaymentRow | null) ?? null
}

function feePenceOf(resource: unknown): number | null {
  const fee = readPayPalCaptureFee(resource)
  return fee ? Math.round(fee.fee * 100) : null
}

async function update(db: Db, id: string, fromState: string, changes: Record<string, unknown>): Promise<void> {
  const { error } = await db
    .from('till_bill_payments')
    .update({ ...changes, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('state', fromState)
  if (error) throw new Error(`Failed to update till bill payment: ${error.message}`)
}

/** PAYMENT.CAPTURE.COMPLETED on a `till_bill:` order. */
export async function handleTillBillCapture(db: Db, event: any, holdId: string): Promise<TillBillOutcome> { // PayPal event, untyped
  const resource = event?.resource ?? {}
  const row = await readByHold(db, onlinePaymentIdFromCustomId(resource?.custom_id) ?? holdId)
  if (!row) {
    // Acknowledged, not retried: PayPal would only send it again. The till's own record is the money that counts.
    logger.error('A PayPal capture arrived for a till bill payment this app has no record of', { metadata: { holdId } })
    return { state: 'no_record' }
  }

  const captureId = typeof resource?.id === 'string' ? resource.id.trim() : ''
  const fee = feePenceOf(resource)
  const amountPence = poundsTextToPence(resource?.amount?.value)
  const currency = typeof resource?.amount?.currency_code === 'string' ? resource.amount.currency_code.trim().toUpperCase() : null

  if (!captureId || amountPence !== row.amount_pence || currency !== row.currency) {
    logger.error('A PayPal capture on a till bill payment does not match the hold', {
      metadata: { holdId: row.till_online_payment_id, captureId: captureId || null, heldPence: row.amount_pence, capturedPence: amountPence },
    })
    await update(db, row.id, row.state, {
      capture_id: row.capture_id ?? (captureId || null),
      problem: 'capture_mismatch',
      ...(fee !== null ? { fee_pence: fee } : {}),
    })
    return { state: 'capture_mismatch', manualReview: true, reason: 'capture_does_not_match_hold' }
  }

  if (row.state === 'created') {
    await update(db, row.id, 'created', {
      state: 'completed',
      capture_id: captureId,
      completed_at: new Date().toISOString(),
      problem: null,
      ...(fee !== null ? { fee_pence: fee } : {}),
    })
    return { state: 'completed' }
  }

  if (row.state === 'declined') {
    // PayPal took money the till was told had failed. Keep the capture so it can be refunded, and tell a person.
    logger.error('PayPal completed a till bill payment that was reported as declined', {
      metadata: { holdId: row.till_online_payment_id, captureId },
    })
    await update(db, row.id, 'declined', { capture_id: row.capture_id ?? captureId, problem: 'completed_after_decline' })
    return { state: 'completed_after_decline', manualReview: true, reason: 'completed_after_decline' }
  }

  // completed or refunded already: only the fee may still be missing.
  if (fee !== null && row.fee_pence === null) await update(db, row.id, row.state, { fee_pence: fee })
  return { state: row.state }
}

/** PAYMENT.CAPTURE.DENIED on a `till_bill:` order. Moves `created` to `declined`, nothing else. */
export async function handleTillBillDenied(db: Db, event: any, holdId: string): Promise<TillBillOutcome> { // PayPal event, untyped
  const row = await readByHold(db, onlinePaymentIdFromCustomId(event?.resource?.custom_id) ?? holdId)
  if (!row) return { state: 'no_record' }
  if (row.state === 'created') {
    await update(db, row.id, 'created', { state: 'declined', declined_at: new Date().toISOString() })
    return { state: 'declined' }
  }
  return { state: row.state }
}

/**
 * A refund or reversal on a till bill payment's capture. A refund this app sent already has its row
 * (found by PayPal refund id, or adopted when it is still waiting for its id); one made in the
 * PayPal dashboard, or a reversal, has none and gets one. Reversals are always for a person, whatever
 * is recorded (the dispatcher alerts on every reversal).
 */
export async function handleTillBillRefund(
  db: Db,
  event: any, // PayPal event, untyped
  paymentId: string,
  kind: 'refund' | 'reversal',
): Promise<TillBillOutcome> {
  const row = await readById(db, paymentId)
  if (!row) return { state: 'no_record', manualReview: true, reason: 'source_not_found' }

  const refund = readPayPalRefundResource(event)
  if (!refund.refundId) return { state: 'ignored', manualReview: kind === 'reversal', reason: 'not_a_refund_resource' }
  const status = refundStatusOf(refund.rawStatus)
  if (!status) return { state: 'unknown_status', manualReview: true, reason: 'unknown_status' }

  const { data: known, error: knownError } = await db
    .from('till_bill_payment_refunds')
    .select('id, amount_pence')
    .eq('paypal_refund_id', refund.refundId)
    .maybeSingle()
  if (knownError) throw new Error(`Failed to load till bill refund: ${knownError.message}`)

  let refundRowId: string | null = (known as { id: string } | null)?.id ?? null
  const amountPence = refund.amount === null ? null : Math.round(refund.amount * 100)

  if (!refundRowId && amountPence !== null) {
    // Our own refund whose answer has not been saved yet: waiting, no PayPal id, same payment and amount.
    const { data: waiting, error: waitingError } = await db
      .from('till_bill_payment_refunds')
      .select('id')
      .eq('bill_payment_id', row.id)
      .eq('amount_pence', amountPence)
      .eq('status', 'pending')
      .is('paypal_refund_id', null)
      .limit(1)
      .maybeSingle()
    if (waitingError) throw new Error(`Failed to look for a waiting till bill refund: ${waitingError.message}`)
    refundRowId = (waiting as { id: string } | null)?.id ?? null
  }

  if (refundRowId) {
    const { error } = await db
      .from('till_bill_payment_refunds')
      .update({ paypal_refund_id: refund.refundId, status, updated_at: new Date().toISOString() })
      .eq('id', refundRowId)
    if (error) throw new Error(`Failed to update till bill refund: ${error.message}`)
  } else {
    if (amountPence === null || amountPence <= 0) {
      return { state: 'unreadable_amount', manualReview: true, reason: 'unreadable_amount' }
    }
    const { error } = await db.from('till_bill_payment_refunds').insert({
      bill_payment_id: row.id,
      request_id: `paypal:${refund.refundId}`,
      amount_pence: amountPence,
      paypal_refund_id: refund.refundId,
      status,
    })
    // A unique violation is the same refund arriving twice at once: the other delivery recorded it.
    if (error && (error as { code?: string }).code !== '23505') {
      throw new Error(`Failed to record till bill refund: ${error.message}`)
    }
  }

  await recomputeRefunded(db, row)
  return { state: kind === 'reversal' ? 'reversal_recorded' : 'refund_recorded' }
}
