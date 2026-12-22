'use server'

import { assertWritable } from '@/lib/handover/readOnly'
import { getTodayIsoDate } from '@/lib/dateUtils'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { settleWrite } from '@/lib/supabase/settle-write'
import { PAYPAL_DEFAULT_CURRENCY, refundPayPalPayment } from '@/lib/paypal'
import { sendRefundNotification, type RefundSubject } from '@/lib/refund-notifications'
import {
  sendDepositRefundEmail,
  sendDepositPartRefundEmail,
  sendPrivateBookingRefundSentEmail,
} from '@/lib/email/private-booking-emails'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { resolveSeasonalDepositRefund } from '@/lib/table-bookings/deposit-refund'
import { readBookingPaymentLedger } from '@/lib/private-bookings/payment-ledger'
import { revalidatePath } from 'next/cache'
import { randomUUID } from 'crypto'
import { loadParkingMoneyRows, refundablePayments } from '@/lib/parking/balance'
import { keepParkingBalanceAfterRefund } from '@/lib/parking/payment-due'

type SourceType = 'private_booking' | 'table_booking' | 'parking'
type RefundMethod = 'paypal' | 'cash' | 'bank_transfer' | 'other'

const SOURCE_MODULE_MAP: Record<SourceType, string> = {
  private_booking: 'private_bookings',
  table_booking: 'table_bookings',
  parking: 'parking',
}

const REVALIDATE_PATHS: Record<SourceType, string> = {
  private_booking: '/private-bookings',
  table_booking: '/table-bookings',
  parking: '/parking',
}

/** How the refund email names the booking the money came off. */
const REFUND_SUBJECTS: Record<SourceType, RefundSubject> = {
  private_booking: 'private_booking',
  table_booking: 'table_booking',
  parking: 'parking',
}

const PAYPAL_REFUND_WINDOW_DAYS = 180

/**
 * Shown when the money has moved but the booking still reads as not refunded. Never an error: an
 * error tells staff the refund failed, and the obvious next step would be to refund again.
 */
const BOOKING_NOT_UPDATED_WARNING =
  'The refund went through, but the booking was not updated to show it. Do not refund again: ' +
  'tell the developer so the booking record can be corrected.'

/** Shown when PayPal moved the money but the refund row itself could not be recorded. */
const REFUND_NOT_RECORDED_WARNING =
  'The refund went through, but it was not recorded here. Do not refund again: ' +
  'tell the developer so the refund can be recorded.'

/** Same, for a refund PayPal accepted but has not finished. */
const PENDING_REFUND_NOT_RECORDED_WARNING =
  'The refund is pending at PayPal, but it was not recorded here. Do not refund again: ' +
  'tell the developer so the refund can be recorded.'

/**
 * Appended to a refund error when the refund row could not be marked failed. The row stays
 * pending and the next attempt reuses it, so staff should look at it before retrying.
 */
const STUCK_PENDING_SUFFIX =
  ' The refund record could not be marked as failed and still shows as pending: check it before trying again.'

interface SourceBookingData {
  id: string
  captureId: string | null
  captureDate: string | null
  originalAmount: number
  /**
   * What the booking's refund status is measured against, when that is not originalAmount: a
   * cancelled private hire's promised refund (BK-065), so it reads refunded once that is paid.
   */
  refundStatusBase?: number
  customerId: string | null
  customerName: string | null
  customerEmail: string | null
  customerPhone: string | null
  currency: string
  appliedInvoiceId?: string | null
  /**
   * The date the booking is for, and a reference the guest can quote. Loaded so the refund
   * email can name which booking the money came off: it used to say only the amount, which
   * told a guest with several bookings with us nothing at all.
   */
  bookingDate: string | null
  reference: string | null
  /** The parent booking id, so the refund email is logged against the booking. */
  parkingBookingId?: string | null
}

async function getAuthenticatedUser(): Promise<{ userId: string } | { error: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  return { userId: user.id }
}

async function checkRefundPermission(sourceType: SourceType, userId: string): Promise<boolean> {
  const permModule = SOURCE_MODULE_MAP[sourceType]
  return checkUserPermission(permModule as any, 'refund', userId)
}

async function loadSourceBooking(
  db: ReturnType<typeof createAdminClient>,
  sourceType: SourceType,
  sourceId: string
): Promise<SourceBookingData | null> {
  if (sourceType === 'private_booking') {
    const { data } = await db
      .from('private_bookings')
      .select('id, status, paypal_deposit_capture_id, deposit_paid_date, deposit_amount, refund_due_amount, customer_id, customer_name, contact_email, contact_phone, invoice_id, invoice_deposit_treatment, event_date')
      .eq('id', sourceId)
      .maybeSingle()
    if (!data) return null
    // A cancelled hire can owe back more than its deposit: the balance paid too (BK-065). The
    // money held is the cap; the refund promised decides when it reads refunded. The balance comes
    // from the same de-duplicated ledger the cancellation outcome reads, so a receipt against the
    // hire's invoice counts, and a deposit the invoice took (the applied-deposit guard below) does
    // not. If the ledger cannot be read this throws, and the refund is refused.
    let held = Number(data.deposit_amount) || 0
    if (data.status === 'cancelled') {
      const ledger = await readBookingPaymentLedger(sourceId)
      held = Math.round(((data.deposit_paid_date ? Number(data.deposit_amount) || 0 : 0) + ledger.balancePaymentsTotal) * 100) / 100
    }
    const promised = Number(data.refund_due_amount)
    return {
      id: data.id,
      captureId: data.paypal_deposit_capture_id,
      captureDate: data.deposit_paid_date,
      originalAmount: held,
      ...(data.status === 'cancelled' && Number.isFinite(promised) && promised > 0 ? { refundStatusBase: promised } : {}),
      customerId: data.customer_id ?? null,
      customerName: data.customer_name,
      customerEmail: data.contact_email,
      customerPhone: data.contact_phone,
      currency: PAYPAL_DEFAULT_CURRENCY,
      appliedInvoiceId: data.invoice_deposit_treatment === 'deducted' ? data.invoice_id : null,
      bookingDate: data.event_date ?? null,
      reference: null,
    }
  }

  if (sourceType === 'table_booking') {
    const { data } = await db
      .from('table_bookings')
      .select('id, paypal_deposit_capture_id, card_capture_completed_at, deposit_amount, deposit_amount_locked, customer_id, booking_date, booking_reference, customers(first_name, last_name, email, mobile_e164)')
      .eq('id', sourceId)
      .maybeSingle()
    if (!data) return null
    const customer = (data as any).customers
    return {
      id: data.id,
      captureId: data.paypal_deposit_capture_id,
      captureDate: data.card_capture_completed_at,
      originalAmount: Number(data.deposit_amount_locked ?? data.deposit_amount) || 0,
      customerId: data.customer_id ?? null,
      customerName: customer ? `${customer.first_name} ${customer.last_name}`.trim() : null,
      customerEmail: customer?.email ?? null,
      customerPhone: customer?.mobile_e164 ?? null,
      currency: PAYPAL_DEFAULT_CURRENCY,
      bookingDate: data.booking_date ?? null,
      reference: data.booking_reference ?? null,
    }
  }

  if (sourceType === 'parking') {
    const { data } = await db
      .from('parking_booking_payments')
      .select('id, transaction_id, paid_at, amount, currency, booking_id, parking_bookings(customer_id, customer_first_name, customer_last_name, customer_email, customer_mobile, start_at, reference)')
      .eq('id', sourceId)
      .maybeSingle()
    if (!data) return null
    const booking = (data as any).parking_bookings
    const firstName = typeof booking?.customer_first_name === 'string' ? booking.customer_first_name.trim() : ''
    const lastName = typeof booking?.customer_last_name === 'string' ? booking.customer_last_name.trim() : ''
    const customerName = [firstName, lastName].filter(Boolean).join(' ') || null
    return {
      id: data.id,
      captureId: data.transaction_id,
      captureDate: data.paid_at,
      originalAmount: Number(data.amount) || 0,
      customerId: booking?.customer_id ?? null,
      customerName,
      customerEmail: booking?.customer_email ?? null,
      customerPhone: booking?.customer_mobile ?? null,
      currency: (data.currency || PAYPAL_DEFAULT_CURRENCY).toUpperCase(),
      bookingDate: booking?.start_at ?? null,
      reference: booking?.reference ?? null,
      parkingBookingId: (data as any).booking_id ?? null,
    }
  }

  return null
}

/**
 * A manager overriding the seasonal refund cutoff. The reason is required, because "the rule said
 * no and a named manager overrode it, for this reason" is the thing that has to be on the record.
 */
export type RefundPolicyOverride = {
  overrideRefundPolicy?: boolean
  overrideReason?: string
}

/**
 * Extra options for a refund made by another server action rather than the refund dialog.
 *
 * - `requestKey`: a UUID the caller derives from its own operation (the parking date change uses
 *   its changeId plus the payment id). A second call with the same key replays the first refund
 *   instead of moving more money: a completed refund is returned as it is, a pending one is resumed
 *   with the same PayPal-Request-Id.
 * - `skipCustomerNotification`: the caller tells the customer itself (one change, one message), so
 *   the generic refund notice is not sent and the row records `notification_status = 'skipped'`.
 */
export type RefundCallOptions = RefundPolicyOverride & {
  requestKey?: string
  skipCustomerNotification?: boolean
}

type ReplayedRefund = { id: string; status: string } | null

/** A refund already made under this caller key, if any. Failed attempts do not count. */
async function findRefundByRequestKey(
  db: ReturnType<typeof createAdminClient>,
  sourceType: SourceType,
  sourceId: string,
  requestKey: string | undefined
): Promise<ReplayedRefund> {
  if (!requestKey) return null
  const { data, error } = await db
    .from('payment_refunds')
    .select('id, status')
    .eq('source_type', sourceType)
    .eq('source_id', sourceId)
    .eq('paypal_request_id', requestKey)
    .in('status', ['completed', 'pending'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  // Failing to read is not proof there is no earlier refund: refuse rather than risk a second one.
  if (error) throw new Error(`Could not check for an earlier refund: ${error.message}`)
  return data ? { id: data.id, status: data.status } : null
}

/**
 * Enforces the refund promise a guest was actually shown when they paid a seasonal deposit.
 *
 * Until now that promise was generated by `describeRefundPolicy`, served to the website, printed
 * on the booking, and enforced by absolutely nothing: a refund inside the window went through
 * exactly like one outside it. The terms are read from the BOOKING's snapshot, never from
 * `booking_periods`, so editing or archiving a period cannot retrospectively change what someone
 * was promised.
 *
 * Bookings with no seasonal snapshot are ordinary large-group deposits and are left completely
 * alone: they never carried this promise and their behaviour is unchanged.
 */
async function enforceSeasonalRefundPolicy(
  db: ReturnType<typeof createAdminClient>,
  sourceType: SourceType,
  sourceId: string,
  userId: string,
  reason: string,
  options?: RefundPolicyOverride,
): Promise<{ error?: string }> {
  if (sourceType !== 'table_booking') return {}

  const { data: bookingTerms, error: bookingTermsError } = await db
    .from('table_bookings')
    .select('booking_date, deposit_refund_cutoff_days, deposit_refund_policy, booking_period_code, booking_period_name')
    .eq('id', sourceId)
    .maybeSingle()

  // FAIL CLOSED. An unreadable snapshot is not evidence that there is no promise to keep, and the
  // obvious trigger is a stale PostgREST schema cache in the minutes after this migration lands.
  // Letting that read as "no seasonal terms" would wave through exactly the refunds this check
  // exists to stop, with no override and no audit row.
  if (bookingTermsError) {
    return {
      error:
        'The refund terms on this booking could not be read, so nothing was refunded. Try again in ' +
        'a moment, and if it keeps happening check the booking before refunding by hand.',
    }
  }

  const cutoff = bookingTerms?.deposit_refund_cutoff_days
  if (!bookingTerms || cutoff === null || cutoff === undefined) return {}

  const decision = resolveSeasonalDepositRefund({
    bookingDate: bookingTerms.booking_date,
    refundCutoffDays: Number(cutoff),
    // Entitlement is all we need here; the manager has already typed the amount.
    depositAmount: 0,
  })

  if (decision.entitled) return {}

  if (options?.overrideRefundPolicy !== true) {
    return {
      error:
        `${decision.reason} ` +
        'To refund it anyway, use the manager override and give a reason.',
    }
  }

  const overrideReason = (options.overrideReason || '').trim()
  if (!overrideReason) {
    return { error: 'A manager override needs a reason, which is recorded against the refund.' }
  }

  await logAuditEvent({
    user_id: userId,
    operation_type: 'update',
    resource_type: 'table_booking',
    resource_id: sourceId,
    operation_status: 'success',
    additional_info: {
      action: 'seasonal_refund_policy_override',
      booking_period_code: bookingTerms.booking_period_code ?? null,
      booking_period_name: bookingTerms.booking_period_name ?? null,
      refund_cutoff_days: decision.cutoffDays,
      days_before_booking: decision.daysBefore,
      policy_shown_to_guest: bookingTerms.deposit_refund_policy ?? null,
      refund_reason: reason,
      override_reason: overrideReason,
    },
  })

  return {}
}

function isCaptureExpired(captureDate: string | null): boolean {
  if (!captureDate) return false
  const capture = new Date(captureDate)
  const now = new Date()
  const diffDays = (now.getTime() - capture.getTime()) / (1000 * 60 * 60 * 24)
  return diffDays > PAYPAL_REFUND_WINDOW_DAYS
}

/**
 * True when the completed refunds across every paid payment on a parking booking reach the total
 * paid across them. Shared with the PayPal refund webhook so both agree when a booking is refunded.
 */
async function isParkingBookingFullyRefunded(
  db: ReturnType<typeof createAdminClient>,
  bookingId: string
): Promise<boolean> {
  const { data: payments, error } = await db
    .from('parking_booking_payments')
    .select('id, amount')
    .eq('booking_id', bookingId)
    .eq('status', 'paid')
  if (error || !Array.isArray(payments) || payments.length === 0) return false
  const totalPaid = payments.reduce((sum: number, payment: { amount: unknown }) => sum + Number(payment.amount || 0), 0)
  const { data: refunds, error: refundsError } = await db
    .from('payment_refunds')
    .select('amount')
    .eq('source_type', 'parking')
    .in('source_id', payments.map((payment: { id: string }) => payment.id))
    .eq('status', 'completed')
  if (refundsError || !Array.isArray(refunds)) return false
  const totalRefunded = refunds.reduce((sum: number, refund: { amount: unknown }) => sum + Number(refund.amount || 0), 0)
  return Math.round(totalRefunded * 100) >= Math.round(totalPaid * 100)
}

/**
 * Reconcile the booking with the refunds now recorded against it.
 *
 * Returns whether the booking itself was cancelled, so the guest can be told. A full parking
 * refund cancels the booking (below) and the guest used to be told only that money was coming
 * back; somebody could have driven to Heathrow expecting a space.
 *
 * Also returns whether the booking's refund status was recorded. False means the money moved but
 * the booking still reads as not refunded (a table booking still reads as paid to the deposit
 * checks), and the caller must tell staff so nobody refunds it a second time.
 */
async function updateRefundStatus(
  db: ReturnType<typeof createAdminClient>,
  sourceType: SourceType,
  sourceId: string,
  originalAmount: number
): Promise<{ bookingCancelled: boolean; recorded: boolean }> {
  // Sum all completed refunds
  const { data: refunds, error: refundsError } = await db
    .from('payment_refunds')
    .select('amount')
    .eq('source_type', sourceType)
    .eq('source_id', sourceId)
    .eq('status', 'completed')

  // Without the earlier refunds a full refund would be summed as partial and written as
  // 'partially_refunded'. Write nothing rather than a wrong status.
  if (refundsError) {
    console.error('[payment_refunds] Reading completed refunds to set the booking refund status failed; the refund itself went through', {
      sourceType,
      sourceId,
      code: refundsError.code ?? null,
      message: refundsError.message,
      details: refundsError.details ?? null,
      hint: refundsError.hint ?? null,
    })
    return { bookingCancelled: false, recorded: false }
  }

  const totalRefunded = (refunds || []).reduce((sum: number, r: any) => sum + Number(r.amount), 0)
  const status = totalRefunded >= originalAmount ? 'refunded' : 'partially_refunded'
  let recorded = true

  if (sourceType === 'private_booking') {
    recorded = await settleWrite(
      db.from('private_bookings').update({ deposit_refund_status: status }).eq('id', sourceId),
      {
        table: 'private_bookings',
        what: 'Recording the deposit refund status',
        ids: { bookingId: sourceId, status },
        note: 'the refund itself went through',
      }
    )
    // BK-062: a refund after the event closes the deposit's post-event step too, which the nightly
    // job set to 'awaiting_inspection' and nothing ever cleared. A cancelled booking has none.
    // Never fails the refund: it has already gone.
    try {
      const { error: postEventError } = await db
        .from('private_bookings')
        .update({ post_event_status: status === 'refunded' ? 'complete' : 'refund_processed' })
        .eq('id', sourceId)
        .in('status', ['confirmed', 'completed'])
        .lte('event_date', getTodayIsoDate())
      if (postEventError) throw new Error(postEventError.message)
    } catch (postEventError) {
      console.error('[payment_refunds] Recording the post-event deposit step failed; the refund itself went through', {
        sourceId,
        message: postEventError instanceof Error ? postEventError.message : String(postEventError),
      })
    }
  } else if (sourceType === 'table_booking') {
    // Both columns, not just the refund one. `payment_status` left at 'completed' means a
    // fully refunded booking still reads as paid to hasUnpaidRequiredDeposit and to the
    // deposit-timeout cron's hasCapturedDeposit, so the venue believes it holds money it
    // has already returned. The parking branch below already reconciles its parent; table
    // bookings were left out of that same fix.
    recorded = await settleWrite(
      db
        .from('table_bookings')
        .update({
          deposit_refund_status: status,
          payment_status: status === 'refunded' ? 'refunded' : 'partial_refund',
          updated_at: new Date().toISOString(),
        })
        .eq('id', sourceId),
      {
        table: 'table_bookings',
        what: 'Recording the deposit refund status',
        ids: { bookingId: sourceId, status },
        note: 'the refund itself went through',
      }
    )
  } else if (sourceType === 'parking') {
    recorded = await settleWrite(
      db.from('parking_booking_payments').update({ refund_status: status }).eq('id', sourceId),
      {
        table: 'parking_booking_payments',
        what: 'Recording the parking payment refund status',
        ids: { paymentId: sourceId, status },
        note: 'the refund itself went through',
      }
    )

    // The booking itself is only refunded, and cancelled, once refunds across ALL its paid payments
    // reach what was paid across them. A booking extended after a date change holds two payments,
    // and refunding the top-up in full must not cancel a live booking (spec section 7). Each row's
    // own refund_status above stays per row.
    if (status === 'refunded') {
      const { data: paymentRow } = await db
        .from('parking_booking_payments')
        .select('booking_id')
        .eq('id', sourceId)
        .maybeSingle()

      if (paymentRow?.booking_id) {
        const fullyRefunded = await isParkingBookingFullyRefunded(db, paymentRow.booking_id)
        if (!fullyRefunded) {
          return { bookingCancelled: false, recorded }
        }
        // Cancel the booking as well as marking it refunded. Capacity counts
        // bookings in 'pending_payment' and 'confirmed', so a fully refunded
        // booking left as 'confirmed' went on occupying a space nobody had paid
        // for, and the car park could not be resold to that slot.
        const { error: cancelError } = await db
          .from('parking_bookings')
          .update({
            payment_status: 'refunded',
            status: 'cancelled',
            cancelled_at: new Date().toISOString(),
          })
          .eq('id', paymentRow.booking_id)

        return { bookingCancelled: !cancelError, recorded }
      }
    }
  }

  return { bookingCancelled: false, recorded }
}

/**
 * Tell the guest what has happened to their money.
 *
 * A completed booking gets the post-event deposit notice (SOP §25.7-8). A cancelled booking gets
 * the confirmation its cancellation email promised ("we'll refund £150 within 10 working days and
 * confirm once it's on the way"), which nothing used to send, least of all for a cash or bank
 * transfer refund (review PB-BR-4).
 *
 * Every figure comes from the completed refunds on the booking, not from the payment in front of
 * it. A £250 deposit returned as £100 then £150 produced two emails, one claiming £150 of
 * deductions and the next £100, when the guest had the whole £250 back (review PB-4).
 *
 * The staff reason is not passed on: the refund dialog labels it "internal only" and it was being
 * emailed verbatim and unescaped (review PB-6).
 *
 * Returns true when the guest was emailed, so the generic refund notice can stand down
 * (review PB-19). Fire-and-forget: a failure here never fails the refund.
 */
async function sendPrivateBookingRefundEmailSideEffect(
  db: ReturnType<typeof createAdminClient>,
  sourceType: SourceType,
  sourceId: string,
  refundAmount: number,
  refundMethod: string,
): Promise<boolean> {
  if (sourceType !== 'private_booking') return false
  try {
    const { data: pb } = await db
      .from('private_bookings')
      .select('id, status, customer_id, contact_email, customer_first_name, customer_name, event_date, event_type, deposit_amount, date_tbd, internal_notes')
      .eq('id', sourceId)
      .maybeSingle()
    if (!pb?.contact_email) return false
    if (pb.status !== 'completed' && pb.status !== 'cancelled') return false

    const { data: refunds, error: refundsError } = await db
      .from('payment_refunds')
      .select('amount')
      .eq('source_type', 'private_booking')
      .eq('source_id', sourceId)
      .eq('status', 'completed')
    // Without the full picture the email would have to guess at the deductions, which is the bug
    // this replaces. Say nothing rather than guess; the refund itself is unaffected.
    if (refundsError) return false
    const totalRefunded =
      Math.round((refunds ?? []).reduce((sum: number, r: { amount: unknown }) => sum + Number(r.amount), 0) * 100) / 100

    const guest = {
      id: pb.id,
      customer_id: pb.customer_id,
      contact_email: pb.contact_email,
      customer_first_name: pb.customer_first_name,
      customer_name: pb.customer_name,
      event_date: pb.event_date,
      event_type: pb.event_type,
      date_tbd: (pb as { date_tbd?: boolean | null }).date_tbd ?? null,
      internal_notes: (pb as { internal_notes?: string | null }).internal_notes ?? null,
    }

    if (pb.status === 'cancelled') {
      await sendPrivateBookingRefundSentEmail({ ...guest, refund_amount: refundAmount, refund_method: refundMethod })
      return true
    }

    const deposit = Number(pb.deposit_amount ?? 0)
    if (deposit > 0 && totalRefunded + 0.005 < deposit) {
      await sendDepositPartRefundEmail({
        ...guest,
        deposit_amount: deposit,
        refund_amount: refundAmount,
        total_refunded: totalRefunded,
      })
    } else {
      await sendDepositRefundEmail({
        ...guest,
        refund_amount: refundAmount,
        total_refunded: totalRefunded > 0 ? totalRefunded : refundAmount,
      })
    }
    return true
  } catch {
    // Fire-and-forget: email failure must never fail the refund itself.
    return false
  }
}

type PayPalRefundResult = { success?: boolean; refundId?: string; pending?: boolean; replayed?: boolean; message?: string; warning?: string; error?: string }

/**
 * A parking refund on a live booking must not turn into a debt: see keepParkingBalanceAfterRefund.
 * Runs once per refund that went through (not for a replay of one already made).
 */
async function afterParkingRefund(sourceType: SourceType, sourceId: string, amount: number, result: { success?: boolean; replayed?: boolean }) {
  if (sourceType !== 'parking' || !result.success || result.replayed) return
  await keepParkingBalanceAfterRefund(createAdminClient(), { paymentId: sourceId, refundAmount: amount })
}

export async function processPayPalRefund(
  sourceType: SourceType,
  sourceId: string,
  amount: number,
  reason: string,
  options?: RefundCallOptions
): Promise<PayPalRefundResult> {
  assertWritable('privateHire')
  const result = await processPayPalRefundInner(sourceType, sourceId, amount, reason, options)
  await afterParkingRefund(sourceType, sourceId, amount, result)
  return result
}

async function processPayPalRefundInner(
  sourceType: SourceType,
  sourceId: string,
  amount: number,
  reason: string,
  options?: RefundCallOptions
): Promise<PayPalRefundResult> {
  // 1. Auth
  const auth = await getAuthenticatedUser()
  if ('error' in auth) return { error: auth.error }
  const { userId } = auth

  // 2. Permission
  const hasPermission = await checkRefundPermission(sourceType, userId)
  if (!hasPermission) return { error: 'Insufficient permission to process refunds' }

  const db = createAdminClient()

  // 3. Load booking
  let booking: SourceBookingData | null
  try {
    booking = await loadSourceBooking(db, sourceType, sourceId)
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not load the booking' }
  }
  if (!booking) return { error: 'Booking not found' }
  if (booking.appliedInvoiceId) {
    return { error: 'This deposit has been applied to the invoice. Resolve the invoice credit before refunding it as a separate deposit.' }
  }

  // 3b. The seasonal refund promise, enforced rather than merely displayed.
  const policyCheck = await enforceSeasonalRefundPolicy(db, sourceType, sourceId, userId, reason, options)
  if (policyCheck.error) return { error: policyCheck.error }

  // 4. Validate capture exists
  if (!booking.captureId) return { error: 'No PayPal payment to refund. Use manual refund instead.' }

  // 5. Validate capture date within 180-day window
  if (isCaptureExpired(booking.captureDate)) {
    return { error: 'PayPal refund window expired (180 days). Use manual refund instead.' }
  }

  // 6. Check for existing pending PayPal refund row (stable idempotency key across retries)
  let refundRowId: string
  let paypalRequestId: string

  // 6a. A caller's own key: a completed refund under it is replayed, never repeated. Without this a
  //     retry after COMPLETED reserved a second row, PayPal replayed the same refund id, and the
  //     unique index on paypal_refund_id left the second row pending, counted as refunded, forever.
  let keyed: ReplayedRefund
  try {
    keyed = await findRefundByRequestKey(db, sourceType, sourceId, options?.requestKey)
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not check for an earlier refund' }
  }
  if (keyed?.status === 'completed') {
    return { success: true, refundId: keyed.id, replayed: true }
  }

  const { data: existingPending } = keyed
    ? { data: { id: keyed.id, paypal_request_id: options!.requestKey! } }
    : await db
        .from('payment_refunds')
        .select('id, paypal_request_id')
        .eq('source_type', sourceType)
        .eq('source_id', sourceId)
        .eq('status', 'pending')
        .eq('refund_method', 'paypal')
        .maybeSingle()

  if (existingPending) {
    // Reuse the existing pending row and its PayPal-Request-Id for idempotent retries
    refundRowId = existingPending.id
    paypalRequestId = existingPending.paypal_request_id
  } else {
    // 7. Atomic balance check + row insertion via RPC (advisory lock held for entire transaction)
    paypalRequestId = options?.requestKey ?? randomUUID()
    const { data: reserveResult, error: reserveError } = await db.rpc('reserve_refund_balance', {
      p_source_type: sourceType,
      p_source_id: sourceId,
      p_original_amount: booking.originalAmount,
      p_amount: amount,
      p_refund_method: 'paypal',
      p_reason: reason,
      p_initiated_by: userId,
      p_paypal_capture_id: booking.captureId,
      p_paypal_request_id: paypalRequestId,
    })

    if (reserveError) {
      // The RPC raises an exception if amount exceeds balance
      if (reserveError.message.includes('exceeds refundable balance')) {
        return { error: `Amount exceeds refundable balance` }
      }
      return { error: `Balance reservation failed: ${reserveError.message}` }
    }

    const row = Array.isArray(reserveResult) ? reserveResult[0] : reserveResult
    if (!row?.refund_id) return { error: 'Failed to create refund record' }
    refundRowId = row.refund_id
  }

  // Recorded at once, so a refund that completes later (a PENDING one settled by the webhook) is
  // already marked as told-by-the-caller and nothing sends the generic notice for it.
  if (options?.skipCustomerNotification) {
    await settleWrite(
      db.from('payment_refunds').update({ notification_status: 'skipped' }).eq('id', refundRowId),
      {
        table: 'payment_refunds',
        what: 'Recording that the caller tells the customer about this refund',
        ids: { refundId: refundRowId },
      }
    )
  }

  const refundRow = { id: refundRowId }

  // 8. Call PayPal — separate the API call from post-processing so a parsing
  //    error after a successful refund doesn't mark the row as "failed" while
  //    money has already left the account.
  let result: Awaited<ReturnType<typeof refundPayPalPayment>>
  try {
    result = await refundPayPalPayment(booking.captureId, amount, paypalRequestId, booking.currency)
  } catch (err) {
    // PayPal API actually rejected the refund — safe to mark as failed
    const errorMessage = err instanceof Error ? err.message : 'Unknown error'

    const markedFailed = await settleWrite(
      db.from('payment_refunds').update({
        status: 'failed',
        failed_at: new Date().toISOString(),
        failure_message: errorMessage,
      }).eq('id', refundRow.id),
      {
        table: 'payment_refunds',
        what: 'Recording the refund as failed',
        ids: { refundId: refundRow.id, sourceType, sourceId },
        note: 'PayPal rejected the refund, so no money moved',
      }
    )

    await logAuditEvent({
      user_id: userId,
      operation_type: 'refund',
      resource_type: sourceType,
      resource_id: sourceId,
      operation_status: 'failure',
      error_message: errorMessage,
      additional_info: { refund_id: refundRow.id, amount, method: 'paypal' },
    })

    return {
      error:
        `PayPal refund failed: ${errorMessage}. You can try again or use manual refund.` +
        (markedFailed ? '' : STUCK_PENDING_SUFFIX),
    }
  }

  // PayPal returned a response (2xx) — money may have moved. From here,
  // any error is a local bookkeeping issue, NOT a reason to mark as failed.
  try {
    if (result.currency && result.currency !== booking.currency) {
      throw new Error(`PayPal refund currency mismatch: expected ${booking.currency}, got ${result.currency}`)
    }

    if (result.status === 'COMPLETED') {
      const { error: completedUpdateError } = await db.from('payment_refunds').update({
        status: 'completed',
        paypal_refund_id: result.refundId,
        paypal_status: 'COMPLETED',
        completed_at: new Date().toISOString(),
      }).eq('id', refundRow.id)

      if (completedUpdateError) {
        console.error('Refund processed at PayPal but local status update failed:', completedUpdateError.message)
        return { success: true, refundId: refundRow.id, warning: 'Refund processed at PayPal but local status update failed. Please refresh.' }
      }

      // Awaited, not fired and forgotten, for two reasons: its answer decides whether the generic
      // refund notice goes out at all, and the reconciled result below tells that notice whether
      // the booking was cancelled. A completed private booking used to get both emails, the
      // itemised deposit one and the generic one, disagreeing with each other (review PB-19).
      const reconciled = await updateRefundStatus(db, sourceType, sourceId, booking.refundStatusBase ?? booking.originalAmount)
      // 'paypal' is the method, not the staff reason: the reason is labelled internal only in the
      // refund dialog and was reaching the guest verbatim (review PB-6).
      const privateBookingEmailSent = options?.skipCustomerNotification
        ? false
        : await sendPrivateBookingRefundEmailSideEffect(db, sourceType, sourceId, amount, 'paypal')

      let notificationStatus: string | null = null
      if (options?.skipCustomerNotification) {
        // The caller's own message names the refund (the parking date change). One change, one text.
        notificationStatus = 'skipped'
      } else if (privateBookingEmailSent) {
        // The booking's own email has gone, with the booking's details, the venue's number and the
        // guest's first name. The generic notice had none of those and was logged against no
        // booking, so two emails arrived saying different things (review PB-19).
        notificationStatus = 'email_sent'
      } else if (booking.customerName) {
        notificationStatus = await sendRefundNotification({
          customerId: booking.customerId,
          customerName: booking.customerName,
          email: booking.customerEmail,
          phone: booking.customerPhone,
          amount,
          context: {
            subject: REFUND_SUBJECTS[sourceType],
            bookingDate: booking.bookingDate,
            reference: booking.reference,
            bookingCancelled: reconciled.bookingCancelled,
          },
          tableBookingId: sourceType === 'table_booking' ? sourceId : null,
          privateBookingId: sourceType === 'private_booking' ? sourceId : null,
          parkingBookingId: booking.parkingBookingId ?? null,
          refundId: refundRow.id,
        })
      } else {
        notificationStatus = 'skipped'
      }
      await settleWrite(
        db.from('payment_refunds').update({ notification_status: notificationStatus }).eq('id', refundRow.id),
        {
          table: 'payment_refunds',
          what: 'Recording the refund notification status',
          ids: { refundId: refundRow.id, notificationStatus },
          note: 'the refund itself went through',
        }
      )

      await logAuditEvent({
        user_id: userId,
        operation_type: 'refund',
        resource_type: sourceType,
        resource_id: sourceId,
        operation_status: 'success',
        additional_info: {
          refund_id: refundRow.id,
          paypal_refund_id: result.refundId,
          amount,
          method: 'paypal',
          notification_status: notificationStatus,
        },
      })

      revalidatePath(REVALIDATE_PATHS[sourceType])
      if (!reconciled.recorded) {
        return { success: true, refundId: refundRow.id, warning: BOOKING_NOT_UPDATED_WARNING }
      }
      return { success: true, refundId: refundRow.id }
    }

    if (result.status === 'PENDING') {
      const { error: pendingUpdateError } = await db.from('payment_refunds').update({
        paypal_refund_id: result.refundId,
        paypal_status: 'PENDING',
        paypal_status_details: result.statusDetails || null,
      }).eq('id', refundRow.id)

      if (pendingUpdateError) {
        console.error('Refund pending at PayPal but local status update failed:', pendingUpdateError.message)
      }

      await logAuditEvent({
        user_id: userId,
        operation_type: 'refund',
        resource_type: sourceType,
        resource_id: sourceId,
        operation_status: 'success',
        additional_info: {
          refund_id: refundRow.id,
          paypal_refund_id: result.refundId,
          amount,
          method: 'paypal',
          paypal_status: 'PENDING',
          status_details: result.statusDetails,
        },
      })

      revalidatePath(REVALIDATE_PATHS[sourceType])
      return {
        success: true,
        refundId: refundRow.id,
        pending: true,
        message: 'Refund initiated but pending at PayPal — status will update automatically.',
      }
    }

    // FAILED or CANCELLED status from PayPal
    const markedFailed = await settleWrite(
      db.from('payment_refunds').update({
        status: 'failed',
        paypal_refund_id: result.refundId,
        paypal_status: result.status,
        failed_at: new Date().toISOString(),
        failure_message: `PayPal returned status: ${result.status}`,
      }).eq('id', refundRow.id),
      {
        table: 'payment_refunds',
        what: 'Recording the refund as failed',
        ids: { refundId: refundRow.id, paypalStatus: result.status },
      }
    )

    return {
      error:
        `PayPal refund returned status: ${result.status}. You can try again or use manual refund.` +
        (markedFailed ? '' : STUCK_PENDING_SUFFIX),
    }
  } catch (postProcessErr) {
    // PayPal succeeded but local bookkeeping failed — DO NOT mark as failed
    const errorMessage = postProcessErr instanceof Error ? postProcessErr.message : 'Unknown error'
    console.error('PayPal refund succeeded but post-processing failed:', errorMessage)

    const normalizedStatus = String(result.status || '').toUpperCase()
    const fallbackUpdate =
      normalizedStatus === 'COMPLETED'
        ? {
            status: 'completed',
            paypal_status: 'COMPLETED',
            completed_at: new Date().toISOString(),
            failure_message: `Post-processing error: ${errorMessage}`,
          }
        : normalizedStatus === 'PENDING'
          ? {
              status: 'pending',
              paypal_status: 'PENDING',
              paypal_status_details: result.statusDetails || null,
              failure_message: `Post-processing error: ${errorMessage}`,
            }
          : {
              status: 'failed',
              paypal_status: normalizedStatus || result.status,
              failed_at: new Date().toISOString(),
              failure_message: `PayPal returned ${result.status}; post-processing error: ${errorMessage}`,
            }

    const fallbackRecorded = await settleWrite(db.from('payment_refunds').update(fallbackUpdate).eq('id', refundRow.id), {
      table: 'payment_refunds',
      what: 'Recording the refund outcome after post-processing failed',
      ids: { refundId: refundRow.id, status: fallbackUpdate.status },
      note: 'PayPal accepted the refund request',
    })

    await logAuditEvent({
      user_id: userId,
      operation_type: 'refund',
      resource_type: sourceType,
      resource_id: sourceId,
      operation_status: 'success',
      additional_info: {
        refund_id: refundRow.id,
        amount,
        method: 'paypal',
        warning: `Post-processing failed: ${errorMessage}`,
      },
    })

    revalidatePath(REVALIDATE_PATHS[sourceType])
    if (normalizedStatus === 'PENDING') {
      return {
        success: true,
        refundId: refundRow.id,
        pending: true,
        warning: fallbackRecorded
          ? 'Refund is pending at PayPal but some local updates may have failed. Please refresh.'
          : PENDING_REFUND_NOT_RECORDED_WARNING,
      }
    }

    if (normalizedStatus !== 'COMPLETED') {
      return {
        error:
          `PayPal refund returned status: ${result.status}. Some local updates may have failed.` +
          (fallbackRecorded ? '' : STUCK_PENDING_SUFFIX),
      }
    }

    return {
      success: true,
      refundId: refundRow.id,
      warning: fallbackRecorded
        ? 'Refund processed at PayPal but some local updates may have failed. Please refresh.'
        : REFUND_NOT_RECORDED_WARNING,
    }
  }
}

type ManualRefundResult = { success?: boolean; refundId?: string; replayed?: boolean; warning?: string; error?: string }

export async function processManualRefund(
  sourceType: SourceType,
  sourceId: string,
  amount: number,
  reason: string,
  refundMethod: 'cash' | 'bank_transfer' | 'other',
  options?: RefundCallOptions
): Promise<ManualRefundResult> {
  assertWritable('privateHire')
  const result = await processManualRefundInner(sourceType, sourceId, amount, reason, refundMethod, options)
  await afterParkingRefund(sourceType, sourceId, amount, result)
  return result
}

async function processManualRefundInner(
  sourceType: SourceType,
  sourceId: string,
  amount: number,
  reason: string,
  refundMethod: 'cash' | 'bank_transfer' | 'other',
  options?: RefundCallOptions
): Promise<ManualRefundResult> {
  // 0. Validate method — PayPal refunds must use processPayPalRefund (runtime guard against API misuse)
  if ((refundMethod as string) === 'paypal') return { error: 'Use PayPal refund for PayPal payments' }

  // 1. Auth
  const auth = await getAuthenticatedUser()
  if ('error' in auth) return { error: auth.error }
  const { userId } = auth

  // 2. Permission
  const hasPermission = await checkRefundPermission(sourceType, userId)
  if (!hasPermission) return { error: 'Insufficient permission to process refunds' }

  const db = createAdminClient()

  // 3. Load booking
  let booking: SourceBookingData | null
  try {
    booking = await loadSourceBooking(db, sourceType, sourceId)
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not load the booking' }
  }
  if (!booking) return { error: 'Booking not found' }
  if (booking.appliedInvoiceId) {
    return { error: 'This deposit has been applied to the invoice. Resolve the invoice credit before refunding it as a separate deposit.' }
  }

  // 3b. The same seasonal promise applies however the money goes back. Handing cash across the bar
  // inside the window is exactly as much a breach of the stated terms as a PayPal refund is.
  const policyCheck = await enforceSeasonalRefundPolicy(db, sourceType, sourceId, userId, reason, options)
  if (policyCheck.error) return { error: policyCheck.error }

  // 3c. A caller's key that already has a refund is replayed, not repeated.
  let keyed: ReplayedRefund
  try {
    keyed = await findRefundByRequestKey(db, sourceType, sourceId, options?.requestKey)
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not check for an earlier refund' }
  }
  if (keyed) {
    return { success: true, refundId: keyed.id, replayed: true }
  }

  // 4. Atomic balance check + row insertion via RPC
  const { data: reserveResult, error: reserveError } = await db.rpc('reserve_refund_balance', {
    p_source_type: sourceType,
    p_source_id: sourceId,
    p_original_amount: booking.originalAmount,
    p_amount: amount,
    p_refund_method: refundMethod,
    p_reason: reason,
    p_initiated_by: userId,
    ...(options?.requestKey ? { p_paypal_request_id: options.requestKey } : {}),
  })

  if (reserveError) {
    if (reserveError.message.includes('exceeds refundable balance')) {
      return { error: `Amount exceeds refundable balance` }
    }
    return { error: `Balance reservation failed: ${reserveError.message}` }
  }

  const row = Array.isArray(reserveResult) ? reserveResult[0] : reserveResult
  if (!row?.refund_id) return { error: 'Failed to create refund record' }

  // 5. Mark as completed immediately (manual refunds are instant)
  const { error: completeError } = await db
    .from('payment_refunds')
    .update({
      status: 'completed',
      completed_at: new Date().toISOString(),
      ...(options?.skipCustomerNotification ? { notification_status: 'skipped' } : {}),
    })
    .eq('id', row.refund_id)

  if (completeError) return { error: `Failed to complete refund record: ${completeError.message}` }

  const refundRow = { id: row.refund_id }

  // 6. Update booking refund status
  const reconciled = await updateRefundStatus(db, sourceType, sourceId, booking.refundStatusBase ?? booking.originalAmount)
  if (!options?.skipCustomerNotification) {
    await sendPrivateBookingRefundEmailSideEffect(db, sourceType, sourceId, amount, refundMethod)
  }

  // 7. Audit
  await logAuditEvent({
    user_id: userId,
    operation_type: 'refund',
    resource_type: sourceType,
    resource_id: sourceId,
    operation_status: 'success',
    additional_info: {
      refund_id: refundRow.id,
      amount,
      method: refundMethod,
    },
  })

  revalidatePath(REVALIDATE_PATHS[sourceType])
  if (!reconciled.recorded) {
    return { success: true, refundId: refundRow.id, warning: BOOKING_NOT_UPDATED_WARNING }
  }
  return { success: true, refundId: refundRow.id }
}

export async function getRefundHistory(
  sourceType: SourceType,
  sourceId: string
): Promise<{ data?: any[]; error?: string }> {
  // Auth check — view permission on the domain
  const auth = await getAuthenticatedUser()
  if ('error' in auth) return { error: auth.error }

  const permModule = SOURCE_MODULE_MAP[sourceType]
  const hasPermission = await checkUserPermission(permModule as any, 'view', auth.userId)
  if (!hasPermission) return { error: 'Insufficient permission' }

  const db = createAdminClient()
  const { data, error } = await db
    .from('payment_refunds')
    .select('id, source_type, source_id, refund_method, amount, original_amount, reason, status, paypal_status, paypal_refund_id, notification_status, initiated_by_type, completed_at, failed_at, created_at')
    .eq('source_type', sourceType)
    .eq('source_id', sourceId)
    .order('created_at', { ascending: false })

  if (error) return { error: error.message }
  return { data: data || [] }
}

export interface ParkingRefundablePayment {
  paymentId: string
  amount: number
  refunded: number
  refundable: number
  provider: string
  hasCapture: boolean
  captureDate: string | null
  /** 'top_up' for extra taken after the dates grew; 'booking' for the first payment. */
  purpose: 'booking' | 'top_up'
}

/**
 * Every paid payment on a parking booking, newest first, with what is still refundable on each
 * (spec section 7: a booking extended after a date change holds more than one). The top-level
 * fields describe the default one: the newest with anything left to refund.
 */
export async function getParkingPaymentForRefund(
  bookingId: string
): Promise<{
  data?: { paymentId: string; amount: number; hasCapture: boolean; captureDate: string | null; payments: ParkingRefundablePayment[] }
  error?: string
}> {
  const auth = await getAuthenticatedUser()
  if ('error' in auth) return { error: auth.error }

  const hasPermission = await checkUserPermission('parking' as any, 'view', auth.userId)
  if (!hasPermission) return { error: 'Insufficient permission' }

  const db = createAdminClient()
  let rows: Awaited<ReturnType<typeof loadParkingMoneyRows>>
  try {
    rows = await loadParkingMoneyRows(db, [bookingId])
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not load the payments' }
  }

  const payments: ParkingRefundablePayment[] = refundablePayments(rows.payments, rows.refunds).map((payment) => {
    const raw = rows.payments.find((row) => row.id === payment.id)
    const purpose = (raw?.metadata as { purpose?: unknown } | null)?.purpose === 'top_up' ? 'top_up' : 'booking'
    return {
      paymentId: payment.id,
      amount: payment.amount,
      refunded: payment.refunded,
      refundable: payment.refundable,
      provider: payment.provider,
      hasCapture: payment.provider === 'paypal' && Boolean(payment.transactionId),
      captureDate: payment.paidAt,
      purpose,
    }
  })
  if (payments.length === 0) return { error: 'No paid payment record found for this booking.' }

  const chosen = payments.find((payment) => payment.refundable > 0) ?? payments[0]
  return {
    data: {
      paymentId: chosen.paymentId,
      amount: chosen.amount,
      hasCapture: chosen.hasCapture,
      captureDate: chosen.captureDate,
      payments,
    },
  }
}
