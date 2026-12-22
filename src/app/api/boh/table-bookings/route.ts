import { NextRequest, NextResponse } from 'next/server'
import { getLondonDateIso, requireBohTableBookingPermission } from '@/lib/foh/api-auth'
import {
  isIsoDate,
  loadBohBookingsList,
  loadBohSummary,
  normalizeBohViewMode,
} from '@/lib/table-bookings/boh-list'

export async function GET(request: NextRequest) {
  const auth = await requireBohTableBookingPermission('view')
  if (!auth.ok) {
    return auth.response
  }

  const view = normalizeBohViewMode(request.nextUrl.searchParams.get('view'))
  const dateParam = request.nextUrl.searchParams.get('date')
  const date = dateParam && isIsoDate(dateParam) ? dateParam : getLondonDateIso()

  // The previous period feeds only the five comparison figures, so it is the slim summary.
  const result = request.nextUrl.searchParams.get('summary') === '1'
    ? await loadBohSummary(auth.supabase, { view, date })
    : await loadBohBookingsList(auth.supabase, { view, date })

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 500 })
  }

  return NextResponse.json({ success: true, data: result.data })
}
