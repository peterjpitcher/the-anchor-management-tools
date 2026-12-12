import { NextRequest, NextResponse } from 'next/server'
import { requireFohPermission } from '@/lib/foh/api-auth'
import { getTableBookingForFoh } from '@/lib/foh/bookings'
import { buildStaffStatusTransitionPlan, seatedPartyProblem } from '@/lib/table-bookings/staff-status-actions'
import { expireStripeCheckoutSession, isStripeConfigured } from '@/lib/payments/stripe'
import { refundAndNotifyOnCancel } from '@/lib/table-bookings/cancel-notify'
import { toDepositRefundOutcome, type DepositRefundOutcome } from '@/lib/table-bookings/deposit-refund-outcome'
import { resolveStaffCancellation, staffCancellationAuditInfo } from '@/lib/table-bookings/staff-cancellation-auth'
import { logAuditEvent } from '@/app/actions/audit'
import { eventLinkedTableBookingResponse, isEventLinkedTableBooking } from '@/lib/table-bookings/event-link'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireFohPermission('edit')
  if (!auth.ok) {
    return auth.response
  }

  const { id } = await context.params
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: 'Invalid booking ID' }, { status: 400 })
  }

  // Who is cancelling decides the refund (BK-046): the guest's own terms, or in full when the pub
  // cancels. A body-less request (a screen loaded before this change) keeps the guest's terms.
  const body = await request.json().catch(() => ({}))
  const cancellation = await resolveStaffCancellation(body, auth.userId)
  if (!cancellation.ok) {
    return cancellation.response
  }

  const booking = await getTableBookingForFoh(auth.supabase, id)

  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
  }

  // The table half of an event booking is cancelled from the event, with its ticket (BK-074).
  if (isEventLinkedTableBooking(booking)) {
    return eventLinkedTableBookingResponse()
  }

  // A party at its table is marked left first (owner decision, 12 December 2026). Checked before
  // the payment session is expired, so a refused cancel leaves everything as it was.
  const seatedProblem = seatedPartyProblem('cancelled', booking)
  if (seatedProblem) {
    return NextResponse.json({ error: seatedProblem }, { status: 409 })
  }

  // Expire any pending Stripe checkout session to prevent the guest completing
  // payment after cancellation (orphaned charge risk).
  const isPendingPayment =
    booking.status === 'pending_payment' || booking.payment_status === 'pending'
  if (isPendingPayment && isStripeConfigured()) {
    try {
      const { data: pendingPayment } = await auth.supabase.from('payments')
        .select('stripe_checkout_session_id')
        .eq('table_booking_id', id)
        .eq('charge_type', 'table_deposit')
        .eq('status', 'pending')
        .not('stripe_checkout_session_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      const sessionId = (pendingPayment as any)?.stripe_checkout_session_id
      if (sessionId) {
        await expireStripeCheckoutSession(sessionId)
      }
    } catch (stripeErr) {
      // Log but do not block the cancellation
      console.error('[foh-cancel] Failed to expire Stripe checkout session:', stripeErr)
    }
  }

  const nowIso = new Date().toISOString()
  const transition = buildStaffStatusTransitionPlan({
    action: 'cancelled',
    booking,
    nowIso,
    cancelledBy: 'staff'
  })

  if (!transition.ok) {
    const { data: currentBooking } = await auth.supabase.from('table_bookings')
      .select('id, status, seated_at, left_at, no_show_at, cancelled_at, updated_at')
      .eq('id', id)
      .maybeSingle()
    return NextResponse.json(
      { error: transition.error, booking: currentBooking ?? null },
      { status: transition.status }
    )
  }

  const { data, error } = await auth.supabase.from('table_bookings')
    .update({
      // paypal_deposit_order_id is deliberately KEPT. It is the only pointer to the PayPal
      // order, and the reconciliation cron needs it to find a capture that was taken but
      // never recorded. The deposit-timeout cron learned this already; the cancel paths
      // were the siblings that never got the same fix.
      ...transition.plan.update,
      hold_expires_at: null,
      cancellation_reason: cancellation.cancellationReason,
    })
    .eq('id', id)
    .eq('status', booking.status)
    .select('id, status, seated_at, left_at, no_show_at, cancelled_at, updated_at')
    .maybeSingle()

  if (error) {
    return NextResponse.json({ error: 'Failed to cancel booking' }, { status: 500 })
  }
  if (!data) {
    const { data: currentBooking } = await auth.supabase.from('table_bookings')
      .select('id, status, seated_at, left_at, no_show_at, cancelled_at, updated_at')
      .eq('id', id)
      .maybeSingle()
    return NextResponse.json(
      { error: 'Booking changed before this update could be applied', booking: currentBooking ?? null },
      { status: currentBooking ? 409 : 404 }
    )
  }

  // What reached the guest, so the screen can say when the guest was not reached. Null only when
  // the notice itself could not be attempted.
  let guestNotification: Awaited<ReturnType<typeof refundAndNotifyOnCancel>>['notification'] = null
  // What happened to the deposit, for the person who cancelled (BK-114).
  let depositRefund: DepositRefundOutcome | null = null
  if (booking.booking_date && booking.customer_id) {
    const cancelOutcome = await refundAndNotifyOnCancel(auth.supabase, {
      bookingId: booking.id,
      bookingReference: booking.booking_reference || booking.id,
      bookingDate: booking.booking_date,
      customerId: booking.customer_id,
      source: 'foh_cancel',
      terms: cancellation.terms,
      staffCancel: true,
    })
    guestNotification = cancelOutcome?.notification ?? null
    depositRefund = toDepositRefundOutcome(cancelOutcome?.refundResult)
  }

  // Staff status changes are auditable mutations. These FOH routes cancel bookings,
  // free tables and trigger refunds, and none of them recorded who did it.
  await logAuditEvent({
    user_id: auth.userId,
    operation_type: 'table_booking.cancelled',
    resource_type: 'table_booking',
    resource_id: id,
    operation_status: 'success',
    additional_info: { source: 'foh', ...staffCancellationAuditInfo(cancellation.choice) },
  }).catch(() => {})

  return NextResponse.json({
    success: true,
    booking: data,
    data,
    ...(guestNotification ? { guest_notification: guestNotification } : {}),
    ...(depositRefund ? { deposit_refund: depositRefund } : {}),
  })
}
