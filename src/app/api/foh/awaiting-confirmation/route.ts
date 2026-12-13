import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireFohPermission } from '@/lib/foh/api-auth'
import { logger } from '@/lib/logger'
import {
  CONFIRM_BY_PHONE_REFUSAL_MESSAGES,
  confirmBookingByPhone,
  listAwaitingConfirmation,
  markConfirmationCallMade,
} from '@/lib/table-bookings/awaiting-confirmation'

/**
 * Guests asked the day before to confirm their table who have not answered, for today and
 * tomorrow (BK-094). GET needs table_bookings view; recording a call needs edit.
 */

const BookingIdSchema = z.string().uuid()
// Absent means "rung them" (the original behaviour); 'confirmed_by_phone' sets the booking confirmed.
const OutcomeSchema = z.enum(['rung', 'confirmed_by_phone']).default('rung')

export async function GET() {
  const auth = await requireFohPermission('view')
  if (!auth.ok) return auth.response

  try {
    const items = await listAwaitingConfirmation(auth.supabase)
    return NextResponse.json({ success: true, data: items })
  } catch (error) {
    logger.error('Could not list guests who have not confirmed their table', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return NextResponse.json({ error: 'Could not load the guests to call' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireFohPermission('edit')
  if (!auth.ok) return auth.response

  const body = await request.json().catch(() => null)
  const parsed = BookingIdSchema.safeParse(body && typeof body === 'object' ? (body as Record<string, unknown>).booking_id : null)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid booking ID' }, { status: 400 })
  }

  const outcome = OutcomeSchema.safeParse(
    body && typeof body === 'object' && (body as Record<string, unknown>).outcome !== undefined
      ? (body as Record<string, unknown>).outcome
      : undefined
  )
  if (!outcome.success) {
    return NextResponse.json({ error: 'Invalid outcome' }, { status: 400 })
  }

  if (outcome.data === 'confirmed_by_phone') {
    try {
      const result = await confirmBookingByPhone(auth.supabase, { bookingId: parsed.data, userId: auth.userId })
      if (!result.ok) {
        return NextResponse.json(
          { error: CONFIRM_BY_PHONE_REFUSAL_MESSAGES[result.reason] },
          { status: result.reason === 'not_found' ? 404 : 409 }
        )
      }
      return NextResponse.json({ success: true })
    } catch (error) {
      logger.error('Could not record a phone confirmation', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { bookingId: parsed.data },
      })
      return NextResponse.json({ error: 'That was not saved. Try again.' }, { status: 500 })
    }
  }

  try {
    await markConfirmationCallMade(auth.supabase, { bookingId: parsed.data, userId: auth.userId })
    return NextResponse.json({ success: true })
  } catch (error) {
    logger.error('Could not record a call to a guest who had not confirmed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId: parsed.data },
    })
    return NextResponse.json({ error: 'That was not saved. Try again.' }, { status: 500 })
  }
}
