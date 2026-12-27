import { NextRequest, NextResponse } from 'next/server'

import { createErrorResponse, withApiAuth } from '@/lib/api/auth'
import { shiftIsoDate, toLocalIsoDate } from '@/lib/dateUtils'
import { logger } from '@/lib/logger'
import { createAdminClient } from '@/lib/supabase/admin'
import { isLostBooking, sumCovers } from '@/lib/table-bookings/boh-counting'
import { loadBohSummary } from '@/lib/table-bookings/boh-list'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type TomorrowSummary = { date: string; bookings: number; covers: number }

/**
 * Tomorrow's counts, read and counted exactly as today's are. Never rejects: if the read fails, is
 * cut off or throws, the answer is null (never zeros), so today's figures still go out.
 */
async function loadTomorrow(today: string): Promise<TomorrowSummary | null> {
  const date = shiftIsoDate(today, 1)
  try {
    // Guarded because the summary read falls back to today when it is given no usable date.
    if (!date) throw new Error(`No day after ${today}`)
    const result = await loadBohSummary(createAdminClient(), { view: 'day', date })
    if (!result.ok) throw new Error(result.error)
    if (result.data.truncated) throw new Error('The read was cut off')

    const counted = result.data.bookings.filter((booking) => !isLostBooking(booking))
    return { date, bookings: counted.length, covers: sumCovers(counted) }
  } catch (error) {
    logger.error("[widget/bookings-today] could not load tomorrow's bookings", {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { date },
    })
    return null
  }
}

/**
 * Today's table bookings for the owner's Mac desktop widget: how many, how many covers, and each
 * one's time and party size, plus tomorrow's two counts. It carries no personal data, and must stay
 * that way: no name, phone, email, note, id, reference or table.
 *
 * Read and counted as the BOH day view reads and counts "Table covers". A failed or cut-off read of
 * today is an error, never zeros. A failed or cut-off read of tomorrow makes `tomorrow` null.
 */
export async function GET(request: NextRequest) {
  return withApiAuth(
    async () => {
      const now = new Date()
      const date = toLocalIsoDate(now)
      const [result, tomorrow] = await Promise.all([
        loadBohSummary(createAdminClient(), { view: 'day', date }),
        loadTomorrow(date),
      ])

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
          tomorrow,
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
