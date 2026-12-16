// POST /api/till/foh/vouchers/print-requests/result (A19): the till says whether it printed a request it
// took. Only a taken request can finish. The same final state again answers success and changes nothing;
// a different final state after one is set, or a request not yet taken, is refused. Opened by the
// `till:foh` scope through tillFoh. No FOH iPad twin.
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { tillFoh } from '@/lib/till/foh-route'
import { failureResponse, serverError, validationError } from '@/app/api/foh/vouchers/shared'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const ResultSchema = z.object({
  requestId: z.string().uuid(),
  state: z.enum(['printed', 'not_printed']),
  reason: z.string().trim().max(200).nullish(),
})

const conflict = (message: string): NextResponse =>
  NextResponse.json({ success: false, errorCode: 'VALIDATION_ERROR', currentStatus: null, message }, { status: 409 })

async function result(request: NextRequest): Promise<NextResponse> {
  const auth = await requireFohVoucherPermission('edit')
  if (!auth.ok) {
    return auth.response
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const parsed = ResultSchema.safeParse(body)
  if (!parsed.success) {
    return validationError(parsed.error.issues[0]?.message || 'Invalid print result')
  }
  const payload = parsed.data

  const { data: existing, error: readError } = await auth.supabase
    .from('voucher_print_requests')
    .select('id, state')
    .eq('id', payload.requestId)
    .maybeSingle()
  if (readError) {
    return serverError('Failed to save the print result. Please try again.')
  }
  if (!existing) {
    return failureResponse('NOT_FOUND', null, 'No print request found with that id')
  }
  if (existing.state === payload.state) {
    return NextResponse.json({ success: true })
  }
  if (existing.state !== 'taken') {
    return conflict(
      existing.state === 'waiting' ? 'That print request has not been taken yet' : 'That print request is already finished'
    )
  }

  // Conditional on still being taken, so two results arriving together cannot both write.
  const { data: updated, error: updateError } = await auth.supabase
    .from('voucher_print_requests')
    .update({
      state: payload.state,
      finished_at: new Date().toISOString(),
      reason: payload.state === 'not_printed' ? payload.reason?.trim() || null : null,
    })
    .eq('id', payload.requestId)
    .eq('state', 'taken')
    .select('id')
  if (updateError) {
    return serverError('Failed to save the print result. Please try again.')
  }
  if (!updated || updated.length === 0) {
    // Another result landed first. The same one is success; anything else is a conflict.
    const { data: now } = await auth.supabase
      .from('voucher_print_requests')
      .select('state')
      .eq('id', payload.requestId)
      .maybeSingle()
    return now?.state === payload.state ? NextResponse.json({ success: true }) : conflict('That print request is already finished')
  }

  return NextResponse.json({ success: true })
}

export const POST = tillFoh(result)
