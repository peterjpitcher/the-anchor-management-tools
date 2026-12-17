// POST /api/till/foh/vouchers/print-requests/take (A19): the till collects the print requests AMS has
// made ("Print at the bar"). In one pass: a request asked more than 10 minutes ago is marked not printed
// (the till did not collect it in time) and never handed out; a request whose voucher can no longer be
// printed is marked not printed; the rest are claimed with a conditional update, so two takers never
// both get one. Opened by the `till:foh` scope through tillFoh. No FOH iPad twin.
import { NextRequest, NextResponse } from 'next/server'
import { getLondonDateIso, requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { tillFoh } from '@/lib/till/foh-route'
import {
  SLIP_VOUCHER_SELECT,
  buildSlipVoucherFromSource,
  withBalanceOf,
  type SlipSourceRow,
  type SlipVoucher,
} from '@/lib/vouchers/slip'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** How long a request waits for the till before it is given up. */
const COLLECT_WITHIN_MS = 10 * 60 * 1000
const TOO_LATE_REASON = 'The till did not collect it in time'
const NOT_PRINTABLE_REASON = 'The voucher can no longer be printed'
// More than a minute's collection ever holds; the rest wait for the next take.
const TAKE_AT_MOST = 20

type TakenRequest = { requestId: string; kind: 'first' | 'reprint'; voucher: SlipVoucher }

async function take(_request: NextRequest): Promise<NextResponse> {
  const auth = await requireFohVoucherPermission('edit')
  if (!auth.ok) {
    return auth.response
  }
  const failure = (): NextResponse =>
    NextResponse.json({ success: false, message: 'Failed to collect the print requests' }, { status: 500 })

  const now = Date.now()
  const cutoff = new Date(now - COLLECT_WITHIN_MS).toISOString()
  const stamp = new Date(now).toISOString()

  // 1. Too late: never handed to the till.
  const { error: lateError } = await auth.supabase
    .from('voucher_print_requests')
    .update({ state: 'not_printed', finished_at: stamp, reason: TOO_LATE_REASON })
    .eq('state', 'waiting')
    .lt('asked_at', cutoff)
  if (lateError) return failure()

  // 2. Those still in time.
  const { data: waiting, error: waitingError } = await auth.supabase
    .from('voucher_print_requests')
    .select('id, kind, voucher_id')
    .eq('state', 'waiting')
    .gte('asked_at', cutoff)
    .order('asked_at', { ascending: true })
    .limit(TAKE_AT_MOST)
  if (waitingError) return failure()
  if (!waiting || waiting.length === 0) {
    return NextResponse.json({ success: true, data: [] })
  }

  const { data: vouchers, error: vouchersError } = await auth.supabase
    .from('vouchers')
    .select(SLIP_VOUCHER_SELECT)
    .in('id', Array.from(new Set(waiting.map((request) => request.voucher_id))))
  if (vouchersError) return failure()
  const filled = await withBalanceOf(auth.supabase, (vouchers as unknown as SlipSourceRow[] | null) ?? [])
  if (!filled) return failure()
  const byId = new Map(filled.map((row) => [row.id, row]))

  // 3. Printable now: issued, in date (London), with a customer and the words for the paper.
  const londonToday = getLondonDateIso()
  const printable: Array<{ id: string; kind: 'first' | 'reprint'; voucher: SlipVoucher }> = []
  const unprintable: string[] = []
  for (const request of waiting) {
    const row = byId.get(request.voucher_id)
    const voucher =
      row && row.status === 'issued' && (row.expiry_date === null || row.expiry_date >= londonToday)
        ? buildSlipVoucherFromSource(row)
        : null
    if (voucher) {
      printable.push({ id: request.id, kind: request.kind === 'reprint' ? 'reprint' : 'first', voucher })
    } else {
      unprintable.push(request.id)
    }
  }

  if (unprintable.length > 0) {
    const { error } = await auth.supabase
      .from('voucher_print_requests')
      .update({ state: 'not_printed', finished_at: stamp, reason: NOT_PRINTABLE_REASON })
      .in('id', unprintable)
      .eq('state', 'waiting')
    if (error) return failure()
  }

  if (printable.length === 0) {
    return NextResponse.json({ success: true, data: [] })
  }

  // 4. Claim. One UPDATE that only touches rows still waiting and still in time, so a second taker
  //    running at the same moment gets none of these. Only the rows it returns are answered.
  const { data: claimed, error: claimError } = await auth.supabase
    .from('voucher_print_requests')
    .update({ state: 'taken', taken_at: stamp })
    .in('id', printable.map((request) => request.id))
    .eq('state', 'waiting')
    .gte('asked_at', cutoff)
    .select('id')
  if (claimError) return failure()

  const claimedIds = new Set((claimed ?? []).map((row) => row.id))
  const data: TakenRequest[] = printable
    .filter((request) => claimedIds.has(request.id))
    .map((request) => ({ requestId: request.id, kind: request.kind, voucher: request.voucher }))

  return NextResponse.json({ success: true, data })
}

export const POST = tillFoh(take)
