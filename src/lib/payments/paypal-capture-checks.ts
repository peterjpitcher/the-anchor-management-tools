import type { SupabaseClient } from '@supabase/supabase-js'
import { capturePayPalPayment, getPayPalOrder } from '@/lib/paypal'
import { logger } from '@/lib/logger'

/**
 * The checks every PayPal capture path makes before it records money, in one place.
 *
 * Table deposits are captured or recorded by three paths (the browser capture, the PayPal webhook
 * and the reconciliation sweeps), and each carried its own copy of these checks. They drifted: the
 * webhook recorded whatever amount PayPal named, in any currency, for any booking, so it could
 * confirm a capture the browser path had refused (bookings review, 19 December 2026). Every path
 * now asks the same questions here, and amounts are compared the same way everywhere.
 */

/** Pounds from a PayPal amount value. Null for anything missing, unreadable, zero or negative. */
export function parsePayPalAmountGbp(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return Number(parsed.toFixed(2))
}

/**
 * Two money amounts are the same to the penny. The one comparison for every PayPal path: the
 * copies it replaced disagreed on whether a penny's difference matched.
 */
export function paypalAmountsMatch(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return Math.round(a * 100) === Math.round(b * 100)
}

export type PayPalCaptureFacts = {
  /** custom_id from the capture or its order. Null when PayPal did not send one. */
  customId: string | null
  currency: string | null
  /** The raw amount value PayPal sent. */
  amountValue: string | number | null | undefined
}

export type PayPalCaptureCheckFailure =
  | { ok: false; reason: 'booking_mismatch'; customId: string | null }
  | { ok: false; reason: 'currency_mismatch'; currency: string | null }
  | { ok: false; reason: 'amount_unreadable' }
  | { ok: false; reason: 'amount_mismatch'; amountGbp: number; expectedGbp: number }

export type PayPalCaptureCheckResult = { ok: true; amountGbp: number } | PayPalCaptureCheckFailure

/**
 * Is this capture this booking's, in pounds, and for what the booking owes?
 *
 * `requireCustomId`: the sweep reads the whole order, which always carries the booking id, so a
 * missing one is a mismatch there. A webhook capture event may arrive without it (the router can
 * place it by order id alone); then the stored order id is the binding and a missing custom_id is
 * accepted, while a different one never is.
 *
 * `expectedGbp` null skips the amount comparison, for a caller that settles a closed booking
 * whatever was taken.
 */
export function checkPayPalCapture(
  capture: PayPalCaptureFacts,
  expected: { bookingId: string; expectedGbp: number | null; requireCustomId: boolean; customIdPrefix?: string },
): PayPalCaptureCheckResult {
  const wantedCustomId = `${expected.customIdPrefix ?? ''}${expected.bookingId}`
  const customId = typeof capture.customId === 'string' && capture.customId.trim() ? capture.customId.trim() : null
  if (customId ? customId !== wantedCustomId : expected.requireCustomId) {
    return { ok: false, reason: 'booking_mismatch', customId }
  }

  const currency = typeof capture.currency === 'string' ? capture.currency.trim().toUpperCase() : null
  if (currency !== 'GBP') {
    return { ok: false, reason: 'currency_mismatch', currency }
  }

  const amountGbp = parsePayPalAmountGbp(capture.amountValue)
  if (amountGbp === null) {
    return { ok: false, reason: 'amount_unreadable' }
  }

  if (expected.expectedGbp !== null && !paypalAmountsMatch(amountGbp, expected.expectedGbp)) {
    return { ok: false, reason: 'amount_mismatch', amountGbp, expectedGbp: expected.expectedGbp }
  }

  return { ok: true, amountGbp }
}

/**
 * The completed capture on a PayPal order, as the facts checkPayPalCapture reads. Null when the
 * order holds no COMPLETED capture.
 */
export function completedCaptureFromOrder(order: unknown): (PayPalCaptureFacts & { id: string; createTime: string | null }) | null {
  const unit = (order as any)?.purchase_units?.[0]
  const captures = Array.isArray(unit?.payments?.captures) ? unit.payments.captures : []
  const capture = captures.find((c: { status?: string } | null) => c?.status === 'COMPLETED')
  if (!capture?.id) return null
  return {
    id: String(capture.id),
    customId: typeof capture.custom_id === 'string' ? capture.custom_id : typeof unit?.custom_id === 'string' ? unit.custom_id : null,
    currency: typeof capture.amount?.currency_code === 'string' ? capture.amount.currency_code : null,
    amountValue: capture.amount?.value ?? null,
    createTime: typeof capture.create_time === 'string' ? capture.create_time : null,
  }
}

/** An audit row on a private booking, written directly so the caller can see whether it landed. */
export async function writePrivateBookingAudit(
  supabase: SupabaseClient<any, 'public', any>,
  params: {
    operationType: string
    bookingId: string
    operationStatus?: 'success' | 'failure'
    additionalInfo: Record<string, unknown>
  },
) {
  return supabase.from('audit_logs').insert({
    operation_type: params.operationType,
    resource_type: 'private_booking',
    resource_id: params.bookingId,
    operation_status: params.operationStatus ?? 'success',
    additional_info: params.additionalInfo,
  })
}

/**
 * The completed capture on an order PayPal says is already captured, shaped like a capture
 * result, for a capture that PayPal refused with ORDER_ALREADY_CAPTURED (a double submit, or a
 * retry after a dropped connection). Null when the order cannot be read or holds no completed capture.
 */
export async function readAlreadyCapturedOrder(orderId: string): Promise<Awaited<ReturnType<typeof capturePayPalPayment>> | null> {
  try {
    const order = await getPayPalOrder(orderId)
    const completed = completedCaptureFromOrder(order)
    if (!completed) return null
    return {
      transactionId: completed.id,
      status: typeof (order as any)?.status === 'string' ? (order as any).status : 'COMPLETED',
      captureStatus: 'COMPLETED',
      captureStatusReason: null,
      payerId: (order as any)?.payer?.payer_id,
      amount: completed.amountValue === null || completed.amountValue === undefined ? '' : String(completed.amountValue),
      currency: typeof completed.currency === 'string' ? completed.currency.toUpperCase() : null,
      customId: completed.customId,
      createTime: completed.createTime,
    }
  } catch (error) {
    logger.error('Could not read an already-captured PayPal order', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { orderId },
    })
    return null
  }
}
