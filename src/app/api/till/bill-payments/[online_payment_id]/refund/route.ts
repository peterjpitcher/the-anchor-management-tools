import { NextRequest } from 'next/server'
import { withTillBillPaymentsAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { refundBillPaymentBodySchema } from '@/lib/till/bill-payments'
import { outcomeResponse, readHoldId } from '@/lib/till/bill-payments-route'
import { refundBillPayment } from '@/lib/till/bill-payments-service'
import { parseTillBody } from '@/lib/till/staff'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// POST /api/till/bill-payments/{online_payment_id}/refund
//
// Refunds all or part of a captured payment through PayPal. Scope `write:till_bill_payments`, held
// by name. Body `{ amountPence, requestId }`; idempotent on `requestId` (also sent to PayPal as its
// PayPal-Request-Id), so a retry never refunds twice.

const ROUTE = '/api/till/bill-payments/{online_payment_id}/refund'

export async function POST(request: NextRequest, context: { params: Promise<{ online_payment_id: string }> }) {
  return withTillBillPaymentsAuth(request, ROUTE, async () => {
    const id = readHoldId((await context.params).online_payment_id)
    if (!id.ok) return id.response
    const parsed = await parseTillBody(request, refundBillPaymentBodySchema)
    if (!parsed.ok) return parsed.response
    return outcomeResponse(await refundBillPayment(createAdminClient(), id.id, parsed.data), 'POST')
  })
}
