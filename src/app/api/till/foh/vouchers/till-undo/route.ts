// POST /api/till/foh/vouchers/till-undo (A14): the till puts a voucher back when the till order that
// redeemed it no longer uses it. There is no 60 second limit (the iPad's undo has one), but the
// voucher goes back only if the transaction reference it was redeemed with is the one sent here, and
// that is checked under the row lock inside voucher_till_undo_redeem, so a late undo from the till can
// never put back a voucher that another order (or the iPad) used since. Opened by the `till:foh`
// scope through tillFoh.
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { tillFoh } from '@/lib/till/foh-route'
import {
  rpcResultResponse,
  validationError,
  serverError,
  getActiveEmployee,
  requireFullVoucherNumber,
} from '@/app/api/foh/vouchers/shared'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TillUndoSchema = z.object({
  number: z.string().trim().min(4).max(20),
  transactionRef: z.string().trim().min(1).max(60),
  employeeId: z.string().uuid(),
  idempotencyKey: z.string().trim().min(8).max(64),
})

async function tillUndo(request: NextRequest): Promise<NextResponse> {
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

  const parsed = TillUndoSchema.safeParse(body)
  if (!parsed.success) {
    return validationError(parsed.error.issues[0]?.message || 'Invalid undo details')
  }
  const payload = parsed.data

  const voucherNumber = requireFullVoucherNumber(payload.number)
  if (!voucherNumber) {
    return validationError('Enter the full voucher number (AN-YYMM-NNNN)')
  }

  const employee = await getActiveEmployee(auth.supabase, payload.employeeId)
  if (!employee) {
    return validationError('Select a current staff member')
  }

  const { data, error } = await auth.supabase.rpc('voucher_till_undo_redeem', {
    p_voucher_number: voucherNumber,
    p_transaction_ref: payload.transactionRef,
    p_user_id: auth.userId,
    p_employee_id: employee.id,
    p_actor_name: employee.name,
    p_idempotency_key: payload.idempotencyKey,
  })

  if (error) {
    return serverError('Failed to undo. Please try again.')
  }

  return rpcResultResponse(data)
}

export const POST = tillFoh(tillUndo)
