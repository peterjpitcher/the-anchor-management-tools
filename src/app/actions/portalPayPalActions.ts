'use server'

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAppUrl } from '@/lib/env'
import { PAYPAL_DEFAULT_CURRENCY, capturePayPalPayment, createSimplePayPalOrder, getPayPalOrder, isPayPalOrderAlreadyCapturedError } from '@/lib/paypal'
import { payPalCaptureOutcome } from '@/lib/paypal-capture-outcome'
import { paypalAmountsMatch, readAlreadyCapturedOrder, writePrivateBookingAudit } from '@/lib/payments/paypal-capture-checks'
import { verifyPortalAccess } from '@/lib/private-bookings/portal-access'
import { logger } from '@/lib/logger'
import { finalizeDepositPayment } from '@/services/private-bookings'
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  persistIdempotencyResponse,
  releaseIdempotencyClaim,
} from '@/lib/api/idempotency'

/**
 * What a guest returning from PayPal is told when the booking closed before the deposit was taken
 * (BK-063). The page adds the venue's phone number after each message.
 */
const CLOSED_BOOKING_PAYMENT_REFUSAL: Record<'cancelled' | 'completed', string> = {
  cancelled: "This booking has been cancelled, so we haven't taken a payment.",
  completed: "This booking has already finished, so we haven't taken a payment.",
}

const PAID_AFTER_CLOSE_MESSAGE =
  "Your payment went through, but this booking had already closed. We've told the team, and they'll be in touch about refunding it."

function getPayPalOrderAmount(order: any): number | null {
  const raw = order?.purchase_units?.[0]?.amount?.value
  const amount = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN
  return Number.isFinite(amount) ? amount : null
}

function getPayPalOrderCurrency(order: any): string | null {
  const raw = order?.purchase_units?.[0]?.amount?.currency_code
  return typeof raw === 'string' && raw.trim() ? raw.trim().toUpperCase() : null
}

function getPayPalOrderApproveUrl(order: any): string | null {
  const links = Array.isArray(order?.links) ? order.links : []
  const link = links.find((candidate: any) => candidate?.rel === 'payer-action')
    || links.find((candidate: any) => candidate?.rel === 'approve')
  return typeof link?.href === 'string' && link.href.trim() ? link.href : null
}

function payPalOrderBelongsToBooking(order: any, bookingId: string): boolean {
  const purchaseUnit = order?.purchase_units?.[0]
  return purchaseUnit?.reference_id === bookingId
    && purchaseUnit?.custom_id === `pb-deposit-${bookingId}`
}

function isReusablePayPalOrder(order: any): boolean {
  return ['CREATED', 'PAYER_ACTION_REQUIRED', 'APPROVED'].includes(order?.status)
    && getPayPalOrderApproveUrl(order) !== null
}

function paymentOrderRequestId(bookingId: string, updatedAt: string | null | undefined): string {
  const generation = updatedAt?.replace(/[^0-9]/g, '').slice(0, 17) || 'initial'
  return `pb-deposit-portal-${bookingId}-${generation}`
}

/**
 * Create a fresh PayPal deposit order from the signed booking portal link.
 * This lets customers recover from an expired PayPal approval URL without staff
 * manually resending the email.
 */
export async function createDepositPaymentOrderByToken(
  portalToken: string
): Promise<{ success?: boolean; approveUrl?: string; error?: string }> {
  const refusal = readOnlyRefusal('privateHire', 'guest')
  if (refusal) return { error: refusal }
  const bookingId = await verifyPortalAccess(portalToken).catch(() => null)
  if (!bookingId) {
    return { error: 'Invalid booking link' }
  }

  const admin = createAdminClient()
  const { data: booking, error: fetchError } = await admin
    .from('private_bookings')
    .select('id, deposit_amount, deposit_paid_date, paypal_deposit_order_id, status, event_date, event_type, updated_at')
    .eq('id', bookingId)
    .maybeSingle()

  if (fetchError) {
    logger.error('Portal PayPal order: failed to load booking', {
      error: fetchError,
      metadata: { bookingId },
    })
    return { error: 'Unable to load booking details' }
  }

  if (!booking) {
    return { error: 'Booking not found' }
  }

  if (booking.status === 'cancelled' || booking.status === 'completed') {
    return { error: 'This booking can no longer accept a deposit payment' }
  }

  if (booking.deposit_paid_date) {
    return { error: 'Deposit has already been paid' }
  }

  const depositAmount = Number(booking.deposit_amount ?? 0)
  if (depositAmount <= 0) {
    return { error: 'No deposit is required for this booking' }
  }

  // Reuse a live order. This is important for email security scanners and
  // customers with several tabs open: creating a new order must not invalidate
  // the valid link they already have.
  if (booking.paypal_deposit_order_id) {
    try {
      const existingOrder = await getPayPalOrder(booking.paypal_deposit_order_id)
      const existingAmount = getPayPalOrderAmount(existingOrder)
      const existingCurrency = getPayPalOrderCurrency(existingOrder)
      const approveUrl = getPayPalOrderApproveUrl(existingOrder)

      if (
        isReusablePayPalOrder(existingOrder)
        && payPalOrderBelongsToBooking(existingOrder, bookingId)
        && existingAmount !== null
        && paypalAmountsMatch(existingAmount, depositAmount)
        && existingCurrency === PAYPAL_DEFAULT_CURRENCY
        && approveUrl
      ) {
        return { success: true, approveUrl }
      }
    } catch (error) {
      logger.warn('Portal PayPal order: existing order could not be reused', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { bookingId, orderId: booking.paypal_deposit_order_id },
      })
    }
  }

  try {
    const portalUrl = `${getAppUrl()}/booking-portal/${portalToken}`
    const result = await createSimplePayPalOrder({
      customId: `pb-deposit-${bookingId}`,
      reference: bookingId,
      description: `Deposit for ${booking.event_type || 'Private Booking'} on ${booking.event_date}`,
      amount: depositAmount,
      returnUrl: `${portalUrl}?payment_pending=1`,
      cancelUrl: portalUrl,
      currency: PAYPAL_DEFAULT_CURRENCY,
      brandName: 'The Anchor',
      // Requests that raced from the same booking version get the same PayPal
      // idempotency key and therefore the same order.
      requestId: paymentOrderRequestId(bookingId, booking.updated_at),
    })

    const { data: updatedBooking, error: updateError } = await admin
      .from('private_bookings')
      .update({
        paypal_deposit_order_id: result.orderId,
        updated_at: new Date().toISOString(),
      })
      .eq('id', bookingId)
      .is('deposit_paid_date', null)
      .select('id')
      .maybeSingle()

    if (updateError || !updatedBooking) {
      logger.error('Portal PayPal order: failed to persist order ID', {
        error: updateError ?? new Error('Portal PayPal order update affected no rows'),
        metadata: { bookingId, orderId: result.orderId },
      })
      return { error: 'Unable to prepare your payment link. Please contact us.' }
    }

    const { error: auditError } = await writePrivateBookingAudit(admin, {
      operationType: 'paypal_deposit_order_created_via_portal',
      bookingId,
      additionalInfo: {
        order_id: result.orderId,
        source: 'booking_portal',
      },
    })

    if (auditError) {
      logger.error('Portal PayPal order: failed to write audit log', {
        error: auditError,
        metadata: { bookingId, orderId: result.orderId },
      })
    }

    return { success: true, approveUrl: result.approveUrl }
  } catch (error) {
    logger.error('Portal PayPal order: failed to create PayPal order', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId },
    })
    return { error: 'Unable to create a fresh payment link. Please contact us.' }
  }
}

/**
 * Capture a PayPal deposit payment using the booking portal token as authorisation.
 * This is the customer-facing equivalent of captureDepositPayment — no staff auth required.
 * The HMAC-signed portal token proves the caller has a valid link for this booking.
 */
export async function captureDepositPaymentByToken(
  portalToken: string,
  paypalOrderId: string
): Promise<{
  success?: boolean
  error?: string
  /**
   * True only when the booking is confirmed now. A paid deposit can leave it a draft while staff
   * finish their checks, and the page must not tell the guest it is confirmed then (review BK-005).
   */
  bookingConfirmed?: boolean
}> {
  // Verify the portal token — this IS the authorisation
  const refusal = readOnlyRefusal('privateHire', 'guest')
  if (refusal) return { error: refusal }
  const bookingId = await verifyPortalAccess(portalToken).catch(() => null)
  if (!bookingId) {
    return { error: 'Invalid booking link' }
  }

  if (!paypalOrderId || typeof paypalOrderId !== 'string') {
    return { error: 'Missing payment reference' }
  }

  const admin = createAdminClient()

  const { data: booking, error: fetchError } = await admin
    .from('private_bookings')
    .select('id, deposit_amount, deposit_paid_date, paypal_deposit_order_id, status')
    .eq('id', bookingId)
    .maybeSingle()

  if (fetchError) {
    logger.error('Portal capture: failed to load booking', {
      error: fetchError,
      metadata: { bookingId }
    })
    return { error: 'Unable to load booking details' }
  }

  if (!booking) {
    return { error: 'Booking not found' }
  }

  // A cancelled or finished booking takes no deposit (BK-063). The guest may still have the
  // PayPal checkout or the emailed link open, so this is checked before PayPal is asked to take
  // anything: refusing afterwards left their money in PayPal with nothing on the booking.
  if (booking.status === 'cancelled' || booking.status === 'completed') {
    return { error: CLOSED_BOOKING_PAYMENT_REFUSAL[booking.status as 'cancelled' | 'completed'] }
  }

  // Already paid — idempotent success
  if (booking.deposit_paid_date) {
    return { success: true, bookingConfirmed: booking.status === 'confirmed' }
  }

  const expectedAmount = Number(booking.deposit_amount ?? 0)
  if (expectedAmount <= 0) {
    return { error: 'No deposit is required for this booking' }
  }

  const captureKey = `private-booking-deposit-capture:${bookingId}`
  const captureHash = computeIdempotencyRequestHash({ bookingId, action: 'capture_deposit' })
  let captureClaimed = false
  let paymentCaptured = false
  const pendingConfirmationResponse = {
    error: 'Your payment has been received and is being confirmed. Please wait a moment before trying again.',
  }

  try {
    const order = await getPayPalOrder(paypalOrderId)
    const orderAmount = getPayPalOrderAmount(order)
    const orderCurrency = getPayPalOrderCurrency(order)

    // A newer order may have been stored after an email scanner or another tab
    // opened the portal. Accept the returned order only when PayPal itself says
    // it belongs to this exact booking.
    if (!payPalOrderBelongsToBooking(order, bookingId)) {
      logger.error('Portal capture: order does not belong to booking', {
        metadata: { bookingId, expected: booking.paypal_deposit_order_id, received: paypalOrderId }
      })
      return { error: 'Payment reference does not match this booking' }
    }

    if (
      orderAmount === null ||
      !paypalAmountsMatch(orderAmount, expectedAmount) ||
      orderCurrency !== PAYPAL_DEFAULT_CURRENCY
    ) {
      logger.error('Portal capture: order amount mismatch before capture', {
        metadata: { bookingId, paypalOrderId, orderAmount, orderCurrency, expectedAmount, expectedCurrency: PAYPAL_DEFAULT_CURRENCY }
      })
      return { error: 'Payment amount does not match the expected deposit. Please contact us.' }
    }

    const claim = await claimIdempotencyKey(admin, captureKey, captureHash)
    if (claim.state === 'in_progress') {
      return { error: 'Your payment is already being confirmed. Please wait a moment.' }
    }
    if (claim.state === 'conflict') {
      return { error: 'We could not safely confirm this payment. Please contact us for assistance.' }
    }
    if (claim.state === 'replay') {
      const replay = claim.response as { success?: boolean; error?: string; bookingConfirmed?: boolean } | null
      return replay?.success
        ? { success: true, bookingConfirmed: replay.bookingConfirmed === true }
        : { error: replay?.error || pendingConfirmationResponse.error }
    }
    captureClaimed = true

    let captureResult: Awaited<ReturnType<typeof capturePayPalPayment>>
    try {
      captureResult = await capturePayPalPayment(paypalOrderId, PAYPAL_DEFAULT_CURRENCY)
    } catch (captureError) {
      // Already captured (a double submit, or a retry after a dropped connection): the money is in
      // PayPal, so carry on with the order's completed capture instead of telling a paid guest it
      // failed.
      const recovered = isPayPalOrderAlreadyCapturedError(captureError)
        ? await readAlreadyCapturedOrder(paypalOrderId)
        : null
      if (!recovered) throw captureError
      captureResult = recovered
    }
    paymentCaptured = true

    // From this point onward PayPal has taken the money. Persist that fact before
    // local finalisation so another valid order cannot be captured if this
    // invocation is interrupted.
    try {
      await persistIdempotencyResponse(
        admin,
        captureKey,
        captureHash,
        pendingConfirmationResponse,
      )
    } catch (persistError) {
      logger.error('Portal capture: failed to persist captured-payment state', {
        error: persistError instanceof Error ? persistError : new Error(String(persistError)),
        metadata: { bookingId, paypalOrderId },
      })
    }

    // BK-019: only a COMPLETED capture records the deposit. A PENDING one stays "being
    // confirmed" (the claim above already replays that answer) until the PAYMENT.CAPTURE.COMPLETED
    // webhook records it. A refused one took no money.
    const captureOutcome = payPalCaptureOutcome(captureResult.captureStatus)
    if (captureOutcome !== 'completed') {
      logger.error('Portal capture: PayPal did not complete the deposit capture', {
        error: new Error(`private_deposit_capture_${captureOutcome}`),
        metadata: { bookingId, paypalOrderId, captureId: captureResult.transactionId, captureStatus: captureResult.captureStatus, reason: captureResult.captureStatusReason },
      })
      const { error: auditError } = await writePrivateBookingAudit(admin, {
        operationType: captureOutcome === 'pending' ? 'paypal_deposit_capture_pending_via_portal' : 'paypal_deposit_capture_declined_via_portal',
        bookingId,
        additionalInfo: {
          capture_id: captureResult.transactionId,
          order_id: paypalOrderId,
          capture_status: captureResult.captureStatus,
          capture_status_reason: captureResult.captureStatusReason,
        },
      })
      if (auditError) {
        logger.error('Portal capture: failed to write unfinished capture audit log', {
          error: auditError,
          metadata: { bookingId, captureId: captureResult.transactionId },
        })
      }
      if (captureOutcome === 'pending') return pendingConfirmationResponse
      const declined = { error: 'We could not safely confirm this payment. Please contact us for assistance.' }
      try {
        await persistIdempotencyResponse(admin, captureKey, captureHash, declined)
      } catch (persistError) {
        logger.error('Portal capture: failed to persist declined capture response', {
          error: persistError instanceof Error ? persistError : new Error(String(persistError)),
          metadata: { bookingId, paypalOrderId },
        })
      }
      return declined
    }

    // Validate captured amount matches expected deposit
    const capturedAmount = parseFloat(captureResult.amount)
    if (!paypalAmountsMatch(capturedAmount, expectedAmount)) {
      logger.error('Portal capture: amount mismatch', {
        metadata: { bookingId, paypalOrderId, capturedAmount, expectedAmount }
      })
      return pendingConfirmationResponse
    }

    const finalizeResult = await finalizeDepositPayment({
      bookingId,
      amount: capturedAmount,
      method: 'paypal',
      paypalCaptureId: captureResult.transactionId,
    }, admin)

    // PayPal took an amount the booking does not owe: a manager has been told, and the guest is
    // told their payment is being checked rather than confirmed.
    if (finalizeResult.needsReview) {
      return pendingConfirmationResponse
    }

    // Staff cancelled the booking while PayPal was taking the money. It is recorded on the booking
    // and a manager has been told; the guest is told the truth rather than "confirmed".
    if (finalizeResult.paidAfterClose) {
      const closed = { error: PAID_AFTER_CLOSE_MESSAGE }
      try {
        await persistIdempotencyResponse(admin, captureKey, captureHash, closed)
      } catch (persistError) {
        logger.error('Portal capture: failed to persist paid-after-close response', {
          error: persistError instanceof Error ? persistError : new Error(String(persistError)),
          metadata: { bookingId, paypalOrderId },
        })
      }
      return closed
    }

    // Audit log
    if (!finalizeResult.alreadyRecorded) {
      const { error: auditError } = await writePrivateBookingAudit(admin, {
        operationType: 'paypal_deposit_captured_via_portal',
        bookingId,
        additionalInfo: {
          capture_id: captureResult.transactionId,
          order_id: paypalOrderId,
          amount: captureResult.amount,
          currency: captureResult.currency,
        }
      })

      if (auditError) {
        logger.error('Portal capture: failed to write audit log', {
          error: auditError,
          metadata: { bookingId, captureId: captureResult.transactionId },
        })
      }
    }

    logger.info('Portal capture: deposit recorded successfully', {
      metadata: { bookingId, captureId: captureResult.transactionId }
    })

    // Confirmed now only if it already was, or this payment confirmed it. When the payment was
    // recorded by someone else first the booking's state is not known here, so it is not claimed.
    const bookingConfirmed = finalizeResult.alreadyRecorded
      ? booking.status === 'confirmed'
      : booking.status === 'confirmed' || finalizeResult.confirmationBlocked !== true

    try {
      await persistIdempotencyResponse(admin, captureKey, captureHash, { success: true, bookingConfirmed })
    } catch (persistError) {
      logger.error('Portal capture: failed to persist successful capture response', {
        error: persistError instanceof Error ? persistError : new Error(String(persistError)),
        metadata: { bookingId, paypalOrderId },
      })
    }
    return { success: true, bookingConfirmed }
  } catch (error) {
    if (captureClaimed && !paymentCaptured) {
      try {
        await releaseIdempotencyClaim(admin, captureKey, captureHash)
      } catch (releaseError) {
        logger.error('Portal capture: failed to release capture claim', {
          error: releaseError instanceof Error ? releaseError : new Error(String(releaseError)),
          metadata: { bookingId, paypalOrderId },
        })
      }
    }

    logger.error('Portal capture: PayPal capture failed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId, paypalOrderId }
    })
    return paymentCaptured
      ? pendingConfirmationResponse
      : { error: 'We could not process your payment. Please contact us for assistance.' }
  }
}
