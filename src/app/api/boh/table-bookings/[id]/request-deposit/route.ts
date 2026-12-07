import { NextRequest, NextResponse } from 'next/server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { getAppUrl } from '@/lib/env'
import { requireBohTableBookingPermission } from '@/lib/foh/api-auth'
import { requestDepositFromExistingBooking } from '@/lib/table-bookings/request-deposit-existing-booking'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const RequestDepositSchema = z.object({
  reason: z.string().trim().min(3, 'Say why the deposit is being asked for now').max(500),
})

/**
 * Asks a confirmed booking that was taken before the group deposit applied to a party its size to
 * pay that deposit now, and sends the guest ONE request by email first (owner decision, 7 December
 * 2026). The booking stays confirmed with the deposit owed; nothing cancels it. Managers only, as
 * for every other deposit decision made after booking (D18). See request-deposit-existing-booking.ts.
 *
 * Body: { "reason": "Owner asked: taken while the deposit started at 15" }
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const auth = await requireBohTableBookingPermission('manage')
  if (!auth.ok) return auth.response

  const { id } = await context.params
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: 'Invalid booking ID' }, { status: 400 })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = RequestDepositSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || 'Say why the deposit is being asked for now' },
      { status: 400 }
    )
  }

  const result = await requestDepositFromExistingBooking(auth.supabase, {
    bookingId: id,
    userId: auth.userId,
    reason: parsed.data.reason,
    appBaseUrl: getAppUrl(),
  })

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status })
  }

  revalidatePath(`/table-bookings/${id}`)
  return NextResponse.json({
    success: true,
    data: {
      state: 'deposit_required',
      stillConfirmed: true,
      bookingReference: result.bookingReference,
      partySize: result.partySize,
      depositAmount: result.depositAmount,
      depositUrl: result.depositUrl,
      linkExpiresAt: result.linkExpiresAt,
      notification: result.notification,
      warning: result.warning,
    },
  })
}
