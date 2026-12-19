import type { SupabaseClient } from '@supabase/supabase-js'
import { logAuditEvent } from '@/app/actions/audit'
import { logger } from '@/lib/logger'
import { createInlinePayPalOrder, getPayPalOrder, isPayPalOrderNotFoundError } from '@/lib/paypal'
import { paypalAmountsMatch } from '@/lib/payments/paypal-capture-checks'
import { loadPayPalPayerPrefill } from '@/lib/payments/paypal-payer-prefill'
import { extractPayPalOrderAmountGbp } from '@/lib/table-bookings/paypal-deposit'

/**
 * The PayPal order a guest pays a table deposit with: the stored one when PayPal can still take
 * payment on it for the right amount, otherwise a fresh one. Shared by the website's create-order
 * route and the guest payment page, which each kept a copy and had drifted: the route reused a
 * stored order without asking whether PayPal could still take payment on it (bookings review,
 * 19 December 2026).
 *
 * - CREATED or APPROVED for the amount owed: reused.
 * - COMPLETED: never replaced. The guest has paid on it; the capture is recorded by the webhook
 *   or the sweep, which need the stored order id to find it.
 * - Anything else (voided, expired, unknown to PayPal, or the wrong amount): cleared, guarded on
 *   still being the stored order, and replaced.
 * - PayPal could not be read: nothing is changed, and the caller asks the guest to try again,
 *   rather than dropping the only pointer to an order the guest may have paid.
 *
 * Inline order, not createSimplePayPalOrder: the order is opened in PayPal's popup, and the
 * redirect URLs that builder attaches make the popup close itself (see src/lib/paypal.ts).
 */

const USABLE_ORDER_STATUSES = new Set(['CREATED', 'APPROVED'])

export type EnsureTableDepositOrderInput = {
  bookingId: string
  existingOrderId: string | null
  amount: number
  currency: string
  partySize: number
  customerId: string | null
  contactEmail: string | null
}

export type EnsureTableDepositOrderResult =
  | { ok: true; orderId: string; created: boolean }
  /** The stored order is already paid; its capture has not been recorded yet. */
  | { ok: false; reason: 'order_completed'; orderId: string }
  /** PayPal could not be read, so the stored order was left alone. */
  | { ok: false; reason: 'lookup_failed'; error: unknown }
  | { ok: false; reason: 'clear_failed'; dbMessage: string }
  | { ok: false; reason: 'create_failed'; error: unknown }
  | { ok: false; reason: 'persist_failed'; orderId: string; dbCode: string | null; dbMessage: string }

export async function ensureTableDepositOrder(
  supabase: SupabaseClient<any, 'public', any>,
  input: EnsureTableDepositOrderInput,
): Promise<EnsureTableDepositOrderResult> {
  const { bookingId, existingOrderId } = input

  if (existingOrderId) {
    let status: string | null = null
    let existingAmount: number | null = null
    let missing = false
    try {
      const order = await getPayPalOrder(existingOrderId)
      status = typeof order?.status === 'string' ? order.status.toUpperCase() : null
      existingAmount = extractPayPalOrderAmountGbp(order)
    } catch (error) {
      if (!isPayPalOrderNotFoundError(error)) {
        logger.error('Table deposit order: could not read the stored PayPal order', {
          error: error instanceof Error ? error : new Error(String(error)),
          metadata: { bookingId, orderId: existingOrderId },
        })
        return { ok: false, reason: 'lookup_failed', error }
      }
      missing = true
    }

    if (status === 'COMPLETED') {
      return { ok: false, reason: 'order_completed', orderId: existingOrderId }
    }

    if (
      !missing &&
      status !== null &&
      USABLE_ORDER_STATUSES.has(status) &&
      existingAmount !== null &&
      paypalAmountsMatch(existingAmount, input.amount)
    ) {
      return { ok: true, orderId: existingOrderId, created: false }
    }

    const { error: clearError } = await supabase
      .from('table_bookings')
      .update({ paypal_deposit_order_id: null })
      .eq('id', bookingId)
      .eq('paypal_deposit_order_id', existingOrderId)
    if (clearError) {
      logger.error('Table deposit order: could not clear a stale PayPal order', {
        error: new Error(clearError.message),
        metadata: { bookingId, staleOrderId: existingOrderId },
      })
      return { ok: false, reason: 'clear_failed', dbMessage: clearError.message }
    }
    void logAuditEvent({
      operation_type: 'payment.order_invalidated',
      resource_type: 'table_booking',
      resource_id: bookingId,
      operation_status: 'success',
      additional_info: {
        staleOrderId: existingOrderId,
        staleAmount: existingAmount,
        staleStatus: missing ? 'NOT_FOUND' : status,
        canonicalAmount: input.amount,
        reason: missing || (status !== null && !USABLE_ORDER_STATUSES.has(status)) ? 'order_not_usable' : 'amount_drift',
      },
    })
  }

  // Fill PayPal's pay screen in with the guest's own details. A failed read gives null and the
  // order is made without prefill.
  const payer = await loadPayPalPayerPrefill(supabase, {
    customerId: input.customerId,
    contactEmail: input.contactEmail,
  })

  let orderId: string
  try {
    const created = await createInlinePayPalOrder({
      customId: bookingId,
      reference: `tb-deposit-${bookingId}`,
      description: `Table booking deposit – ${input.partySize} guests`,
      amount: input.amount,
      currency: input.currency,
      // The amount is part of the key: PayPal answers a repeated request id with the order it made
      // first, so a deposit re-priced after a party-size change (D20) would otherwise get the old
      // order back. So is the order being replaced: replacing a dead order under the same key would
      // hand back that same dead order.
      requestId: `tb-deposit-${bookingId}-${Math.round(input.amount * 100)}${existingOrderId ? `-${existingOrderId}` : ''}`,
      payer,
    })
    orderId = created.orderId
  } catch (error) {
    return { ok: false, reason: 'create_failed', error }
  }

  // The order id only. Deliberately not deposit_amount: the canonical reader is the source of
  // truth, and the capture locks what was actually charged in deposit_amount_locked.
  // The sweep's two marks belong to the order they were made about, so a new order starts with
  // neither: a closed mark left over from a dead order would keep the sweep away from this one
  // for good, and a cleared check time puts it at the front of the sweep's queue.
  const { error: persistError } = await supabase
    .from('table_bookings')
    .update({
      paypal_deposit_order_id: orderId,
      paypal_deposit_order_closed_at: null,
      paypal_deposit_checked_at: null,
    })
    .eq('id', bookingId)

  if (persistError) {
    void logAuditEvent({
      operation_type: 'payment.order_persist_failed',
      resource_type: 'table_booking',
      resource_id: bookingId,
      operation_status: 'failure',
      additional_info: {
        orderId,
        amount: input.amount,
        dbError: persistError.message,
        action_needed: 'PayPal order created but order ID not persisted — manual reconciliation may be needed',
      },
    })
    return {
      ok: false,
      reason: 'persist_failed',
      orderId,
      dbCode: (persistError as { code?: string }).code ?? null,
      dbMessage: persistError.message,
    }
  }

  void logAuditEvent({
    operation_type: 'payment.order_created',
    resource_type: 'table_booking',
    resource_id: bookingId,
    operation_status: 'success',
    additional_info: {
      orderId,
      amount: input.amount,
      currency: input.currency,
      bookingId,
      partySize: input.partySize,
    },
  })

  return { ok: true, orderId, created: true }
}
