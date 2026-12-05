import { NextRequest, NextResponse } from 'next/server'
import { requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { createRateLimiter } from '@/lib/rate-limit'
import { LOOKUP_MIN_CHARS, LOOKUP_MAX_RESULTS } from '@/lib/vouchers/constants'
import { normaliseVoucherNumberInput } from '@/lib/vouchers/numbering'
import { validationError, LOOKUP_SELECT, toLookupItems, type LookupRow } from '../shared'

// Light protection for the shared kiosk account (spec section 4, F32).
const lookupLimiter = createRateLimiter({
  name: 'foh-voucher-lookup',
  windowMs: 60 * 1000,
  max: 120,
  message: 'Too many voucher lookups. Please wait a moment and try again.'
})

export async function GET(request: NextRequest) {
  const rateLimitResponse = await lookupLimiter(request)
  if (rateLimitResponse) {
    return rateLimitResponse
  }

  const auth = await requireFohVoucherPermission('view')
  if (!auth.ok) {
    return auth.response
  }

  const rawQuery = request.nextUrl.searchParams.get('q') ?? ''
  // Normalise scanner/typed input (F50), then keep only characters that can appear
  // in a canonical number so the ilike pattern is safe.
  const normalised = normaliseVoucherNumberInput(rawQuery).replace(/[^A-Z0-9-]/g, '')

  if (normalised.length < LOOKUP_MIN_CHARS) {
    return validationError(`Type at least ${LOOKUP_MIN_CHARS} characters of the voucher number`)
  }

  const { data, error } = await auth.supabase
    .from('vouchers')
    .select(LOOKUP_SELECT)
    .ilike('voucher_number', `%${normalised}%`)
    .order('voucher_number', { ascending: true })
    .limit(LOOKUP_MAX_RESULTS)

  if (error) {
    return NextResponse.json({ error: 'Failed to look up vouchers' }, { status: 500 })
  }

  const items = await toLookupItems(auth.supabase, (data ?? []) as unknown as LookupRow[])
  if (!items) {
    return NextResponse.json({ error: 'Failed to look up vouchers' }, { status: 500 })
  }

  return NextResponse.json({ success: true, data: items })
}
