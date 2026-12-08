// POST /api/till/foh/vouchers/till-worth: the till says what a voucher it used now takes off its order,
// after a line the voucher covers was removed, voided or reduced (Peter, 8 December 2026). The amount
// is stored as the voucher's redeemed_value_pence, which cash-up counts, only while the voucher is
// still used with the transaction reference sent here; that is checked under the row lock inside
// voucher_till_set_redeemed_value, so a late send can never change a voucher another order used since.
// Opened by the `till:foh` scope through tillFoh.
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { tillFoh } from '@/lib/till/foh-route'
import { MAX_DISCOUNT_GIVEN_PENCE } from '@/lib/vouchers/discount'
import {
  rpcResultResponse,
  validationError,
  serverError,
  getActiveEmployee,
  requireFullVoucherNumber,
} from '@/app/api/foh/vouchers/shared'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TillWorthSchema = z.object({
  number: z.string().trim().min(4).max(20),
  transactionRef: z.string().trim().min(1).max(60),
  employeeId: z.string().uuid(),
  idempotencyKey: z.string().trim().min(8).max(64),
  redeemedValuePence: z.number().int().min(0).max(MAX_DISCOUNT_GIVEN_PENCE),
  // The till's attempt number, which only rises: an older send landing late changes nothing.
  revision: z.number().int().min(1).max(1_000_000),
})

async function tillWorth(request: NextRequest): Promise<NextResponse> {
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

  const parsed = TillWorthSchema.safeParse(body)
  if (!parsed.success) {
    return validationError(parsed.error.issues[0]?.message || 'Invalid worth details')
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

  const { data, error } = await auth.supabase.rpc('voucher_till_set_redeemed_value', {
    p_voucher_number: voucherNumber,
    p_transaction_ref: payload.transactionRef,
    p_redeemed_value_pence: payload.redeemedValuePence,
    p_revision: payload.revision,
    p_user_id: auth.userId,
    p_employee_id: employee.id,
    p_actor_name: employee.name,
    p_idempotency_key: payload.idempotencyKey,
  })

  if (error) {
    return serverError('Failed to save the discount. Please try again.')
  }

  return rpcResultResponse(data)
}

export const POST = tillFoh(tillWorth)
