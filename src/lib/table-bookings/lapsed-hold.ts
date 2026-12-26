import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * A deposit hold that has run out, and whether its tables are still the guest's.
 *
 * The deposit timeout cron waits HOLD_GRACE_MS after a hold ends before cancelling, because a guest
 * already inside PayPal may still be finishing. The capture path used to refuse the instant the hold
 * passed, so that grace never let a late payer pay (bookings review, 19 December 2026). It now
 * allows a capture inside the grace, but only while the booking's tables are still free: a lapsed,
 * unpaid hold stops holding its table (`public.is_booking_live`), so someone else may have it.
 *
 * That check runs before any money is taken. Once PayPal has the money, the booking is confirmed
 * through confirmPaidLapsedHold, which rechecks and confirms in one database transaction: a paid
 * deposit must never confirm a booking onto a table that has since gone to another party.
 */

/** How long after a hold ends a guest may still pay, and before the timeout cron cancels. */
export const HOLD_GRACE_MS = 10 * 60 * 1000

const HOLD_STATUSES = new Set(['pending_payment', 'pending_card_capture'])

/** True when the booking is an unpaid hold whose hold time has passed. */
export function isLapsedHold(
  booking: { status?: string | null; hold_expires_at?: string | null; payment_status?: string | null },
  now: Date = new Date(),
): boolean {
  if (!HOLD_STATUSES.has(booking.status ?? '')) return false
  if (booking.payment_status === 'completed') return false
  if (!booking.hold_expires_at) return false
  const expiry = Date.parse(booking.hold_expires_at)
  return Number.isFinite(expiry) && expiry <= now.getTime()
}

type LivenessRow = {
  status?: string | null
  left_at?: string | null
  hold_expires_at?: string | null
  payment_status?: string | null
}

/** Mirrors public.is_booking_live (supabase/migrations/20260801000600_booking_liveness_helpers.sql). */
export function isTableBookingLive(row: LivenessRow, now: Date = new Date()): boolean {
  const status = row.status ?? ''
  if (status === 'cancelled' || status === 'no_show') return false
  if (row.left_at) return false
  return !isLapsedHold(row, now)
}

type AssignmentRow = { table_id: string; start_datetime: string; end_datetime: string }

/**
 * Are this booking's tables still free of every other live booking over its own time?
 * Answers null when it cannot tell (a read failed), which callers must treat as "not free".
 * A booking with no table assigned has nothing to collide with and answers true. An outside
 * booking (`is_outside_seating`) answers null: its garden places are counted in
 * `outside_reservations`, not tied to a table, so this cannot tell whether they have gone.
 */
export async function lapsedHoldTablesStillFree(
  supabase: SupabaseClient<any, 'public', any>,
  bookingId: string,
  now: Date = new Date(),
): Promise<boolean | null> {
  const { data: own, error: ownError } = await supabase
    .from('booking_table_assignments')
    .select('table_id, start_datetime, end_datetime')
    .eq('table_booking_id', bookingId)
  if (ownError) return null

  const { data: seating, error: seatingError } = await supabase
    .from('table_bookings')
    .select('is_outside_seating')
    .eq('id', bookingId)
    .maybeSingle()
  if (seatingError || !seating || (seating as { is_outside_seating?: boolean | null }).is_outside_seating === true) return null

  const mine = ((own ?? []) as AssignmentRow[]).filter((row) => row?.table_id && row.start_datetime && row.end_datetime)
  if (mine.length === 0) return true

  const tableIds = [...new Set(mine.map((row) => row.table_id))]
  const earliest = mine.reduce((min, row) => (row.start_datetime < min ? row.start_datetime : min), mine[0].start_datetime)
  const latest = mine.reduce((max, row) => (row.end_datetime > max ? row.end_datetime : max), mine[0].end_datetime)

  const { data: others, error: othersError } = await supabase
    .from('booking_table_assignments')
    .select(
      'table_id, start_datetime, end_datetime, table_booking_id, booking:table_bookings!booking_table_assignments_table_booking_id_fkey(status, left_at, hold_expires_at, payment_status)',
    )
    .in('table_id', tableIds)
    .neq('table_booking_id', bookingId)
    .lt('start_datetime', latest)
    .gt('end_datetime', earliest)
  if (othersError) return null

  for (const other of (others ?? []) as Array<AssignmentRow & { booking: LivenessRow | LivenessRow[] | null }>) {
    const booking = Array.isArray(other.booking) ? other.booking[0] ?? null : other.booking
    if (!booking || !isTableBookingLive(booking, now)) continue
    const clashes = mine.some(
      (row) =>
        row.table_id === other.table_id &&
        Date.parse(row.start_datetime) < Date.parse(other.end_datetime) &&
        Date.parse(row.end_datetime) > Date.parse(other.start_datetime),
    )
    if (clashes) return false
  }
  return true
}

export type ConfirmPaidLapsedHoldOutcome =
  | 'confirmed'
  | 'tables_taken'
  | 'tables_unknown'
  | 'already_recorded'
  | 'closed'
  | 'order_mismatch'
  | 'not_found'

const CONFIRM_OUTCOMES = new Set<ConfirmPaidLapsedHoldOutcome>([
  'confirmed',
  'tables_taken',
  'tables_unknown',
  'already_recorded',
  'closed',
  'order_mismatch',
  'not_found',
])

/**
 * Confirms a deposit paid on a lapsed hold only while its tables are still free, in one database
 * transaction (`public.confirm_paid_lapsed_table_hold_v01`, migration 20261226171500). The function
 * locks the booking's tables as the assignment trigger does, so no booking can take them between the
 * check and the confirmation. It also refuses (`order_mismatch`) once the booking no longer holds this
 * PayPal order, as when staff record cash or waive the deposit meanwhile. It writes nothing unless it
 * answers `confirmed`; on `tables_taken` or
 * `tables_unknown` the caller records the money for a person to review.
 */
export async function confirmPaidLapsedHold(
  supabase: SupabaseClient<any, 'public', any>,
  input: { bookingId: string; orderId: string; captureId: string; amountGbp: number; capturedAtIso?: string | null },
): Promise<{ outcome: ConfirmPaidLapsedHoldOutcome } | { outcome: null; error: string }> {
  const { data, error } = await supabase.rpc('confirm_paid_lapsed_table_hold_v01', {
    p_booking_id: input.bookingId,
    p_order_id: input.orderId,
    p_capture_id: input.captureId,
    p_amount: input.amountGbp,
    p_captured_at: input.capturedAtIso ?? null,
  })
  if (error) return { outcome: null, error: error.message }
  if (typeof data === 'string' && CONFIRM_OUTCOMES.has(data as ConfirmPaidLapsedHoldOutcome)) {
    return { outcome: data as ConfirmPaidLapsedHoldOutcome }
  }
  return { outcome: null, error: `unexpected answer ${JSON.stringify(data)}` }
}
