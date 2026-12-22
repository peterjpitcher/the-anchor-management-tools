import { NextRequest, NextResponse } from 'next/server'

import { withApiAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { createEventPayPalOrderByBookingId } from '@/lib/events/event-payments'
import { logAuditEvent } from '@/app/actions/audit'
import { eventPaymentRefusal } from '@/lib/events/event-payment-reasons'
import { isUuid } from '@/lib/api/query-params'

export const dynamic = 'force-dynamic'

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id: bookingId } = await params

  return withApiAuth(
    async () => {
      // A booking id that is not a uuid can match nothing: a 400, not a database error.
      if (!isUuid(bookingId)) {
        return NextResponse.json({ success: false, error: 'Invalid booking id', code: 'VALIDATION_ERROR' }, { status: 400 })
      }

      const supabase = createAdminClient()
      const result = await createEventPayPalOrderByBookingId(supabase, { bookingId })

      if (result.state !== 'created') {
        return NextResponse.json(
          eventPaymentRefusal(result.reason, 'start'),
          { status: result.reason === 'hold_expired' ? 410 : 409 }
        )
      }

      void logAuditEvent({
        operation_type: 'event_payment.paypal_order_created',
        resource_type: 'event_booking',
        resource_id: bookingId,
        operation_status: 'success',
        additional_info: {
          order_id: result.orderId,
          amount: result.amount,
          currency: result.currency,
          source: 'external',
        },
      })

      return NextResponse.json({
        success: true,
        orderId: result.orderId,
        amount: result.amount,
        currency: result.currency,
        holdExpiresAt: result.holdExpiresAt,
      })
    },
    ['payments:capture'],
    request
  )
}
