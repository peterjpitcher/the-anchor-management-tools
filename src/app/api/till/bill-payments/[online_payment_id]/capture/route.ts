import { NextRequest } from 'next/server'
import { withTillBillPaymentsAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { outcomeResponse, readHoldId } from '@/lib/till/bill-payments-route'
import { captureBillPayment } from '@/lib/till/bill-payments-service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// POST /api/till/bill-payments/{online_payment_id}/capture
//
// Takes the money once the customer's phone has authorised the payment (the intent is `requires_capture`). Scope
// `write:till_bill_payments`, held by name. No body. Answer `{ state, captureId, amountPence, ... }`
// with state `completed` (captureId is the Stripe charge id), `declined` (no usable card, or cancelled) or `pending` (still processing or not yet authorised).
// Idempotent: a second call answers what the first did.

const ROUTE = '/api/till/bill-payments/{online_payment_id}/capture'

export async function POST(request: NextRequest, context: { params: Promise<{ online_payment_id: string }> }) {
  return withTillBillPaymentsAuth(request, ROUTE, async () => {
    const id = readHoldId((await context.params).online_payment_id)
    if (!id.ok) return id.response
    return outcomeResponse(await captureBillPayment(createAdminClient(), id.id), 'POST')
  })
}
