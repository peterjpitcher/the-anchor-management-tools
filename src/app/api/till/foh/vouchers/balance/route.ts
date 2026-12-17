// POST /api/till/foh/vouchers/balance: the till asks for the balance voucher of a money voucher a paid
// bill only part-used (Peter, 17 December 2026: "burn the amount down on that voucher, and then print out
// a new voucher with the remaining balance"). voucher_till_issue_balance checks, under the original's row
// lock, that it was used with this transaction reference, is a fixed amount and has what the till expects
// left, then makes one issued voucher of the same type, customer and use by date for what is left. A
// repeat answers the same voucher with replay: true. The answer is the slip the till prints. Opened by the
// `till:foh` scope through tillFoh.
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getLondonDateIso, requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { tillFoh } from '@/lib/till/foh-route'
import { SLIP_VOUCHER_SELECT, buildSlipVoucherFromSource, withBalanceOf, type SlipSourceRow } from '@/lib/vouchers/slip'
import type { VoucherErrorCode, VoucherStatus } from '@/types/vouchers'
import {
  failureResponse,
  getActiveEmployee,
  requireFullVoucherNumber,
  serverError,
  validationError,
} from '@/app/api/foh/vouchers/shared'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const BalanceSchema = z.object({
  number: z.string().trim().min(4).max(20),
  transactionRef: z.string().trim().min(1).max(60),
  employeeId: z.string().uuid(),
  balancePence: z.number().int().min(1).max(1_000_000),
})

interface BalanceRpcResult {
  success: boolean
  replay?: boolean
  voucher?: { id: string; voucher_number: string }
  balance_pence?: number
  error_code?: VoucherErrorCode
  current_status?: VoucherStatus | null
  message?: string
}

async function balance(request: NextRequest): Promise<NextResponse> {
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

  const parsed = BalanceSchema.safeParse(body)
  if (!parsed.success) {
    return validationError(parsed.error.issues[0]?.message || 'Invalid balance details')
  }
  const payload = parsed.data

  const voucherNumber = requireFullVoucherNumber(payload.number)
  if (!voucherNumber) {
    return validationError('Enter the full voucher number (AN-YYMM-NNNN)')
  }

  // The till asks after the bill is paid, perhaps from its queue later on: the person who took the voucher
  // may have left since, so the till's own name stands in for them. Their id is kept only while current.
  const employee = await getActiveEmployee(auth.supabase, payload.employeeId)

  const { data, error } = await auth.supabase.rpc('voucher_till_issue_balance', {
    p_voucher_number: voucherNumber,
    p_transaction_ref: payload.transactionRef,
    p_expected_balance_pence: payload.balancePence,
    p_london_today: getLondonDateIso(),
    p_user_id: auth.userId,
    p_employee_id: employee?.id ?? null,
    p_actor_name: employee?.name ?? 'Till',
  })

  if (error) {
    return serverError('Failed to make the balance voucher. Please try again.')
  }

  const result = (data ?? {}) as BalanceRpcResult
  if (!result.success || !result.voucher) {
    return failureResponse(result.error_code ?? 'VALIDATION_ERROR', result.current_status ?? null, result.message)
  }

  const { data: row, error: readError } = await auth.supabase
    .from('vouchers')
    .select(SLIP_VOUCHER_SELECT)
    .eq('id', result.voucher.id)
    .maybeSingle()
  const filled = !readError && row ? await withBalanceOf(auth.supabase, [row as unknown as SlipSourceRow]) : null
  const voucher = filled?.[0] ? buildSlipVoucherFromSource(filled[0]) : null
  if (!voucher) {
    // The voucher exists. Asking again answers it as a replay, so say that.
    return serverError('The balance voucher was made but could not be read back. Try again.')
  }

  return NextResponse.json({ success: true, voucher, replay: result.replay === true })
}

export const POST = tillFoh(balance)
