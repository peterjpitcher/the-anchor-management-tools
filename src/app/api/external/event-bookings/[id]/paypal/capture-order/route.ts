import { NextRequest, NextResponse } from 'next/server'
import { getAppUrl } from '@/lib/env'
import { z } from 'zod'

import { withApiAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { captureEventPayPalOrderByBookingId } from '@/lib/events/event-payments'
import { notifyEventPaymentOutcome } from '@/lib/events/event-payment-notify'
import { logAuditEvent } from '@/app/actions/audit'
import { eventPaymentRefusal } from '@/lib/events/event-payment-reasons'
import { alertEventPaymentNeedsAPerson } from '@/lib/events/payment-alerts'
import { logger } from '@/lib/logger'
import { isUuid } from '@/lib/api/query-params'

export const dynamic = 'force-dynamic'

const CaptureSchema = z.object({
  orderId: z.string().min(1),
})

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id: bookingId } = await params

  return withApiAuth(
    async () => {
      // A booking id that is not a uuid can match nothing; refuse it here, before any capture is
      // tried, rather than let the database reject it as a server error.
      if (!isUuid(bookingId)) {
        return NextResponse.json({ success: false, error: 'Invalid booking id', code: 'VALIDATION_ERROR' }, { status: 400 })
      }

      const parsed = CaptureSchema.safeParse(await request.json().catch(() => null))
      if (!parsed.success) {
        return NextResponse.json({ success: false, error: 'orderId is required', code: 'VALIDATION_ERROR' }, { status: 400 })
      }

      const supabase = createAdminClient()
      let result: Awaited<ReturnType<typeof captureEventPayPalOrderByBookingId>>
      try {
        result = await captureEventPayPalOrderByBookingId(supabase, {
          bookingId,
          orderId: parsed.data.orderId,
        })
      } catch (error) {
        // PayPal may already have the money (BK-029), so this is never a bare 500 and never "try
        // again": the guest is asked to ring before paying a second time. Same answer as the guest
        // payment link's capture route.
        logger.error('Website event payment capture failed', {
          error: error instanceof Error ? error : new Error(String(error)),
          metadata: { bookingId, orderId: parsed.data.orderId },
        })
        return NextResponse.json(eventPaymentRefusal(null, 'capture'), { status: 502 })
      }

      if (result.state === 'confirmed' || result.state === 'already_confirmed') {
        const appBaseUrl = getAppUrl()
        // Email first, a text only when no email goes (BK-167, owner decision D14). A repeat
        // confirmation re-checks the email only.
        await notifyEventPaymentOutcome(supabase, {
          bookingId,
          outcome: 'confirmed',
          amount: result.amount,
          currency: result.currency,
          appBaseUrl,
          textAllowed: result.state === 'confirmed',
        })

        void logAuditEvent({
          operation_type: 'event_payment.paypal_capture_confirmed',
          resource_type: 'event_booking',
          resource_id: bookingId,
          operation_status: 'success',
          additional_info: {
            order_id: parsed.data.orderId,
            amount: result.amount,
            currency: result.currency,
            payment_id: result.paymentId,
            source: 'external',
          },
        })

        return NextResponse.json({
          success: true,
          state: 'confirmed',
          booking_id: bookingId,
          amount: result.amount,
          currency: result.currency,
        })
      }

      if (result.state === 'capture_pending') {
        // PayPal is holding the money for review (BK-019). Nothing is confirmed and the guest is
        // sent nothing yet: the webhook confirms the booking, and messages them, when PayPal does.
        await alertEventPaymentNeedsAPerson(supabase, {
          bookingId,
          kind: 'capture_pending',
          amount: result.amount,
          orderId: parsed.data.orderId,
          source: 'website capture',
        })
        void logAuditEvent({
          operation_type: 'event_payment.paypal_capture_pending',
          resource_type: 'event_booking',
          resource_id: bookingId,
          operation_status: 'failure',
          additional_info: {
            order_id: parsed.data.orderId,
            payment_id: result.paymentId,
            source: 'external',
          },
        })

        // 202, as for manual review: a website built before this change shows its "staff need
        // to check your booking" state for any 202, and offers no second payment.
        return NextResponse.json(
          {
            success: false,
            state: 'capture_pending',
            booking_id: bookingId,
            error: 'PayPal is still processing this payment. The booking will be confirmed when it clears.',
          },
          { status: 202 }
        )
      }

      if (result.state === 'manual_review') {
        // The guest is told staff will check the booking, so a manager must hear about it (BK-018).
        await alertEventPaymentNeedsAPerson(supabase, {
          bookingId,
          kind: 'manual_review',
          reason: result.reason ?? null,
          amount: result.amount,
          orderId: parsed.data.orderId,
          source: 'website capture',
        })
        await notifyEventPaymentOutcome(supabase, {
          bookingId,
          outcome: 'manual_review',
          amount: result.amount,
          currency: result.currency,
        })

        void logAuditEvent({
          operation_type: 'event_payment.paypal_capture_manual_review',
          resource_type: 'event_booking',
          resource_id: bookingId,
          operation_status: 'failure',
          additional_info: {
            order_id: parsed.data.orderId,
            reason: result.reason,
            payment_id: result.paymentId,
            source: 'external',
          },
        })

        return NextResponse.json(
          {
            success: false,
            state: 'manual_review',
            booking_id: bookingId,
            error: 'Payment received but staff need to confirm the booking.',
          },
          { status: 202 }
        )
      }

      return NextResponse.json(
        eventPaymentRefusal(result.reason, 'capture'),
        { status: result.reason === 'hold_expired' ? 410 : 409 }
      )
    },
    ['payments:capture'],
    request
  )
}
