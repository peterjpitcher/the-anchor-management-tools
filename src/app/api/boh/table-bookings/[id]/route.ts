import { NextRequest, NextResponse } from 'next/server'
import { eventLinkedTableBookingResponse, isEventLinkedTableBooking } from '@/lib/table-bookings/event-link'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { loadTradingHours, resolveTradingDayNow, serviceInstantFor } from '@/lib/business-hours/trading-day'
import { tradingWindowFor, type TradingHours } from '@/lib/business-hours/open-now'
import { toLocalIsoDate } from '@/lib/dateUtils'
import { requireBohTableBookingPermission } from '@/lib/foh/api-auth'
import { refundAndNotifyOnCancel } from '@/lib/table-bookings/cancel-notify'
import { toDepositRefundOutcome, type DepositRefundOutcome } from '@/lib/table-bookings/deposit-refund-outcome'
import { sendTableBookingRescheduledNotificationIfAllowed } from '@/lib/table-bookings/bookings'
import { resolveStaffCancellation, staffCancellationAuditInfo } from '@/lib/table-bookings/staff-cancellation-auth'
import { extractServiceWindowRuleErrorMessage } from '@/lib/table-bookings/service-window-guard'
import { seatedPartyProblem } from '@/lib/table-bookings/staff-status-actions'
import { expireStripeCheckoutSession, isStripeConfigured } from '@/lib/payments/stripe'
import { logAuditEvent } from '@/app/actions/audit'
import { checkUserPermission } from '@/app/actions/rbac'
import { logger } from '@/lib/logger'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/
const TIME_REGEX = /^\d{2}:\d{2}$/

const UpdateBookingSchema = z.object({
  booking_date: z.string().regex(DATE_REGEX, 'Enter a valid booking date'),
  booking_time: z.string().regex(TIME_REGEX, 'Enter a valid booking time'),
  duration_minutes: z.preprocess(
    (value) => (typeof value === 'string' ? Number.parseInt(value, 10) : value),
    z.number().int().min(30).max(360)
  ),
  customer_id: z.string().uuid().nullable().optional(),
  special_requirements: z.string().max(2000).nullable().optional(),
  dietary_requirements: z.array(z.string().min(1).max(100)).max(30).optional(),
  allergies: z.array(z.string().min(1).max(100)).max(30).optional(),
  celebration_type: z.string().max(100).nullable().optional(),
  internal_notes: z.string().max(4000).nullable().optional(),
  // A manager may move a booking into a time the kitchen pacing says is full (table_bookings manage).
  bypass_pacing: z.boolean().optional(),
})

// The start sits inside the date's trading day rather than being the date glued to the time: on
// a night that closes after midnight, 00:15 on New Year's Eve is 00:15 on 1 January, as the
// booking functions' hours check reads it. The booking keeps the date it was given.
function computeBookingWindow(
  bookingDate: string,
  bookingTime: string,
  durationMinutes: number,
  hours: TradingHours | null | undefined,
) {
  const start = serviceInstantFor(bookingDate, bookingTime, hours)
  if (!start) return null
  const end = new Date(start.getTime() + durationMinutes * 60 * 1000)

  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
    return null
  }

  return {
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  }
}

function isAssignmentConflict(error: { code?: string; message?: string } | null | undefined): boolean {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = typeof error?.message === 'string' ? error.message : ''
  return code === '23P01' || message.includes('table_assignment_overlap') || message.includes('table_assignment_private_blocked')
}

/** What staff are told when reschedule_table_booking_v07 refuses a move, and the status. */
function rescheduleRefusal(reason: string | undefined): { message: string; status: number } {
  switch (reason) {
    case 'seasonal_period_change':
      return {
        message:
          'That date is in a different seasonal period (such as Christmas), so the deposit terms would change. Cancel this booking and make a new one for the new date.',
        status: 409,
      }
    case 'slot_full':
      return { message: 'The kitchen is full at that time. Choose another time, or ask a manager to override pacing.', status: 409 }
    case 'table_unavailable':
      return { message: 'The current table is not available at the new date or time, and the booking is pinned to it.', status: 409 }
    case 'no_table':
      return { message: 'No table is free for this party at the new date or time.', status: 409 }
    case 'outside_full':
      return { message: 'The outside tables are full at the new date or time.', status: 409 }
    case 'cut_off':
      return { message: 'That time is after last orders for food.', status: 400 }
    case 'in_past':
      return { message: 'That time has already passed. Choose a later time.', status: 400 }
    case 'event_linked':
      return { message: 'This table is part of an event booking, so it keeps the event\'s date and time.', status: 409 }
    case 'not_editable':
      return { message: 'This booking can no longer be changed.', status: 409 }
    case 'booking_not_found':
      return { message: 'Booking not found', status: 404 }
    default:
      return { message: 'The booking could not be moved to that date and time.', status: 409 }
  }
}

/**
 * Why a reschedule is refused, or null when it may go ahead. Only a change of date or time is a
 * reschedule: a notes-only save on a booking from last week must still go through. The date must
 * not have passed (the trading day in force counts as today, so the small hours of a late night
 * still reach yesterday's service) and the time must sit inside that date's own opening hours,
 * read by date and never by weekday (review of 12 December 2026).
 */
async function rescheduleProblem(
  supabase: Parameters<typeof resolveTradingDayNow>[0],
  input: { bookingDate: string; bookingTime: string; hours: TradingHours | null | undefined; startIso: string },
): Promise<string | null> {
  const now = new Date()
  if (input.bookingDate < toLocalIsoDate(now)) {
    const tradingDay = (await resolveTradingDayNow(supabase, now)).date
    if (input.bookingDate < tradingDay) return 'That date has already passed. Choose today or a later date.'
  }

  const window = tradingWindowFor(input.bookingDate, input.hours)
  if (!window) return 'The pub is closed on that date.'
  const startMs = Date.parse(input.startIso)
  if (!Number.isFinite(startMs) || startMs < window.opensAt.getTime() || startMs >= window.closesAt.getTime()) {
    const opens = (input.hours?.opens ?? '').slice(0, 5)
    const closes = (input.hours?.closes ?? '').slice(0, 5)
    return `The pub is open ${opens} to ${closes} on that date, so ${input.bookingTime.slice(0, 5)} is outside opening hours.`
  }
  return null
}

export async function PATCH(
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

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = UpdateBookingSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: parsed.error.issues[0]?.message || 'Invalid booking details',
        issues: parsed.error.issues,
      },
      { status: 400 }
    )
  }

  const { data: existing, error: loadError } = await auth.supabase.from('table_bookings')
    .select('id, status, booking_date, booking_time, duration_minutes, start_datetime, end_datetime, customer_id, special_requirements, dietary_requirements, allergies, celebration_type, internal_notes, high_chair_count, is_outside_seating, event_booking_id')
    .eq('id', id)
    .maybeSingle()

  if (loadError) {
    return NextResponse.json({ error: 'Failed to load booking' }, { status: 500 })
  }
  if (!existing) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
  }
  if (['cancelled', 'completed', 'no_show'].includes(existing.status)) {
    return NextResponse.json(
      { error: `Booking cannot be edited because it is ${existing.status.replace('_', ' ')}` },
      { status: 409 }
    )
  }

  // The table half of an event booking keeps the event's date and time (BK-074). Notes and
  // needs may still change; moving it would split the table from its ticket.
  if (
    isEventLinkedTableBooking(existing) &&
    (existing.booking_date !== parsed.data.booking_date ||
      (existing.booking_time ?? '').slice(0, 5) !== parsed.data.booking_time.slice(0, 5))
  ) {
    return eventLinkedTableBookingResponse()
  }

  let bookingDateHours: TradingHours | null | undefined
  // The date the booking is moving off needs its own hours: the reschedule email says what the
  // booking was, and on a night that closes after midnight that start sits in the previous
  // trading day. One read covers both dates.
  let previousDateHours: TradingHours | null | undefined
  try {
    const dates = [parsed.data.booking_date]
    if (existing.booking_date && existing.booking_date !== parsed.data.booking_date) {
      dates.push(existing.booking_date)
    }
    const hoursByDate = await loadTradingHours(auth.supabase, dates)
    bookingDateHours = hoursByDate.get(parsed.data.booking_date)
    previousDateHours = existing.booking_date ? hoursByDate.get(existing.booking_date) : undefined
  } catch (hoursError) {
    logger.error('BOH booking edit: failed to load opening hours', {
      error: hoursError instanceof Error ? hoursError : new Error(String((hoursError as { message?: unknown })?.message ?? hoursError)),
      metadata: { bookingId: id, bookingDate: parsed.data.booking_date },
    })
    return NextResponse.json({ error: 'Failed to load opening hours' }, { status: 500 })
  }

  const window = computeBookingWindow(
    parsed.data.booking_date,
    parsed.data.booking_time,
    parsed.data.duration_minutes,
    bookingDateHours
  )
  if (!window) {
    return NextResponse.json({ error: 'Invalid booking window' }, { status: 400 })
  }

  // A change of date or time is a reschedule: refuse a date that has passed and a time outside that
  // date's opening hours before anything is moved. The screen sends every field, so a plain save of
  // the same date and time is never held to this.
  const isReschedule =
    existing.booking_date !== parsed.data.booking_date ||
    (existing.booking_time ?? '').slice(0, 5) !== parsed.data.booking_time.slice(0, 5)
  if (isReschedule) {
    const problem = await rescheduleProblem(auth.supabase, {
      bookingDate: parsed.data.booking_date,
      bookingTime: parsed.data.booking_time,
      hours: bookingDateHours,
      startIso: window.startIso,
    })
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 400 })
    }
  }

  const nowIso = new Date().toISOString()

  // A re-window is any change to the date, time, or duration. When it happens we
  // must re-check the high-chair cap for the new window (never block — clamp).
  const windowChanged =
    existing.booking_date !== parsed.data.booking_date ||
    existing.booking_time !== parsed.data.booking_time ||
    existing.duration_minutes !== parsed.data.duration_minutes

  const updatePayload = {
    booking_date: parsed.data.booking_date,
    booking_time: parsed.data.booking_time,
    duration_minutes: parsed.data.duration_minutes,
    start_datetime: window.startIso,
    end_datetime: window.endIso,
    // Left out means unchanged; an explicit null (or an empty list) clears the field. Spreading only
    // what was sent keeps a caller that omits a field from wiping it.
    ...(parsed.data.customer_id !== undefined ? { customer_id: parsed.data.customer_id } : {}),
    ...(parsed.data.special_requirements !== undefined ? { special_requirements: parsed.data.special_requirements } : {}),
    ...(parsed.data.dietary_requirements !== undefined ? { dietary_requirements: parsed.data.dietary_requirements } : {}),
    ...(parsed.data.allergies !== undefined ? { allergies: parsed.data.allergies } : {}),
    ...(parsed.data.celebration_type !== undefined ? { celebration_type: parsed.data.celebration_type } : {}),
    ...(parsed.data.internal_notes !== undefined ? { internal_notes: parsed.data.internal_notes } : {}),
    updated_at: nowIso,
  }

  // The table windows are rewritten only when the guest's window really moves (BK-037): the date,
  // the time or the duration. A save that changes only notes or the customer must not touch them.
  // `windowChanged` above cannot be used for this: it compares the stored '18:00:00' with the form's
  // '18:00', so it is almost always true.
  const guestWindowMoved =
    existing.booking_date !== parsed.data.booking_date ||
    (existing.booking_time ?? '').slice(0, 5) !== parsed.data.booking_time ||
    Number(existing.duration_minutes) !== parsed.data.duration_minutes

  const existingHighChairCount = Math.max(0, Number(existing.high_chair_count ?? 0))
  // Track the count that ends up persisted so the response + audit reflect the
  // re-granted (possibly clamped) value rather than the stale pre-grant figure.
  let finalHighChairCount = existingHighChairCount

  if (guestWindowMoved) {
    // One transaction for the whole move (review of 19 December 2026): the same venue lock the
    // booking functions take, kitchen pacing for the new time, the seasonal period of a new date,
    // the booking's tables kept when free and re-picked otherwise, the turnaround gap carried and
    // high chairs re-granted. Staff creation bypasses the last-orders cut-off, so this does too.
    let bypassPacing = false
    if (parsed.data.bypass_pacing === true) {
      let canManage = false
      try {
        canManage = await checkUserPermission('table_bookings', 'manage', auth.userId)
      } catch (permissionError) {
        logger.error('BOH booking edit: failed to check the manage permission for a pacing override', {
          error: permissionError instanceof Error ? permissionError : new Error(String(permissionError)),
          metadata: { bookingId: id },
        })
        return NextResponse.json({ error: 'Failed to verify permissions' }, { status: 500 })
      }
      if (!canManage) {
        return NextResponse.json({ error: 'Insufficient permissions to override kitchen pacing' }, { status: 403 })
      }
      bypassPacing = true
    }

    const { data: moveRaw, error: moveError } = await (auth.supabase as any).rpc('reschedule_table_booking_v07', {
      p_table_booking_id: id,
      p_booking_date: parsed.data.booking_date,
      p_booking_time: `${parsed.data.booking_time.slice(0, 5)}:00`,
      p_duration_minutes: parsed.data.duration_minutes,
      p_start_datetime: window.startIso,
      p_bypass_cutoff: true,
      p_bypass_pacing: bypassPacing,
      p_actor_id: auth.userId ?? null,
    })

    if (moveError) {
      // The kitchen is not serving at the new time. Staff get the guard's sentence, which says so.
      const serviceWindowMessage = extractServiceWindowRuleErrorMessage(moveError)
      if (serviceWindowMessage) {
        return NextResponse.json({ error: serviceWindowMessage }, { status: 400 })
      }
      if (isAssignmentConflict(moveError) || moveError.code === '40P01') {
        return NextResponse.json(
          { error: 'The table changed while this was being saved. Refresh and try again.' },
          { status: 409 }
        )
      }
      logger.error('BOH booking edit: reschedule_table_booking_v07 failed', {
        metadata: {
          bookingId: id,
          code: moveError.code,
          message: moveError.message,
          details: moveError.details,
          hint: moveError.hint,
        },
      })
      return NextResponse.json({ error: 'Failed to update booking' }, { status: 500 })
    }

    const move = (moveRaw ?? {}) as { state?: string; reason?: string; high_chairs_granted?: number }
    if (move.state !== 'updated') {
      const refusal = rescheduleRefusal(move.reason)
      return NextResponse.json({ error: refusal.message, reason: move.reason ?? null }, { status: refusal.status })
    }
    if (typeof move.high_chairs_granted === 'number') {
      finalHighChairCount = move.high_chairs_granted
    }
  }

  // Everything else on the form. The window fields are written here only when the window did not
  // move (they are then the values already stored); a move has already written them atomically.
  const detailsPayload = guestWindowMoved
    ? (({ booking_date, booking_time, duration_minutes, start_datetime, end_datetime, ...rest }) => rest)(updatePayload)
    : updatePayload

  const { data: updated, error: updateError } = await auth.supabase.from('table_bookings')
    .update(detailsPayload)
    .eq('id', id)
    .select('id')
    .maybeSingle()

  if (updateError) {
    // The kitchen is not serving at the new time. Staff get the guard's sentence, which says so.
    const serviceWindowMessage = extractServiceWindowRuleErrorMessage(updateError)
    if (serviceWindowMessage) {
      return NextResponse.json({ error: serviceWindowMessage }, { status: 400 })
    }
    logger.error('BOH booking edit: failed to update booking', {
      metadata: {
        bookingId: id,
        windowMoved: guestWindowMoved,
        code: updateError.code,
        message: updateError.message,
        details: updateError.details,
        hint: updateError.hint,
      },
    })
    return NextResponse.json(
      {
        error: guestWindowMoved
          ? 'The new date and time were saved, but the other changes were not. Check the booking and save them again.'
          : 'Failed to update booking',
      },
      { status: 500 }
    )
  }
  if (!updated) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
  }

  // A save that did not move the guest's window still re-checks the high-chair cap (idempotent,
  // never blocks). A move re-granted them inside reschedule_table_booking_v07.
  if (!guestWindowMoved && windowChanged && existingHighChairCount > 0) {
    const { data: granted, error: reserveError } = await (auth.supabase as any).rpc('reserve_high_chairs', {
      p_booking_id: id,
      p_requested: existingHighChairCount,
      p_start: window.startIso,
      p_end: window.endIso,
    })

    if (reserveError) {
      // Never fail the edit over a chair re-grant — log and continue (the prior count remains).
      logger.error('BOH booking edit: failed to re-grant high chairs', {
        metadata: { bookingId: id, message: reserveError.message },
      })
    } else if (typeof granted === 'number') {
      finalHighChairCount = granted
    }
  }

  await logAuditEvent({
    user_id: auth.userId,
    operation_type: 'update',
    resource_type: 'table_booking',
    resource_id: id,
    operation_status: 'success',
    old_values: existing,
    new_values: { ...updatePayload, high_chair_count: finalHighChairCount },
    additional_info: { action: 'admin_booking_edit' },
  }).catch(() => {})

  // Confirm the amended booking to the customer whenever the date or the time actually changed.
  //
  // Note: the `windowChanged` flag above compares the stored seconds-precision time ('18:00:00')
  // against the form's 'HH:MM', so it is true on almost every save. That is fine for the
  // idempotent high-chair re-grant, but it must NOT gate a customer message. This comparison is
  // normalised, so editing only notes or dietary requirements never messages the guest.
  //
  // Duration is deliberately not in it. How long the table is held is a floor decision the guest
  // never sees, and an email restating the same date, time and party size is noise that teaches
  // guests to ignore the ones that matter. The old start goes with the call so the email can say
  // what the booking was as well as what it is now. Never fails the edit: the helper swallows its
  // own errors.
  const guestVisibleWindowChanged =
    existing.booking_date !== parsed.data.booking_date ||
    (existing.booking_time ?? '').slice(0, 5) !== parsed.data.booking_time
  if (guestVisibleWindowChanged) {
    const previousWindow = existing.booking_date && existing.booking_time
      ? computeBookingWindow(
          existing.booking_date,
          (existing.booking_time ?? '').slice(0, 5),
          existing.duration_minutes ?? parsed.data.duration_minutes,
          previousDateHours
        )
      : null
    await sendTableBookingRescheduledNotificationIfAllowed(auth.supabase, {
      tableBookingId: id,
      previous: { startDateTime: previousWindow?.startIso ?? null },
    })
  }

  revalidatePath('/table-bookings')
  revalidatePath(`/table-bookings/${id}`)

  return NextResponse.json({ success: true, data: { id, high_chair_count: finalHighChairCount } })
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireBohTableBookingPermission('manage')
  if (!auth.ok) {
    return auth.response
  }

  const { id } = await context.params
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: 'Invalid booking ID' }, { status: 400 })
  }

  const { data: existing, error: loadError } = await auth.supabase.from('table_bookings')
    // The PayPal columns are selected so the delete can be guarded on them and so the audit
    // row's old_values still carries the transaction pointer. Without them the audit trail
    // for a deleted paid booking named no way to find the money again.
    .select('id, customer_id, booking_reference, booking_date, status, payment_status, cancelled_at, cancellation_reason, paypal_deposit_capture_id, paypal_deposit_order_id, deposit_amount, deposit_amount_locked, deposit_refund_status, event_booking_id, seated_at, left_at')
    .eq('id', id)
    .maybeSingle()

  if (loadError) {
    return NextResponse.json({ error: 'Failed to load booking' }, { status: 500 })
  }

  if (!existing) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
  }

  // Deleting a live table half of an event booking would leave its ticket confirmed with no seat
  // (BK-074). A table already cancelled with its event booking may still be removed.
  if (isEventLinkedTableBooking(existing) && existing.status !== 'cancelled') {
    return eventLinkedTableBookingResponse()
  }

  const nowIso = new Date().toISOString()

  if (existing.status === 'cancelled') {
    /*
     * Refuse to destroy a booking that still holds a guest's money.
     *
     * This delete cascades: payments, table_booking_payments, booking_holds, charge_requests,
     * guest_tokens, booking_audit and feedback all go with it. Combined with the refund path
     * that used to silently skip PayPal deposits, the sequence "guest pays, staff cancel,
     * staff delete" erased both the money and every trace of it, including the capture id
     * needed to refund by hand.
     *
     * Deleting is still allowed once the deposit has been returned, or where none was taken.
     */
    const depositSettled =
      existing.deposit_refund_status === 'refunded' ||
      existing.payment_status === 'refunded'
    const holdsGuestMoney =
      Boolean(existing.paypal_deposit_capture_id) ||
      existing.payment_status === 'completed' ||
      existing.payment_status === 'partial_refund'

    if (holdsGuestMoney && !depositSettled) {
      await logAuditEvent({
        user_id: auth.userId,
        operation_type: 'delete',
        resource_type: 'table_booking',
        resource_id: id,
        operation_status: 'failure',
        error_message: 'Refused: booking still holds a captured deposit',
        additional_info: {
          booking_reference: existing.booking_reference,
          payment_status: existing.payment_status,
          deposit_refund_status: existing.deposit_refund_status,
          paypal_deposit_capture_id: existing.paypal_deposit_capture_id,
        },
      })
      return NextResponse.json(
        {
          error:
            'This booking still holds a paid deposit. Refund it first, then delete. Deleting now would destroy the payment record.',
        },
        { status: 409 },
      )
    }

    const { data: deletedBooking, error: deleteError } = await auth.supabase.from('table_bookings')
      .delete()
      .eq('id', id)
      .select('id, booking_reference, status, cancelled_at, cancellation_reason')
      .maybeSingle()

    if (deleteError) {
      // The database guard (migration 20260927155048) also counts money in the older ledgers,
      // which the check above does not see.
      if (deleteError.code === '23503') {
        return NextResponse.json(
          {
            error:
              'This booking still holds a paid deposit. Refund it first, then delete. Deleting now would destroy the payment record.',
          },
          { status: 409 },
        )
      }
      return NextResponse.json({ error: 'Failed to delete booking' }, { status: 500 })
    }

    if (!deletedBooking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
    }

    await logAuditEvent({
      user_id: auth.userId,
      operation_type: 'delete',
      resource_type: 'table_booking',
      resource_id: id,
      operation_status: 'success',
      old_values: existing,
      new_values: {
        ...deletedBooking,
        hard_deleted: true,
      },
      additional_info: { action: 'boh_table_booking_hard_delete' },
    }).catch(() => {})

    return NextResponse.json({
      success: true,
      data: {
        id,
        booking_reference: deletedBooking.booking_reference || existing.booking_reference || null,
        status: deletedBooking.status || existing.status,
        deleted_at: nowIso,
        cancelled_at: deletedBooking.cancelled_at || existing.cancelled_at || nowIso,
        cancellation_reason: deletedBooking.cancellation_reason || existing.cancellation_reason || 'boh_soft_delete',
        hard_deleted: true,
        soft_deleted: false
      }
    })
  }

  const closedStatuses = ['completed', 'no_show']
  if (closedStatuses.includes(existing.status)) {
    return NextResponse.json(
      { error: `Booking cannot be deleted because it is already ${existing.status.replace('_', ' ')}` },
      { status: 409 }
    )
  }

  // Deleting a live booking cancels it, so a party at its table is marked left first (owner
  // decision, 12 December 2026). Before the payment session is expired.
  const seatedProblem = seatedPartyProblem('cancelled', existing)
  if (seatedProblem) {
    return NextResponse.json({ error: seatedProblem }, { status: 409 })
  }

  // Expire any pending Stripe checkout session to prevent the guest completing
  // payment after cancellation (orphaned charge risk).
  const isPendingPayment =
    existing.status === 'pending_payment' || existing.payment_status === 'pending'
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
      console.error('[boh-table-booking-delete] Failed to expire Stripe checkout session:', stripeErr)
    }
  }

  // Deleting a live booking cancels it, so who is cancelling decides the refund here too (BK-046).
  // A body-less request (a screen loaded before this change) keeps the guest's terms.
  const body = await request.json().catch(() => ({}))
  const cancellation = await resolveStaffCancellation(body, auth.userId)
  if (!cancellation.ok) {
    return cancellation.response
  }

  const cancellationReason = cancellation.cancellationReason
  const { data: cancelledBooking, error: cancelError } = await auth.supabase.from('table_bookings')
    .update({
      status: 'cancelled',
      cancelled_at: nowIso,
      cancelled_by: 'staff',
      cancellation_reason: cancellationReason,
      // paypal_deposit_order_id is deliberately KEPT: it is the only pointer to the PayPal
      // order, and the reconciliation cron needs it to find a capture that was taken but
      // never recorded.
      hold_expires_at: null,
      updated_at: nowIso
    })
    .eq('id', id)
    .eq('status', existing.status)
    .select('id, booking_reference, status, cancelled_at, cancellation_reason')
    .maybeSingle()

  if (cancelError) {
    return NextResponse.json({ error: 'Failed to delete booking' }, { status: 500 })
  }

  if (!cancelledBooking) {
    const { data: currentBooking } = await auth.supabase.from('table_bookings')
      .select('id, status, cancelled_at, cancellation_reason')
      .eq('id', id)
      .maybeSingle()
    return NextResponse.json(
      { error: 'Booking changed before this update could be applied', booking: currentBooking ?? null },
      { status: currentBooking ? 409 : 404 }
    )
  }

  await logAuditEvent({
    user_id: auth.userId,
    operation_type: 'update',
    resource_type: 'table_booking',
    resource_id: id,
    operation_status: 'success',
    old_values: existing,
    new_values: {
      ...cancelledBooking,
      soft_deleted: true,
    },
    additional_info: { action: 'boh_table_booking_soft_cancel', ...staffCancellationAuditInfo(cancellation.choice) },
  }).catch(() => {})

  // Tiered deposit refund + cancellation SMS (never fail the delete)
  // guestNotification says what reached the guest; null only when the notice could not be attempted.
  let guestNotification: Awaited<ReturnType<typeof refundAndNotifyOnCancel>>['notification'] = null
  // What happened to the deposit, for the person who cancelled (BK-114).
  let depositRefund: DepositRefundOutcome | null = null
  if (existing.booking_date && existing.customer_id) {
    const cancelOutcome = await refundAndNotifyOnCancel(auth.supabase, {
      bookingId: existing.id,
      bookingReference: existing.booking_reference || id,
      bookingDate: existing.booking_date,
      customerId: existing.customer_id,
      source: 'boh_soft_delete',
      terms: cancellation.terms,
      staffCancel: true,
    })
    guestNotification = cancelOutcome?.notification ?? null
    depositRefund = toDepositRefundOutcome(cancelOutcome?.refundResult)
  }

  return NextResponse.json({
    success: true,
    data: {
      id,
      booking_reference: cancelledBooking.booking_reference || existing.booking_reference || null,
      status: cancelledBooking.status || existing.status || null,
      deleted_at: nowIso,
      cancelled_at: cancelledBooking.cancelled_at || nowIso,
      cancellation_reason: cancelledBooking.cancellation_reason || cancellationReason,
      soft_deleted: true
    },
    ...(guestNotification ? { guest_notification: guestNotification } : {}),
    ...(depositRefund ? { deposit_refund: depositRefund } : {}),
  })
}
