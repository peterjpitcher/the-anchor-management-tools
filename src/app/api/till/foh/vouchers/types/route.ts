// GET /api/till/foh/vouchers/types (A19): the voucher types the till may make and print on the receipt
// printer: active, not emailed-only, with a short line, by sort order. Opened by the `till:foh` scope
// through tillFoh and run as the shared FOH login, like every other till voucher route. No FOH iPad twin.
import { NextResponse } from 'next/server'
import { requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { decodeHtmlEntities } from '@/lib/vouchers/html-text'
import { prizeFromCopy } from '@/lib/vouchers/slip'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function types(): Promise<NextResponse> {
  const auth = await requireFohVoucherPermission('view')
  if (!auth.ok) {
    return auth.response
  }

  const { data, error } = await auth.supabase
    .from('voucher_types')
    .select('id, cover_title, copy, slip_text, alcohol, requires_booking, sort_order')
    .eq('active', true)
    .eq('digital_only', false)
    .not('slip_text', 'is', null)
    .order('sort_order', { ascending: true })

  if (error) {
    return NextResponse.json({ success: false, message: 'Failed to load the voucher types' }, { status: 500 })
  }

  const items = (data ?? []).flatMap((row) => {
    const prize = prizeFromCopy(row.copy)
    const slipText = row.slip_text ? decodeHtmlEntities(row.slip_text).trim() : ''
    // A type with no prize words or no short line cannot be drawn on paper, so it is not offered.
    if (!prize || !slipText) return []
    return [
      {
        id: row.id,
        title: decodeHtmlEntities(row.cover_title).trim(),
        prize,
        slipText,
        alcohol: row.alcohol,
        requiresBooking: row.requires_booking,
      },
    ]
  })

  return NextResponse.json({ success: true, data: items })
}

export const GET = tillFoh(types)
