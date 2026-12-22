import { NextRequest, NextResponse } from 'next/server'
import { requireFohPermission, tableBookingsManagerCheck } from '@/lib/foh/api-auth'
import { ChristmasCourseValidationError, readChristmasDeadline } from '@/lib/events/staff-seat-updates'
import { readStaffPartyLimit } from '@/lib/table-bookings/party-limit'

/**
 * The course tiers recorded on a booking, for the party-size dialogs.
 *
 * `can_set` is true for a Christmas booking that has no tiers yet (one taken by staff before
 * BK-057), so the dialog can offer to record them once. `seat_names` gives each recorded seat's
 * guest name, if the booker gave one, so staff can pick who is leaving (BK-054). `deadline` says
 * where the date stands against its pre-order deadline, and `can_change_late` whether this user may
 * change the party after it (a manager, D21), and on a Christmas booking `staff_max_party` the most
 * guests staff may book (christmas_staff_max_party, 60, A3), so the dialog offers that many seats.
 * The party-size routes and the database still decide what is accepted.
 */
export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const auth = await requireFohPermission('view')
  if (!auth.ok) return auth.response
  const { id } = await context.params
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Invalid booking' }, { status: 400 })
  const { data, error } = await auth.supabase.from('table_bookings')
    .select('christmas_course_counts, booking_type, booking_date, booking_period_answer')
    .eq('id', id).maybeSingle()
  if (error || !data) return NextResponse.json({ error: 'Could not load course choices' }, { status: 404 })
  const courseCounts: number[] | null = data.christmas_course_counts ?? null
  const isChristmas = data.booking_type === 'christmas' || Boolean(courseCounts)

  // The seat names, the staff limit and the deadline do not depend on each other, so they are read
  // together (review of 19 December 2026).
  const [coversResult, staffMaxParty, deadlineResult] = await Promise.all([
    courseCounts
      ? auth.supabase.from('booking_preorder_covers').select('ordinal, guest_name').eq('table_booking_id', id)
      : Promise.resolve(null),
    // Never throws: an unreadable setting answers the default the booking functions use.
    isChristmas ? readStaffPartyLimit(auth.supabase, { christmas: true }) : Promise.resolve(null),
    isChristmas
      ? readChristmasDeadline(auth.supabase, data.booking_date).then(
          (value) => ({ ok: true as const, value }),
          (deadlineError: unknown) => ({ ok: false as const, deadlineError }),
        )
      : Promise.resolve({ ok: true as const, value: 'none' as const }),
  ])

  let seatNames: Array<string | null> = []
  if (courseCounts && coversResult) {
    if (coversResult.error) return NextResponse.json({ error: 'Could not load course choices' }, { status: 500 })
    const names = new Map((coversResult.data ?? []).map((cover) => [cover.ordinal, cover.guest_name?.trim() || null]))
    seatNames = courseCounts.map((_, index) => names.get(index + 1) ?? null)
  }

  if (!deadlineResult.ok) {
    if (deadlineResult.deadlineError instanceof ChristmasCourseValidationError) {
      return NextResponse.json({ error: deadlineResult.deadlineError.message }, { status: 500 })
    }
    throw deadlineResult.deadlineError
  }
  const deadline: 'open' | 'closed' | 'none' = deadlineResult.value
  const canChangeLate = isChristmas && deadline === 'closed' ? await tableBookingsManagerCheck(auth)() : false

  return NextResponse.json({
    course_counts: courseCounts,
    can_set: !courseCounts && data.booking_type === 'christmas' && data.booking_period_answer === true,
    seat_names: seatNames,
    deadline,
    can_change_late: canChangeLate,
    ...(staffMaxParty === null ? {} : { staff_max_party: staffMaxParty }),
  })
}
