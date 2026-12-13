import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireFohPermission } from '@/lib/foh/api-auth'
import { logger } from '@/lib/logger'

/**
 * The current status of named table bookings, for the till. Its schedule read drops cancelled and
 * no-show bookings, so when a booking disappears the till asks here why. Only the columns the
 * till needs are read: no guest name, phone number or other customer data.
 */
const BookingStatusBodySchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
})

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await requireFohPermission('view')
  if (!auth.ok) {
    return auth.response as NextResponse
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = BookingStatusBodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'ids must be 1 to 200 booking ids' }, { status: 400 })
  }

  const { data, error } = await auth.supabase
    .from('table_bookings')
    .select('id, status, booking_date, booking_time, cancelled_at')
    .in('id', parsed.data.ids)

  if (error) {
    logger.error('FOH booking status could not be read', {
      error: new Error(error.message),
      metadata: { idCount: parsed.data.ids.length },
    })
    return NextResponse.json({ error: 'Failed to load booking status' }, { status: 500 })
  }

  const bookings = (data ?? []).map((row) => ({
    id: row.id,
    status: row.status,
    booking_date: row.booking_date,
    booking_time: row.booking_time,
    cancelled_at: row.cancelled_at ?? null,
  }))

  return NextResponse.json({ success: true, data: { bookings } })
}
