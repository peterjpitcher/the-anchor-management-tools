import { NextRequest } from 'next/server'
import { withTillBillPaymentsAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { createBillPaymentBodySchema } from '@/lib/till/bill-payments'
import { outcomeResponse } from '@/lib/till/bill-payments-route'
import { createBillPayment } from '@/lib/till/bill-payments-service'
import { parseTillBody } from '@/lib/till/staff'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// POST /api/till/bill-payments
//
// The till (OJ-EPOS, slice L24) asks for a Stripe PaymentIntent for a customer's phone payment of part of a
// bill. Scope `write:till_bill_payments`, held by name on the till's own key; the '*' wildcard does
// not open it. Body `{ onlinePaymentId, amountPence, label }`; answer `{ paymentIntentId, clientSecret, publishableKey }`.
// Idempotent on `onlinePaymentId`. The money is kept in till_bill_payments, never in `payments`, so
// this app's online income never counts it: the till records the sale once.

const ROUTE = '/api/till/bill-payments'

export async function POST(request: NextRequest) {
  return withTillBillPaymentsAuth(request, ROUTE, async () => {
    const parsed = await parseTillBody(request, createBillPaymentBodySchema)
    if (!parsed.ok) return parsed.response
    return outcomeResponse(await createBillPayment(createAdminClient(), parsed.data), 'POST')
  })
}
