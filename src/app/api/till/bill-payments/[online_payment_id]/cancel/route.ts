import { NextRequest } from 'next/server'
import { withTillBillPaymentsAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { outcomeResponse, readHoldId } from '@/lib/till/bill-payments-route'
import { cancelBillPayment } from '@/lib/till/bill-payments-service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// POST /api/till/bill-payments/{online_payment_id}/cancel
//
// Releases a payment that has not been captured: cancels the Stripe PaymentIntent, which releases the
// authorisation on the customer's card, so they are never charged. Scope `write:till_bill_payments`,
// held by name. No body. Answer `{ state: 'cancelled', ... }`. Idempotent; refused (409) once the
// money has been captured.

const ROUTE = '/api/till/bill-payments/{online_payment_id}/cancel'

export async function POST(request: NextRequest, context: { params: Promise<{ online_payment_id: string }> }) {
  return withTillBillPaymentsAuth(request, ROUTE, async () => {
    const id = readHoldId((await context.params).online_payment_id)
    if (!id.ok) return id.response
    return outcomeResponse(await cancelBillPayment(createAdminClient(), id.id), 'POST')
  })
}
