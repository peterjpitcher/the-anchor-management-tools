import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { logAuditEvent } from '@/app/actions/audit'
import { logger } from '@/lib/logger'

/**
 * Pinning a booking to its tables.
 *
 * A pinned booking is never moved by anything automatic (a later release lets the system shuffle
 * unpinned future bookings to make room). Staff pin one by moving it by hand, or by choosing its
 * table when they make it, and can clear the pin with "Let the system move this booking".
 *
 * Moving the booking by hand keeps the pin. The guarantee is against the system moving someone
 * silently, not against staff changing their mind.
 */

export const PinBodySchema = z.object({
  pinned: z.boolean(),
})

/**
 * Pins the booking after a staff move. Called only from the staff move-table routes, never from
 * move_table_booking_assignments_v05 itself: that function is also used by the system (time
 * changes, party-size right-sizing, event seat edits) and those moves must not pin.
 *
 * The move has already happened by the time this runs, so a failure here is logged loudly and
 * reported to the caller rather than undoing the move.
 */
export async function pinAfterStaffMove(
  supabase: SupabaseClient<any, 'public', any>,
  bookingId: string
): Promise<{ pinned: boolean }> {
  const { data, error } = await supabase
    .from('table_bookings')
    .update({ table_pinned: true })
    .eq('id', bookingId)
    .eq('is_outside_seating', false)
    .select('id')

  if (error || !data || data.length === 0) {
    logger.error('Staff table move succeeded but the booking could not be pinned', {
      error: error ? new Error(error.message) : new Error('No indoor booking row matched'),
      metadata: { bookingId },
    })
    return { pinned: false }
  }
  return { pinned: true }
}

type PinAuth = { supabase: SupabaseClient<any, 'public', any>; userId: string }

/** The shared body of the FOH and till pin routes: validate, check, write, audit. */
export async function changeTablePin(
  auth: PinAuth,
  bookingId: string,
  body: unknown,
  surface: 'foh'
): Promise<NextResponse> {
  const parsed = PinBodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'pinned must be true or false' }, { status: 400 })
  }
  const pinned = parsed.data.pinned

  try {
    const { data: booking, error: readError } = await auth.supabase
      .from('table_bookings')
      .select('id, status, is_outside_seating, table_pinned')
      .eq('id', bookingId)
      .maybeSingle()

    if (readError || !booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
    }

    if (pinned && booking.is_outside_seating) {
      return NextResponse.json(
        { error: 'Outside bookings hold no table, so there is nothing to lock.' },
        { status: 409 }
      )
    }

    if (pinned && ['cancelled', 'no_show'].includes(String(booking.status))) {
      return NextResponse.json(
        { error: 'Cannot lock the table for this booking status' },
        { status: 409 }
      )
    }

    if (pinned) {
      const { count } = await auth.supabase
        .from('booking_table_assignments')
        .select('id', { count: 'exact', head: true })
        .eq('table_booking_id', bookingId)

      if (!count) {
        return NextResponse.json(
          { error: 'This booking has no table yet, so there is nothing to lock.' },
          { status: 409 }
        )
      }
    }

    const { error: updateError } = await auth.supabase
      .from('table_bookings')
      .update({ table_pinned: pinned })
      .eq('id', bookingId)

    if (updateError) throw updateError

    await logAuditEvent({
      user_id: auth.userId,
      operation_type: pinned ? 'pin_table' : 'unpin_table',
      resource_type: 'table_booking',
      resource_id: bookingId,
      operation_status: 'success',
      old_values: { table_pinned: booking.table_pinned === true },
      new_values: { table_pinned: pinned },
      additional_info: { surface },
    })

    // `booking` is the snapshot the FOH panel patches in at once (readSnapshot in useFohBookingActions).
    return NextResponse.json({
      success: true,
      data: { booking_id: bookingId, pinned },
      booking: { id: bookingId, table_pinned: pinned },
    })
  } catch (error) {
    logger.error('Failed to change table pin', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId },
    })
    return NextResponse.json({ error: 'Could not change the table lock' }, { status: 500 })
  }
}
