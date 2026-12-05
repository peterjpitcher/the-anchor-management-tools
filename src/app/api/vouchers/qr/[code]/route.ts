// GET /api/vouchers/qr/<code>[.png] (A14): the PNG of a voucher's QR code, for the voucher email
// (many email apps do not show data: images). Public, because an email reader is not signed in, so it
// holds nothing but the picture of a code the reader already has: it answers only for a code that
// exists, is rate limited, and never logs the code. The printed card embeds the QR as a data: URI instead.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createRateLimiter } from '@/lib/rate-limit'
import { qrPng } from '@/lib/vouchers/qr'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CODE_SEGMENT = /^([0-9a-f]{32})(?:\.png)?$/i

const imageLimiter = createRateLimiter({
  name: 'voucher-qr-image',
  windowMs: 60 * 1000,
  max: 60,
  message: 'Too many requests.',
})

function notFound(): NextResponse {
  return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ code: string }> }
): Promise<NextResponse> {
  const rateLimitResponse = await imageLimiter(request)
  if (rateLimitResponse) {
    return rateLimitResponse
  }

  const { code: segment } = await params
  const match = CODE_SEGMENT.exec(segment)
  if (!match) {
    return notFound()
  }
  const code = match[1].toLowerCase()

  const { data, error } = await createAdminClient()
    .from('vouchers')
    .select('id')
    .eq('qr_code', code)
    .maybeSingle()

  if (error) {
    // Never the code: the reason only.
    console.error('Voucher QR image lookup failed:', error.message)
    return new NextResponse(null, { status: 500, headers: { 'Cache-Control': 'no-store' } })
  }
  if (!data) {
    return notFound()
  }

  const png = await qrPng(code)
  return new NextResponse(new Uint8Array(png), {
    status: 200,
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'private, max-age=86400',
    },
  })
}
