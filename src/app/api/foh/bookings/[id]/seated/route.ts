import type { NextRequest } from 'next/server'
import { seatBooking } from '@/lib/foh/seat-booking'

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return seatBooking(request, context, { allowUnpaidDeposit: false, source: 'foh' })
}
