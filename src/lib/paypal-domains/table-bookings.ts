import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { logAuditEvent } from '@/app/actions/audit'
import { alertStaffToCaptureOnClosedBooking } from '@/lib/paypal-money-alerts'
import { alertMoneyNeedsAPerson, formatPounds } from '@/lib/money-alerts'
import {
  getPayPalDepositCaptureBlockReason,
  parsePayPalAmountGbp,
} from '@/lib/table-bookings/paypal-deposit'
import { settleDepositOnClosedBooking } from '@/lib/table-bookings/late-deposit'
import {
  recordTableDepositCapture,
  TABLE_DEPOSIT_ORDER_BOOKING_COLUMNS,
  type TableDepositOrderBooking,
} from '@/lib/table-bookings/paypal-deposit-reconcile'

/**
 * Table booking deposit handlers for the single PayPal webhook.
 */

type WebhookBooking = TableDepositOrderBooking & { hold_expires_at: string | null }

/**
 * PAYMENT.CAPTURE.COMPLETED for a table deposit. Records it through the same checks as the browser
 * capture and the sweeps (recordTableDepositCapture): this booking's, in pounds, for what the
 * booking owes, and onto a table that is still free. It used to record whatever amount PayPal
 * named (bookings review, 19 December 2026).
 *
 * `routedBookingId` is the router's key: the booking named by custom_id, or found by order id.
 */
export async function handleDepositCaptureCompleted(
  supabase: ReturnType<typeof createAdminClient>,
  event: any, // PayPal webhook event payload is not typed in this project
  routedBookingId?: string | null,
) {
  const resource = event.resource
  const captureId: string = resource.id ?? ''
  // PayPal includes the originating order ID in supplementary_data
  const orderId: string =
    resource.supplementary_data?.related_ids?.order_id ?? ''

  if (!captureId) {
    throw new Error('Table-bookings capture webhook missing captureId (resource.id)')
  }

  if (!orderId) {
    throw new Error(
      'Table-bookings capture webhook missing orderId (resource.supplementary_data.related_ids.order_id)',
    )
  }

  const columns = TABLE_DEPOSIT_ORDER_BOOKING_COLUMNS
  const { data: byOrder, error: fetchError } = await supabase
    .from('table_bookings')
    .select(columns)
    .eq('paypal_deposit_order_id', orderId)
    .maybeSingle()

  if (fetchError) {
    throw new Error(`Failed to look up table booking for deposit webhook: ${fetchError.message}`)
  }

  const booking = byOrder as unknown as WebhookBooking | null
  const amountGbp = parsePayPalAmountGbp(resource.amount?.value ?? null)

  if (!booking) {
    // Not found by its order: the booking's stored order was replaced or cleared, or the money
    // belongs to nothing we know. Either way PayPal has money a person must place; acknowledging
    // it silently is how it used to go missing.
    let routed: WebhookBooking | null = null
    if (routedBookingId) {
      const { data, error } = await supabase
        .from('table_bookings')
        .select(columns)
        .eq('id', routedBookingId)
        .maybeSingle()
      if (error) throw new Error(`Failed to look up table booking for deposit webhook: ${error.message}`)
      routed = data as unknown as WebhookBooking | null
    }
    if (routed?.paypal_deposit_capture_id === captureId) return

    logger.error('Table booking not found for PayPal deposit webhook', {
      metadata: { orderId, captureId, eventId: event.id, routedBookingId: routedBookingId ?? null },
    })
    await alertMoneyNeedsAPerson(supabase, {
      domain: 'table_bookings',
      bookingId: routed?.id ?? routedBookingId ?? `order:${orderId}`,
      kind: 'capture_booking_not_found',
      title: `A PayPal deposit${amountGbp !== null ? ` of ${formatPounds(amountGbp)}` : ''} matches no booking's order`,
      summary: routed
        ? 'PayPal took a deposit on an order that is no longer the one stored on this table booking, so nothing was recorded. Check the booking against PayPal: record it by hand, or refund it.'
        : 'PayPal took a table deposit on an order no booking holds, so nothing was recorded. Find the booking in PayPal and record it by hand, or refund it.',
      context: {
        Booking: routed?.booking_reference ?? routedBookingId ?? null,
        'PayPal order': orderId,
        'PayPal capture': captureId,
      },
    })
    return
  }

  if (booking.paypal_deposit_capture_id) {
    if (booking.paypal_deposit_capture_id !== captureId) {
      // A second capture on a booking already paid: money taken twice.
      await alertMoneyNeedsAPerson(supabase, {
        domain: 'table_bookings',
        bookingId: booking.id,
        kind: 'second_capture',
        title: 'A table deposit was paid twice',
        summary: `PayPal took a second deposit${amountGbp !== null ? ` of ${formatPounds(amountGbp)}` : ''} on this table booking, which already has one recorded. Refund the second payment in PayPal.`,
        context: { Booking: booking.booking_reference ?? booking.id, 'PayPal order': orderId, 'PayPal capture': captureId, 'Recorded capture': booking.paypal_deposit_capture_id },
      })
      return
    }
    // Already processed (e.g. browser capture succeeded before webhook arrived)
    logger.info('Table booking deposit already captured; ignoring webhook', {
      metadata: { bookingId: booking.id, captureId, orderId },
    })
    return
  }

  const blockReason = getPayPalDepositCaptureBlockReason(booking)

  /*
   * The booking was cancelled (or had finished) before the money landed (BK-047, owner decision
   * D19). Record it on the booking, which stays closed, and refund a cancelled booking in full.
   */
  const closedCurrency = typeof resource.amount?.currency_code === 'string' ? resource.amount.currency_code.toUpperCase() : null
  if (blockReason === 'booking_closed' && amountGbp !== null && closedCurrency === 'GBP') {
    const settled = await settleDepositOnClosedBooking(supabase, {
      bookingId: booking.id,
      captureId,
      orderId,
      amountGbp,
      capturedAtIso: typeof resource.create_time === 'string' ? resource.create_time : null,
      source: 'webhook',
    })
    if (settled.outcome === 'record_failed') {
      // Let PayPal retry: the booking could not be updated, and the sweep will try again too.
      throw new Error('Could not record a deposit paid on a closed table booking')
    }
    return
  }

  // A lapsed hold goes to the shared recording step, which confirms it only while its tables are
  // still free. Anything else that cannot take payment is a person's job.
  if (blockReason && blockReason !== 'hold_expired') {
    logger.error('Table booking deposit webhook ignored because booking is no longer payable', {
      metadata: { bookingId: booking.id, orderId, captureId, eventId: event.id, blockReason },
    })
    await logAuditEvent({
      operation_type: 'payment.webhook_capture_blocked',
      resource_type: 'table_booking',
      resource_id: booking.id,
      operation_status: 'failure',
      additional_info: {
        capture_id: captureId,
        order_id: orderId,
        event_id: event.id,
        source: 'webhook',
        reason: blockReason,
        amount: resource.amount?.value ?? null,
        action_needed:
          'PayPal took this deposit after the booking stopped taking payment. Refund it in PayPal, or record it on the booking if the guest is still coming',
      },
    })
    // The money is in PayPal with nothing on the booking, so the cancellation refund cannot find
    // it. A log line and an audit row reached nobody (BK-010): tell staff.
    await alertStaffToCaptureOnClosedBooking(supabase, {
      domain: 'table_bookings',
      key: booking.id,
      eventId: event.id,
      eventType: event.event_type,
      captureId,
      orderId,
      amountGbp,
      blockReason,
    })
    return
  }

  const outcome = await recordTableDepositCapture(supabase, booking, {
    id: captureId,
    orderId,
    customId: typeof resource.custom_id === 'string' ? resource.custom_id : null,
    currency: typeof resource.amount?.currency_code === 'string' ? resource.amount.currency_code : null,
    amountValue: resource.amount?.value ?? null,
    // When PayPal took the money, not when this webhook arrived.
    createTime: typeof resource.create_time === 'string' ? resource.create_time : null,
  }, { source: 'webhook', requireCustomId: false })

  if (outcome.outcome === 'needs_attention' && outcome.retryable) {
    // The write failed: let PayPal deliver it again. The manager has been told once already.
    throw new Error('Failed to update table booking for deposit webhook')
  }
  if (outcome.outcome === 'closed_booking' && outcome.settled.outcome === 'record_failed') {
    throw new Error('Could not record a deposit paid on a closed table booking')
  }
}

/**
 * PayPal refused a deposit capture. Handled the way private bookings handle theirs: release the
 * dead order so create-order issues a fresh one rather than handing the guest back an order PayPal
 * has already refused, and leave a trail. Nothing else changes: the booking keeps its status and
 * hold (the deposit-timeout cron still owns what happens when the hold runs out), and no message
 * goes to the guest.
 *
 * Only the order the denial names is ever cleared, and only while no capture is recorded. A
 * denial can arrive days late, by when a replacement order may be live or the deposit paid;
 * clearing by booking id alone would wipe that. A denial naming no order is left for a person.
 * The audit rows are written directly and throw on failure, so the webhook never reports a
 * denial it did not record.
 */
export async function handleDepositCaptureDenied(
  supabase: ReturnType<typeof createAdminClient>,
  event: any, // PayPal webhook event payload is not typed in this project
  bookingId: string,
) {
  const resource = event?.resource ?? {}
  const deniedOrderId = typeof resource?.supplementary_data?.related_ids?.order_id === 'string'
    ? resource.supplementary_data.related_ids.order_id.trim()
    : ''
  const reason = resource?.status_details?.reason ?? 'DENIED'

  if (!deniedOrderId) {
    logger.error('Table booking deposit denial carried no order id; not clearing any order', {
      metadata: { bookingId, eventId: event?.id },
    })

    const { error: unresolvedAuditError } = await supabase.from('audit_logs').insert({
      operation_type: 'payment.capture_denied_unresolved',
      resource_type: 'table_booking',
      resource_id: bookingId,
      operation_status: 'failure',
      additional_info: {
        event_id: event?.id,
        capture_id: resource?.id ?? null,
        source: 'webhook',
        reason,
        action_needed:
          'PayPal denied a deposit capture but named no order. Check the booking against PayPal by hand.',
      },
    })

    if (unresolvedAuditError) {
      throw new Error(`Failed to write table booking unresolved denial audit log: ${unresolvedAuditError.message}`)
    }
    return
  }

  const { data: cleared, error: updateError } = await (supabase
    .from('table_bookings') as any)
    .update({
      paypal_deposit_order_id: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', bookingId)
    .eq('paypal_deposit_order_id', deniedOrderId) // Never clear a replacement order
    .is('paypal_deposit_capture_id', null) // Never touch a booking whose deposit is recorded
    .select('id')

  if (updateError) {
    throw new Error(`Failed to clear denied PayPal order on table booking: ${updateError.message}`)
  }

  const clearedCount = Array.isArray(cleared) ? cleared.length : 0
  if (clearedCount === 0) {
    logger.info('Table booking denial left the current order alone', {
      metadata: { bookingId, deniedOrderId, eventId: event?.id },
    })
  }

  const { error: auditError } = await supabase.from('audit_logs').insert({
    operation_type: 'payment.capture_denied',
    resource_type: 'table_booking',
    resource_id: bookingId,
    operation_status: 'failure',
    additional_info: {
      event_id: event?.id,
      capture_id: resource?.id ?? null,
      order_id: deniedOrderId,
      cleared: clearedCount > 0,
      source: 'webhook',
      reason,
    },
  })

  if (auditError) {
    throw new Error(`Failed to write table booking deposit denied audit log: ${auditError.message}`)
  }
}
