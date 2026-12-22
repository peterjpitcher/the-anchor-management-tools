import { NextRequest, NextResponse } from 'next/server';

import { withApiAuth } from '@/lib/api/auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { logger } from '@/lib/logger';
import { alertMoneyNeedsAPerson } from '@/lib/money-alerts';
import { raceRequestAlert } from '@/lib/table-bookings/alert-timeout';
import { ensureTableDepositOrder } from '@/lib/table-bookings/deposit-order';
import { getCanonicalDeposit } from '@/lib/table-bookings/deposit';
import {
  getPayPalDepositCaptureBlockReason,
  payPalDepositCaptureBlockCode,
  payPalDepositCaptureBlockMessage,
} from '@/lib/table-bookings/paypal-deposit';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id: bookingId } = await params;

  return withApiAuth(
    async () => {
      const supabase = createAdminClient();

      // Fetch the booking. We pull `deposit_amount_locked`, `deposit_waived`,
      // and `booking_type` so the canonical-deposit reader can honour locked
      // amounts and waivers. Spec §7.3, §8.3.
      const { data: booking, error: fetchError } = await supabase
        .from('table_bookings')
        .select('id, customer_id, contact_email, party_size, status, payment_status, hold_expires_at, paypal_deposit_order_id, paypal_deposit_capture_id, deposit_amount, deposit_amount_locked, deposit_waived, booking_type, christmas_diner_count')
        .eq('id', bookingId)
        .single();

      if (fetchError || !booking) {
        if (fetchError) {
          logger.error('create-order: booking fetch failed', {
            error: new Error(fetchError.message),
            metadata: { bookingId, code: fetchError.code, details: fetchError.details },
          });
        }
        return NextResponse.json({ success: false, error: 'Booking not found', code: 'BOOKING_NOT_FOUND' }, { status: 404 });
      }

      // If already paid (payment completed), return 409
      if (booking.payment_status === 'completed') {
        return NextResponse.json(
          { success: false, error: 'Deposit has already been paid for this booking', code: 'DEPOSIT_ALREADY_PAID' },
          { status: 409 },
        );
      }

      // Only proceed if the booking is awaiting payment
      const awaitingDeposit =
        booking.status === 'pending_payment' || booking.payment_status === 'pending';

      if (!awaitingDeposit) {
        return NextResponse.json(
          { success: false, error: 'This booking does not require a deposit payment', code: 'DEPOSIT_NOT_REQUIRED' },
          { status: 400 },
        );
      }

      const blockReason = getPayPalDepositCaptureBlockReason(booking);
      if (blockReason) {
        return NextResponse.json(
          { success: false, error: payPalDepositCaptureBlockMessage(blockReason), code: payPalDepositCaptureBlockCode(blockReason) },
          { status: blockReason === 'hold_expired' ? 410 : 409 },
        );
      }

      // Read canonical deposit (locked > stored > computed). This stops
      // blind party_size * 10 recompute and honours
      // `deposit_amount_locked` for paid/refunded bookings. Spec §3 step 9,
      // §7.3, §7.4, §8.3.
      const depositAmount = getCanonicalDeposit(
        {
          party_size: booking.party_size,
          deposit_amount: booking.deposit_amount ?? null,
          deposit_amount_locked: booking.deposit_amount_locked ?? null,
          status: booking.status ?? null,
          payment_status: booking.payment_status ?? null,
          deposit_waived: booking.deposit_waived ?? null,
          // Christmas bookings owe a deposit at any party size, so a party of 6
          // must produce £60 here. Without this the order amount would be zero
          // and PayPal would refuse it.
          booking_type: booking.booking_type ?? null,
          // Only the people having Christmas dinner owe the Christmas deposit.
          christmas_diner_count: booking.christmas_diner_count ?? null,
        },
        booking.party_size,
      );
      if (!Number.isFinite(depositAmount) || depositAmount <= 0) {
        return NextResponse.json(
          { success: false, error: 'No deposit required for this booking.', code: 'DEPOSIT_NOT_REQUIRED' },
          { status: 400 },
        );
      }

      // Reuse the stored order only while PayPal can still take payment on it for the amount owed;
      // otherwise replace it (ensureTableDepositOrder, shared with the guest payment page).
      const ensured = await ensureTableDepositOrder(supabase, {
        bookingId,
        existingOrderId: booking.paypal_deposit_order_id ?? null,
        amount: depositAmount,
        currency: 'GBP',
        partySize: booking.party_size,
        customerId: booking.customer_id ?? null,
        contactEmail: booking.contact_email ?? null,
      });

      if (ensured.ok) {
        return NextResponse.json({ orderId: ensured.orderId });
      }

      if (ensured.reason === 'order_completed') {
        // The guest has paid on the stored order; the webhook or the sweep records it.
        return NextResponse.json(
          { success: false, error: 'Your payment has been received and is being confirmed.', code: 'DEPOSIT_ALREADY_PAID' },
          { status: 409 },
        );
      }

      if (ensured.reason === 'lookup_failed' || ensured.reason === 'clear_failed') {
        return NextResponse.json(
          { success: false, error: 'Failed to refresh PayPal order. Please try again.', code: 'PAYPAL_ORDER_FAILED' },
          { status: 502 },
        );
      }

      if (ensured.reason === 'persist_failed') {
        return NextResponse.json(
          { success: false, error: 'Order created but could not be saved. Please try again.', code: 'PAYPAL_ORDER_NOT_SAVED' },
          { status: 502 },
        );
      }

      {
        const err = ensured.error;
        // A guest on the website could not start paying, and nobody was told: the website only
        // shows them an error. Log it and tell the manager (at most once a day per booking). The
        // raw error is not logged or emailed: PayPal can echo the payer's details back in it, so
        // only its type and any status code are kept.
        const statusCode = (() => {
          const candidate = (err as { statusCode?: unknown; status?: unknown } | null) ?? {};
          const value = candidate.statusCode ?? candidate.status;
          return typeof value === 'number' ? value : null;
        })();
        const errorName = err instanceof Error ? err.name : typeof err;
        logger.error('create-order: PayPal order creation failed', {
          metadata: { bookingId, amount: depositAmount, errorName, statusCode },
        });
        // Bounded: the guest's answer never waits long for an email.
        await raceRequestAlert(
          alertMoneyNeedsAPerson(supabase, {
            domain: 'table_bookings',
            bookingId,
            kind: 'paypal_create_order_failed',
            ttlHours: 24,
            title: 'A guest could not start paying a table deposit',
            summary:
              'A guest on the website tried to pay the deposit for this booking and PayPal would not make the order, so they were shown an error. Check PayPal is working, and call the guest if the payment hold is close to running out. This email is sent at most once a day for the same booking.',
            context: {
              'Deposit': `£${depositAmount.toFixed(2)}`,
              'Party size': booking.party_size,
              'Error type': errorName,
              ...(statusCode !== null ? { 'Status code': statusCode } : {}),
            },
          }),
          'create-order',
          { bookingId },
        );
        return NextResponse.json(
          { success: false, error: 'Failed to create PayPal order. Please try again.', code: 'PAYPAL_ORDER_FAILED' },
          { status: 502 },
        );
      }
    },
    ['payments:capture'],
    request,
  );
}
