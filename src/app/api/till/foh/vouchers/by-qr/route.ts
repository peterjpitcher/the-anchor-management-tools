// GET /api/till/foh/vouchers/by-qr?code=ANV1-<32 hex> (A14): the till's exact lookup of one voucher
// by the QR code printed on its card. The code is random and is not the voucher number, so it cannot
// be made from a guessed number. The answer is the same item the number lookup gives, plus the
// voucher type's till rules. Opened by the `till:foh` scope through tillFoh and run as the shared FOH
// login, like every other till voucher route.
import { NextRequest, NextResponse } from 'next/server'
import { requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { createRateLimiter } from '@/lib/rate-limit'
import { parseQrPayload } from '@/lib/vouchers/qr'
import { tillFoh } from '@/lib/till/foh-route'
import { LOOKUP_SELECT, toLookupItems, validationError, type LookupRow } from '@/app/api/foh/vouchers/shared'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const qrLookupLimiter = createRateLimiter({
  name: 'till-voucher-by-qr',
  windowMs: 60 * 1000,
  max: 120,
  message: 'Too many voucher lookups. Please wait a moment and try again.',
})

async function byQr(request: NextRequest): Promise<NextResponse> {
  const rateLimitResponse = await qrLookupLimiter(request)
  if (rateLimitResponse) {
    return rateLimitResponse
  }

  const auth = await requireFohVoucherPermission('view')
  if (!auth.ok) {
    return auth.response
  }

  const code = parseQrPayload(request.nextUrl.searchParams.get('code') ?? '')
  if (!code) {
    return validationError('That is not a voucher QR code.')
  }

  const { data, error } = await auth.supabase
    .from('vouchers')
    .select(LOOKUP_SELECT)
    .eq('qr_code', code)
    .maybeSingle()

  if (error) {
    return NextResponse.json({ error: 'Failed to look up vouchers' }, { status: 500 })
  }
  if (!data) {
    return NextResponse.json(
      { success: false, errorCode: 'NOT_FOUND', currentStatus: null, message: 'No voucher found with that number' },
      { status: 404 }
    )
  }

  const items = await toLookupItems(auth.supabase, [data as unknown as LookupRow])
  if (!items) {
    return NextResponse.json({ error: 'Failed to look up vouchers' }, { status: 500 })
  }

  return NextResponse.json({ success: true, data: items })
}

export const GET = tillFoh(byQr)
