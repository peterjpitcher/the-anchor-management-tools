// POST /api/till/foh/vouchers/create (A19): makes one issued voucher on demand for the till to print on
// the receipt printer, through voucher_create_issued. The same createKey again answers the same voucher
// with replay: true, so a retry after a lost answer never makes a second one. Opened by the `till:foh`
// scope through tillFoh. No FOH iPad twin: the iPad screen is unchanged.
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getLondonDateIso, requireFohVoucherPermission } from '@/lib/foh/api-auth'
import { tillFoh } from '@/lib/till/foh-route'
import {
  SLIP_VOUCHER_SELECT,
  buildSlipVoucherFromSource,
  type SlipSourceRow,
} from '@/lib/vouchers/slip'
import type { VoucherErrorCode, VoucherStatus } from '@/types/vouchers'
import { failureResponse, getActiveEmployee, serverError, validationError } from '@/app/api/foh/vouchers/shared'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CreateSchema = z.object({
  typeId: z.string().trim().min(1).max(64),
  customerId: z.string().uuid(),
  eventId: z.string().uuid().nullish(),
  wonAtLabel: z.string().trim().max(120).nullish(),
  expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid use by date'),
  employeeId: z.string().uuid(),
  approverEmployeeId: z.string().uuid(),
  createKey: z.string().uuid(),
})

interface CreateRpcResult {
  success: boolean
  replay?: boolean
  voucher?: { id: string; voucher_number: string }
  error_code?: VoucherErrorCode
  current_status?: VoucherStatus | null
  message?: string
}

async function create(request: NextRequest): Promise<NextResponse> {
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

  const parsed = CreateSchema.safeParse(body)
  if (!parsed.success) {
    return validationError(parsed.error.issues[0]?.message || 'Invalid voucher details')
  }
  const payload = parsed.data

  const actor = await getActiveEmployee(auth.supabase, payload.employeeId)
  if (!actor) {
    return validationError('Select a current staff member')
  }
  // The name is only a label for screens; whether this person may approve is decided by the database function.
  const approver = await getActiveEmployee(auth.supabase, payload.approverEmployeeId)

  const { data, error } = await auth.supabase.rpc('voucher_create_issued', {
    p_type_id: payload.typeId,
    p_customer_id: payload.customerId,
    p_event_id: payload.eventId ?? null,
    p_won_at_label: payload.wonAtLabel ?? null,
    p_expiry_date: payload.expiryDate,
    p_london_today: getLondonDateIso(),
    p_source: 'foh',
    p_actor_employee_id: actor.id,
    p_actor_user_id: auth.userId,
    p_actor_name: actor.name,
    p_approver_employee_id: payload.approverEmployeeId,
    p_approver_user_id: null,
    p_approver_name: approver?.name ?? null,
    p_create_key: payload.createKey,
  })

  if (error) {
    return serverError('Failed to make the voucher. Please try again.')
  }

  const result = (data ?? {}) as CreateRpcResult
  if (!result.success || !result.voucher) {
    return failureResponse(result.error_code ?? 'VALIDATION_ERROR', result.current_status ?? null, result.message)
  }

  const { data: row, error: readError } = await auth.supabase
    .from('vouchers')
    .select(SLIP_VOUCHER_SELECT)
    .eq('id', result.voucher.id)
    .maybeSingle()
  const voucher = !readError && row ? buildSlipVoucherFromSource(row as unknown as SlipSourceRow) : null
  if (!voucher) {
    // The voucher exists. Asking again with the same createKey answers it as a replay, so say that.
    return serverError('The voucher was made but could not be read back. Try again with the same request.')
  }

  return NextResponse.json({ success: true, voucher, replay: result.replay === true })
}

export const POST = tillFoh(create)
