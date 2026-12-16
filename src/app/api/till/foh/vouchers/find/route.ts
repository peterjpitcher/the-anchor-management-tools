// POST /api/till/foh/vouchers/find (A19): vouchers linked to a customer whose first name, last name or
// full name contains the words typed. Never matches on phone or email. Issued and in date first, then
// the rest, each newest first, ten at most, any status (the till shows why one cannot print). Opened by
// the `till:foh` scope through tillFoh. No FOH iPad twin.
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getLondonDateIso, requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { createRateLimiter } from '@/lib/rate-limit'
import { LOOKUP_MAX_RESULTS } from '@/lib/vouchers/constants'
import { tillFoh } from '@/lib/till/foh-route'
import { LOOKUP_SELECT, toLookupItems, validationError, type LookupRow } from '@/app/api/foh/vouchers/shared'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const findLimiter = createRateLimiter({
  name: 'till-voucher-find-by-name',
  windowMs: 60 * 1000,
  max: 120,
  message: 'Too many voucher lookups. Please wait a moment and try again.',
})

const FindSchema = z.object({
  name: z.string().trim().min(2, 'Type at least 2 letters of the name').max(80, 'That name is too long'),
})

// Vouchers read to find candidate customers, and vouchers read for the matches, before the order and the
// cut to ten. Big enough that a customer with many vouchers still shows the issued ones.
const CANDIDATE_VOUCHERS = 500
const VOUCHER_CANDIDATES = 200

type CandidateRow = { customers: { id: string; first_name: string | null; last_name: string | null } | null }

/** Escapes a typed word for an ilike pattern: the pattern characters match themselves, not anything. */
function escapeLikeWord(word: string): string {
  return word.replace(/[\\%_]/g, (character) => `\\${character}`)
}

const normalise = (value: string): string => value.toLowerCase().replace(/\s+/g, ' ').trim()

async function find(request: NextRequest): Promise<NextResponse> {
  const rateLimitResponse = await findLimiter(request)
  if (rateLimitResponse) {
    return rateLimitResponse
  }

  const auth = await requireFohVoucherPermission('view')
  if (!auth.ok) {
    return auth.response
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const parsed = FindSchema.safeParse(body)
  if (!parsed.success) {
    return validationError(parsed.error.issues[0]?.message || 'Type the customer\'s name')
  }

  const wanted = normalise(parsed.data.name)
  // A name that spans first and last ("jane smi") always has its first word inside one of the two names,
  // so that word finds the candidates; the whole phrase is then checked against "first last" below. Each
  // column is its own ilike filter, so no typed character is ever read as part of an .or() expression.
  const firstWord = escapeLikeWord(wanted.split(' ')[0] ?? wanted)
  const pattern = `%${firstWord}%`

  // Candidates come from the vouchers side (an inner join on the customer), so only customers who hold a
  // voucher are ever candidates: a common surname cannot crowd the one who has one out of a cut-off list.
  const [byFirst, byLast] = await Promise.all([
    auth.supabase
      .from('vouchers')
      .select('customer_id, customers!vouchers_customer_id_fkey!inner(id, first_name, last_name)')
      .not('customer_id', 'is', null)
      .ilike('customers.first_name', pattern)
      .limit(CANDIDATE_VOUCHERS),
    auth.supabase
      .from('vouchers')
      .select('customer_id, customers!vouchers_customer_id_fkey!inner(id, first_name, last_name)')
      .not('customer_id', 'is', null)
      .ilike('customers.last_name', pattern)
      .limit(CANDIDATE_VOUCHERS),
  ])
  if (byFirst.error || byLast.error) {
    return NextResponse.json({ error: 'Failed to look up vouchers' }, { status: 500 })
  }

  const customerIds = new Set<string>()
  for (const row of [...(byFirst.data ?? []), ...(byLast.data ?? [])] as unknown as CandidateRow[]) {
    const customer = row.customers
    if (!customer) continue
    const fullName = normalise(`${customer.first_name ?? ''} ${customer.last_name ?? ''}`)
    if (fullName.includes(wanted)) customerIds.add(customer.id)
  }
  if (customerIds.size === 0) {
    return NextResponse.json({ success: true, data: [] })
  }

  // Two reads: the newest vouchers of any status, and the newest issued and in date. The second is limited to
  // the ten shown, so a customer whose 200 newest vouchers are redeemed or cancelled still sees an older one
  // that can be used (found in review, 16 December 2026). londonToday is made here, never typed, so the
  // .or() expression holds no customer text.
  const londonToday = getLondonDateIso()
  const ids = Array.from(customerIds)
  const [all, usable] = await Promise.all([
    auth.supabase
      .from('vouchers')
      .select(LOOKUP_SELECT)
      .in('customer_id', ids)
      .order('issued_at', { ascending: false, nullsFirst: false })
      .limit(VOUCHER_CANDIDATES),
    auth.supabase
      .from('vouchers')
      .select(LOOKUP_SELECT)
      .in('customer_id', ids)
      .eq('status', 'issued')
      .or(`expiry_date.is.null,expiry_date.gte.${londonToday}`)
      .order('issued_at', { ascending: false, nullsFirst: false })
      .limit(LOOKUP_MAX_RESULTS),
  ])
  if (all.error || usable.error) {
    return NextResponse.json({ error: 'Failed to look up vouchers' }, { status: 500 })
  }

  const rows = new Map<string, LookupRow>()
  for (const row of [...(usable.data ?? []), ...(all.data ?? [])] as unknown as LookupRow[]) {
    if (!rows.has(row.id)) rows.set(row.id, row)
  }
  const items = await toLookupItems(auth.supabase, Array.from(rows.values()))
  if (!items) {
    return NextResponse.json({ error: 'Failed to look up vouchers' }, { status: 500 })
  }

  // Issued and in date first (toLookupItems already reads a past expiry as expired), then the rest, each
  // newest first: the rows are sorted again because the two reads arrive one after the other.
  const live = (item: (typeof items)[number]): boolean =>
    item.status === 'issued' && (item.expiryDate === null || item.expiryDate >= londonToday)
  const newestFirst = [...items].sort((a, b) => (b.issuedAt ?? '').localeCompare(a.issuedAt ?? ''))
  const ordered = [...newestFirst.filter(live), ...newestFirst.filter((item) => !live(item))]

  return NextResponse.json({ success: true, data: ordered.slice(0, LOOKUP_MAX_RESULTS) })
}

export const POST = tillFoh(find)
