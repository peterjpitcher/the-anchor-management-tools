// POST /api/till/foh/vouchers/slip (A19): reprint one issued, in-date voucher on the receipt printer.
// A manager must approve (the till sends the PIN authoriser's employee id, or the signed-in manager's).
// A voucher with no customer needs one first and is linked here. One 'reprinted' event is logged per
// key, so a retry of the same request adds nothing. Opened by the `till:foh` scope through tillFoh.
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getLondonDateIso, requireFohVoucherPermission } from '@/lib/foh/api-auth'
import type { createAdminClient } from '@/lib/supabase/admin'
import { tillFoh } from '@/lib/till/foh-route'
import {
  SLIP_VOUCHER_SELECT,
  buildSlipVoucherFromSource,
  withBalanceOf,
  checkTillManager,
  type SlipSourceRow,
} from '@/lib/vouchers/slip'
import type { VoucherErrorCode, VoucherStatus } from '@/types/vouchers'
import {
  failureResponse,
  getActiveEmployee,
  requireFullVoucherNumber,
  serverError,
  validationError,
} from '@/app/api/foh/vouchers/shared'

type AdminClient = ReturnType<typeof createAdminClient>

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const SlipSchema = z.object({
  number: z.string().trim().min(4).max(20),
  employeeId: z.string().uuid(),
  approverEmployeeId: z.string().uuid(),
  customerId: z.string().uuid().nullish(),
  key: z.string().trim().min(8).max(64),
})

const REFUSAL_BY_STATUS: Partial<Record<string, VoucherErrorCode>> = {
  generated: 'NOT_ISSUED',
  redeemed: 'ALREADY_REDEEMED',
  expired: 'EXPIRED',
  cancelled: 'CANCELLED',
  replaced: 'REPLACED',
}

async function loadVoucher(
  supabase: AdminClient,
  number: string
): Promise<{ row: SlipSourceRow | null; failed: boolean }> {
  const { data, error } = await supabase
    .from('vouchers')
    .select(SLIP_VOUCHER_SELECT)
    .eq('voucher_number', number)
    .maybeSingle()
  if (error) return { row: null, failed: true }
  if (!data) return { row: null, failed: false }
  const filled = await withBalanceOf(supabase, [data as unknown as SlipSourceRow])
  if (!filled?.[0]) return { row: null, failed: true }
  return { row: filled[0], failed: false }
}

async function slip(request: NextRequest): Promise<NextResponse> {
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

  const parsed = SlipSchema.safeParse(body)
  if (!parsed.success) {
    return validationError(parsed.error.issues[0]?.message || 'Invalid print details')
  }
  const payload = parsed.data

  const voucherNumber = requireFullVoucherNumber(payload.number)
  if (!voucherNumber) {
    return validationError('Enter the full voucher number (AN-YYMM-NNNN)')
  }

  const actor = await getActiveEmployee(auth.supabase, payload.employeeId)
  if (!actor) {
    return validationError('Select a current staff member')
  }

  const approver = await checkTillManager(auth.supabase, payload.approverEmployeeId)
  if (!approver.ok) {
    return approver.reason === 'error'
      ? serverError('Could not check the manager. Please try again.')
      : failureResponse('NOT_MANAGER', null)
  }

  const loaded = await loadVoucher(auth.supabase, voucherNumber)
  if (loaded.failed) {
    return serverError('Failed to look up the voucher. Please try again.')
  }
  let row = loaded.row
  if (!row) {
    return failureResponse('NOT_FOUND', null)
  }

  // Only an issued voucher that is still in date can be printed (London date, as the lookup judges it).
  const refusal = REFUSAL_BY_STATUS[row.status]
  if (refusal) {
    return failureResponse(refusal, row.status as VoucherStatus)
  }
  if (row.status !== 'issued') {
    return failureResponse('VALIDATION_ERROR', row.status as VoucherStatus, 'This voucher cannot be printed')
  }
  if (row.expiry_date !== null && row.expiry_date < getLondonDateIso()) {
    return failureResponse('EXPIRED', 'issued')
  }
  if (!row.voucher_type || !row.voucher_type.slip_text) {
    return failureResponse('TYPE_NOT_PRINTABLE', 'issued')
  }

  // A voucher with no customer needs one first; the existing assign function links it.
  if (!row.customer_id) {
    if (!payload.customerId) {
      return failureResponse('NEEDS_CUSTOMER', 'issued')
    }
    const { data: assigned, error: assignError } = await auth.supabase.rpc('voucher_assign_customer', {
      p_voucher_number: voucherNumber,
      p_customer_id: payload.customerId,
      p_user_id: auth.userId,
      p_employee_id: actor.id,
      p_actor_name: actor.name,
      p_source: 'foh',
    })
    if (assignError) {
      return serverError('Failed to link the customer. Please try again.')
    }
    const assignResult = (assigned ?? {}) as { success?: boolean; error_code?: VoucherErrorCode; current_status?: VoucherStatus | null }
    if (!assignResult.success) {
      return failureResponse(assignResult.error_code ?? 'VALIDATION_ERROR', assignResult.current_status ?? null)
    }
    const reloaded = await loadVoucher(auth.supabase, voucherNumber)
    if (reloaded.failed || !reloaded.row) {
      return serverError('Failed to look up the voucher. Please try again.')
    }
    row = reloaded.row
  }

  // The customer is linked by now, so a slip that cannot be built is missing its prize, use by date, code
  // or the customer's name: say so, rather than asking for a customer the voucher already has.
  const voucher = buildSlipVoucherFromSource(row)
  if (!voucher) {
    return failureResponse(
      'VALIDATION_ERROR',
      'issued',
      'This voucher is missing its prize, use by date or customer name. Check it in the management app.'
    )
  }

  // One 'reprinted' event per key. Read, then insert: the till sends one request per press, so two
  // requests with one key at the same instant are not expected; a second event would only be a log line.
  const { data: earlier, error: earlierError } = await auth.supabase
    .from('voucher_events')
    .select('detail')
    .eq('voucher_id', row.id)
    .eq('action', 'reprinted')
  if (earlierError) {
    return serverError('Failed to record the reprint. Please try again.')
  }
  const alreadyLogged = (earlier ?? []).some((event) => {
    const detail = event.detail as Record<string, unknown> | null
    return detail?.key === payload.key
  })
  if (!alreadyLogged) {
    const { error: logError } = await auth.supabase.from('voucher_events').insert({
      voucher_id: row.id,
      action: 'reprinted',
      actor_user_id: auth.userId,
      actor_employee_id: actor.id,
      actor_name: actor.name,
      source: 'foh',
      detail: { key: payload.key, channel: 'till', approver_employee_id: approver.id },
    })
    if (logError) {
      return serverError('Failed to record the reprint. Please try again.')
    }
  }

  return NextResponse.json({ success: true, voucher })
}

export const POST = tillFoh(slip)
