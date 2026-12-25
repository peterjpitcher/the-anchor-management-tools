import { NextRequest, NextResponse } from 'next/server'

import { createErrorResponse, withApiAuth } from '@/lib/api/auth'
import { toLocalIsoDate } from '@/lib/dateUtils'
import { createAdminClient } from '@/lib/supabase/admin'
import { isLostBooking, sumCovers } from '@/lib/table-bookings/boh-counting'
import { loadBohSummary } from '@/lib/table-bookings/boh-list'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Today's table bookings for the owner's Mac desktop widget: how many, how many covers, and each
 * one's time and party size. It carries no personal data, and must stay that way: no name, phone,
 * email, note, id, reference or table.
 *
 * Read and counted as the BOH day view reads and counts "Table covers". A failed or cut-off read
 * is an error, never zeros.
 */
export async function GET(request: NextRequest) {
  return withApiAuth(
    async () => {
      const now = new Date()
      const date = toLocalIsoDate(now)
      const result = await loadBohSummary(createAdminClient(), { view: 'day', date })

      if (!result.ok || result.data.truncated) {
        return createErrorResponse("Could not load today's bookings", 'DATABASE_ERROR', 500)
      }

      const counted = result.data.bookings.filter((booking) => !isLostBooking(booking))

      return NextResponse.json(
        {
          date,
          bookings: counted.length,
          covers: sumCovers(counted),
          // booking_time is already the London wall clock; the read returns it earliest first.
          list: counted.map((booking) => ({
            time: booking.booking_time.slice(0, 5),
            partySize: Math.max(0, Number(booking.party_size || 0)),
          })),
          generatedAt: now.toISOString(),
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    },
    ['read:bookings_summary'],
    request,
    { cacheMode: 'private' }
  )
}
