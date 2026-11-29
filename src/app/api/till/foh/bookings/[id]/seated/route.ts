// The till seats a party even when its required deposit is unpaid, and flags it in
// `depositUnpaid` (owner, 29 November 2026). Otherwise the same as /api/foh/bookings/{id}/seated,
// as the shared FOH login (src/lib/till/foh-route.ts).
import type { NextRequest } from 'next/server'
import { seatBooking } from '@/lib/foh/seat-booking'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const POST = tillFoh((request: NextRequest, context: { params: Promise<{ id: string }> }) =>
  seatBooking(request, context, { allowUnpaidDeposit: true, source: 'till' })
)
