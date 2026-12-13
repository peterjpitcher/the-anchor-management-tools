import { NextRequest } from 'next/server'
import { withTillBillPaymentsAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { outcomeResponse, readHoldId } from '@/lib/till/bill-payments-route'
import { readBillPayment } from '@/lib/till/bill-payments-service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// GET /api/till/bill-payments/{online_payment_id}
//
// What this app holds for a hold, checked against Stripe now: the till's way to find out about a capture
// whose answer it never received. Answer `{ state, captureId?, amountPence, stripeStatus }`. Scope
// `write:till_bill_payments`, held by name.

const ROUTE = '/api/till/bill-payments/{online_payment_id}'

export async function GET(request: NextRequest, context: { params: Promise<{ online_payment_id: string }> }) {
  return withTillBillPaymentsAuth(request, ROUTE, async () => {
    const id = readHoldId((await context.params).online_payment_id)
    if (!id.ok) return id.response
    return outcomeResponse(await readBillPayment(createAdminClient(), id.id), 'GET')
  })
}
