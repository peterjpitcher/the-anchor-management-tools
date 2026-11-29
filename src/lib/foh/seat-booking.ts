// Seating a table booking, shared by /api/foh/bookings/{id}/seated and the till's copy.
import { NextRequest, NextResponse } from 'next/server'
import { requireFohPermission } from '@/lib/foh/api-auth'
import { getTableBookingForFoh, hasUnpaidRequiredDeposit } from '@/lib/foh/bookings'
import { buildStaffStatusTransitionPlan } from '@/lib/table-bookings/staff-status-actions'
import { logAuditEvent } from '@/app/actions/audit'
import { checkNoShowCanComeBack } from '@/lib/table-bookings/reinstate-check'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SeatBookingOptions {
  /**
   * The till seats a party whose required deposit is unpaid, and says so in `depositUnpaid` so
   * staff check with a manager (owner, 29 November 2026: "An unpaid deposit shouldn't stop people
   * sitting down, but it should flag it"). The FOH iPad still refuses with 409.
   */
  allowUnpaidDeposit: boolean
  /** Written on the audit entry. */
  source: 'foh' | 'till'
}

/** Marks a table booking seated: the FOH route and the till route share this. */
export async function seatBooking(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
  options: SeatBookingOptions
): Promise<NextResponse> {
  const auth = await requireFohPermission('edit')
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

  const depositUnpaid = hasUnpaidRequiredDeposit(booking)
  if (depositUnpaid && !options.allowUnpaidDeposit) {
    const { data: currentBooking } = await auth.supabase.from('table_bookings')
      .select('id, status, seated_at, left_at, no_show_at, cancelled_at, updated_at')
      .eq('id', id)
      .maybeSingle()
    return NextResponse.json(
      {
        error: 'Booking cannot be seated until the required deposit is paid. A manager can record it as taken at the bar, or waive it, from the booking.',
        booking: currentBooking ?? null
      },
      { status: 409 }
    )
  }

  // Seating a no-show puts it back: its table must still be free and its deposit held (BK-048).
  if (booking.status === 'no_show') {
    const problem = await checkNoShowCanComeBack(auth.supabase, booking)
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 409 })
    }
  }

  const nowIso = new Date().toISOString()
  const transition = buildStaffStatusTransitionPlan({
    action: 'seated',
    booking,
    nowIso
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
    .update(transition.plan.update)
    .eq('id', id)
    .eq('status', booking.status)
    .select('id, status, seated_at, left_at, no_show_at, cancelled_at, updated_at')
    .maybeSingle()

  if (error) {
    return NextResponse.json({ error: 'Failed to mark booking as seated' }, { status: 500 })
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

  // Staff status changes are auditable mutations. These FOH routes cancel bookings,
  // free tables and trigger refunds, and none of them recorded who did it.
  await logAuditEvent({
    user_id: auth.userId,
    operation_type: 'table_booking.seated',
    resource_type: 'table_booking',
    resource_id: id,
    operation_status: 'success',
    additional_info: { source: options.source, ...(depositUnpaid ? { deposit_unpaid: true } : {}) },
  }).catch(() => {})

  // A first seating can be undone from the floor (back to not arrived). Seating a no-show or a
  // party that had left again is a correction in itself and carries no undo.
  const undo = !booking.seated_at && !booking.left_at && booking.status !== 'no_show'
    ? { action: 'seated' as const, stamp: nowIso }
    : null

  return NextResponse.json({ success: true, booking: data, data, undo, depositUnpaid })
}
