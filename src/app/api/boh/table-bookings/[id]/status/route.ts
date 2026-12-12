import { NextRequest, NextResponse } from 'next/server'
import { logger } from '@/lib/logger'
import { z } from 'zod'
import { requireBohTableBookingPermission } from '@/lib/foh/api-auth'
import { refundAndNotifyOnCancel } from '@/lib/table-bookings/cancel-notify'
import { toDepositRefundOutcome, type DepositRefundOutcome } from '@/lib/table-bookings/deposit-refund-outcome'
import { resolveStaffCancellation, staffCancellationAuditInfo } from '@/lib/table-bookings/staff-cancellation-auth'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
import {
  getTableBookingForFoh,
  hasUnpaidRequiredDeposit
} from '@/lib/foh/bookings'
import {
  buildStaffStatusTransitionPlan,
  leftBeforeArrivalProblem,
  seatedPartyProblem,
  shortenAssignmentsOnLeave,
  type StaffStatusAction
} from '@/lib/table-bookings/staff-status-actions'
import { logAuditEvent } from '@/app/actions/audit'
import { checkNoShowCanComeBack } from '@/lib/table-bookings/reinstate-check'
import { eventLinkedTableBookingResponse, isEventLinkedTableBooking } from '@/lib/table-bookings/event-link'

// Passthrough: a cancel also carries who is cancelling and any manager refund amount (BK-046),
// which resolveStaffCancellation reads and checks.
const UpdateStatusSchema = z.object({
  action: z.enum(['seated', 'left', 'no_show', 'cancelled', 'confirmed', 'completed'])
}).passthrough()

const ACTION_ERROR_MESSAGE: Record<StaffStatusAction, string> = {
  seated: 'Failed to mark booking as seated',
  left: 'Failed to mark booking as left',
  no_show: 'Failed to mark no-show',
  cancelled: 'Failed to cancel booking',
  confirmed: 'Failed to mark booking as confirmed',
  completed: 'Failed to mark booking as completed',
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireBohTableBookingPermission('edit')
  if (!auth.ok) {
    return auth.response
  }

  const { id } = await context.params
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: 'Invalid booking ID' }, { status: 400 })
  }
  const booking = await getTableBookingForFoh(auth.supabase, id)

  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = UpdateStatusSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: parsed.error.issues[0]?.message || 'Invalid status action',
        issues: parsed.error.issues
      },
      { status: 400 }
    )
  }

  const action = parsed.data.action
  const nowIso = new Date().toISOString()

  // Cancelling or no-showing the table half of an event booking would leave its paid ticket live
  // with no seat; both are done from the event (BK-074). Seating and leaving stay here.
  if ((action === 'cancelled' || action === 'no_show') && isEventLinkedTableBooking(booking)) {
    return eventLinkedTableBookingResponse()
  }

  // A party at its table is marked left first (owner decision, 12 December 2026). Before anything
  // changes, so nothing is refunded, texted or freed.
  const seatedProblem = seatedPartyProblem(action, booking)
  if (seatedProblem) {
    return NextResponse.json({ error: seatedProblem }, { status: 409 })
  }

  // Who is cancelling decides the refund (BK-046). Read before anything changes, so a refund amount
  // from someone who may not choose one is refused with the booking untouched.
  let cancellation: Extract<Awaited<ReturnType<typeof resolveStaffCancellation>>, { ok: true }> | null = null
  if (action === 'cancelled') {
    const resolved = await resolveStaffCancellation(body, auth.userId)
    if (!resolved.ok) {
      return resolved.response
    }
    cancellation = resolved
  }
  const blockUnpaidRequiredDeposit = hasUnpaidRequiredDeposit(booking)

  if ((action === 'seated' || action === 'confirmed') && blockUnpaidRequiredDeposit) {
    return NextResponse.json(
      {
        error:
          // A manager can settle it from the booking now (BK-045).
          action === 'seated'
            ? 'Booking cannot be seated until the required deposit is paid. A manager can record it as taken at the bar, or waive it, from the booking.'
            : 'Booking cannot be confirmed until the required deposit is paid. A manager can record it as taken at the bar, or waive it, from the booking.'
      },
      { status: 409 }
    )
  }

  // Putting a no-show back checks its table is still free and its deposit still held (BK-048).
  if ((action === 'seated' || action === 'confirmed') && booking.status === 'no_show') {
    const problem = await checkNoShowCanComeBack(auth.supabase, booking)
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 409 })
    }
  }

  if (action === 'left' || action === 'completed') {
    // Before anything is freed: a booking that has not started cannot have left.
    const tooEarly = leftBeforeArrivalProblem(booking, nowIso)
    if (tooEarly) {
      return NextResponse.json({ error: tooEarly }, { status: 409 })
    }
  }

  if (action === 'left') {
    // Only ever shortens, and never blocks the left mark: a party must not stay 'seated' because
    // its table times could not be tidied (BK-093).
    const { error: assignmentError } = await shortenAssignmentsOnLeave(auth.supabase, id, nowIso)
    if (assignmentError) {
      logger.error('Could not shorten table assignments when marking a booking as left', {
        error: new Error(String((assignmentError as { message?: unknown })?.message ?? assignmentError)),
        metadata: { bookingId: id },
      })
    }
  }

  const transition = buildStaffStatusTransitionPlan({
    action,
    booking,
    nowIso,
    cancelledBy: 'staff',
    noShowMarkedBy: auth.userId
  })

  if (!transition.ok) {
    return NextResponse.json({ error: transition.error }, { status: transition.status })
  }

  const { data: updatedRow, error: updateError } = await auth.supabase.from('table_bookings')
    .update(action === 'cancelled'
      ? {
          // paypal_deposit_order_id is deliberately KEPT: it is the only pointer to the
          // PayPal order, and the reconciliation cron needs it to find a capture that was
          // taken but never recorded.
          ...transition.plan.update,
          hold_expires_at: null,
          ...(cancellation ? { cancellation_reason: cancellation.cancellationReason } : {}),
        }
      : transition.plan.update)
    .eq('id', id)
    .eq('status', booking.status)
    .select(transition.plan.select)
    .maybeSingle()

  if (updateError) {
    return NextResponse.json({ error: ACTION_ERROR_MESSAGE[action] }, { status: 500 })
  }
  if (!updatedRow) {
    const { data: currentBooking } = await auth.supabase.from('table_bookings')
      .select('id, status, seated_at, left_at, no_show_at, cancelled_at, updated_at')
      .eq('id', id)
      .maybeSingle()
    return NextResponse.json(
      { error: 'Booking changed before this update could be applied', booking: currentBooking ?? null },
      { status: currentBooking ? 409 : 404 }
    )
  }

  // Tiered deposit refund + cancellation SMS when staff cancel a booking (never fail the status change)
  // guestNotification says what reached the guest; null only when the notice could not be attempted.
  let guestNotification: Awaited<ReturnType<typeof refundAndNotifyOnCancel>>['notification'] = null
  // What happened to the deposit, for the person who cancelled (BK-114).
  let depositRefund: DepositRefundOutcome | null = null
  if (action === 'cancelled' && booking.booking_date && booking.customer_id) {
    const cancelOutcome = await refundAndNotifyOnCancel(auth.supabase, {
      bookingId: booking.id,
      bookingReference: booking.booking_reference || booking.id,
      bookingDate: booking.booking_date,
      customerId: booking.customer_id,
      source: 'boh_status_cancel',
      terms: cancellation?.terms,
      staffCancel: true,
    })
    guestNotification = cancelOutcome?.notification ?? null
    depositRefund = toDepositRefundOutcome(cancelOutcome?.refundResult)
  }

  // Audit log the status transition (fire-and-forget)
  logAuditEvent({
    user_id: auth.userId,
    operation_type: 'update',
    resource_type: 'table_booking',
    resource_id: id,
    operation_status: 'success',
    additional_info: {
      status_from: booking.status,
      status_to: action === 'seated' ? booking.status : action,
      action,
      ...(cancellation ? staffCancellationAuditInfo(cancellation.choice) : {}),
    }
  }).catch(() => {})

  if (action !== 'no_show') {
    return NextResponse.json({
      success: true,
      data: updatedRow,
      ...(guestNotification ? { guest_notification: guestNotification } : {}),
      ...(depositRefund ? { deposit_refund: depositRefund } : {}),
    })
  }

  return NextResponse.json({
    success: true,
    data: {
      booking_id: booking.id,
      status: 'no_show',
      no_show_marked_at: nowIso,
      charge_request_id: null,
      suggested_amount: 0,
      charge_amount: 0,
      cap_applied: false
    }
  })
}
