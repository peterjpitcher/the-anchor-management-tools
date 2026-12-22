'use server'

import { z } from 'zod'
import { revalidatePath, revalidateTag } from 'next/cache'
import { logAuditEvent } from './audit'
import type { Event } from '@/types/database'
import { checkUserPermission } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server' // Required for getting user in action
import { createAdminClient } from '@/lib/supabase/admin'
import { getAppUrl } from '@/lib/env'
import {
  getEventRefundPolicy,
  processEventRefund,
  recordManualEventRefund,
  type EventManualRefundMethod,
  type EventRefundResult,
} from '@/lib/events/manage-booking'
import {
  resolveEventRefundRequestRow,
} from '@/lib/events/refund-requests'
import { getEventAmountDueForBooking } from '@/lib/events/event-payments'
import { notifyEventPaymentOutcome } from '@/lib/events/event-payment-notify'
import {
  syncPubOpsEventCalendarByEventId,
} from '@/lib/google-calendar-events'
import { logger } from '@/lib/logger'
import { resolveEventTicketPriceAmount } from '@/lib/events/pricing'
import {
  resolveDoorChargeAmount,
  type BookingItemWithBasePrice,
} from '@/lib/events/ticket-types'
import {
  loadBookingItemsWithBasePrices,
} from '@/lib/events/ticket-type-queries'
import {
  computeEventBookingRefundable,
  getErrorMessage,
  resolveEventRefundActor,
  toMoney,
  type SmsSafetyMeta,
} from '@/lib/events/booking-action-helpers'

type EventManualPaymentMethod = 'cash' | 'card_terminal' | 'comp'

type EventBookingRefundInfo =
  | { error: string }
  | {
      success: true
      data: {
        canRefund: boolean
        amountPaid: number
        alreadyRefunded: number
        maxRefundable: number
        policySuggestion: number
        /** What PayPal can return, and what was paid at the bar and goes back there (BK-135). */
        paypalRefundable: number
        barRefundable: number
      }
    }

/** Refund context for the staff cancel dialog: how much is refundable, a policy
 *  suggestion, and whether the current user may issue refunds. */
export async function getEventBookingRefundInfo(bookingId: string): Promise<EventBookingRefundInfo> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to view this.' }
    }
    const parsedId = z.string().uuid().safeParse(bookingId)
    if (!parsedId.success) {
      return { error: 'Invalid booking id.' }
    }

    const supabase = createAdminClient()
    const { data: bookingRow, error: bookingError } = await supabase.from('bookings')
      .select('id, status, is_reminder_only, event:events(payment_mode, start_datetime, date, time)')
      .eq('id', parsedId.data)
      .maybeSingle()

    if (bookingError || !bookingRow) {
      return { error: 'Booking not found.' }
    }

    const eventRecord = Array.isArray(bookingRow.event) ? bookingRow.event[0] : bookingRow.event
    const isPrepaidConfirmed =
      bookingRow.status === 'confirmed' &&
      bookingRow.is_reminder_only !== true &&
      Boolean(eventRecord) &&
      (eventRecord as any).payment_mode === 'prepaid'
    // A cancelled booking, or one paid at the door, can still hold money to give back.
    const mayHoldMoney =
      bookingRow.is_reminder_only !== true && (bookingRow.status === 'confirmed' || bookingRow.status === 'cancelled')

    const { amountPaid, alreadyRefunded, maxRefundable, barRefundable, paypalRefundable } = mayHoldMoney
      ? await computeEventBookingRefundable(supabase, bookingRow.id)
      : { amountPaid: 0, alreadyRefunded: 0, maxRefundable: 0, barRefundable: 0, paypalRefundable: 0 }

    let policySuggestion = 0
    if (isPrepaidConfirmed && maxRefundable > 0 && eventRecord) {
      const startIso =
        (eventRecord as any).start_datetime ||
        ((eventRecord as any).date
          ? `${(eventRecord as any).date}T${(((eventRecord as any).time || '00:00') as string).slice(0, 5)}:00`
          : null)
      const policy = startIso ? getEventRefundPolicy(startIso) : { refundRate: 0 }
      policySuggestion = toMoney(maxRefundable * policy.refundRate)
    }

    const { mayRefund } = await resolveEventRefundActor(supabase)

    return {
      success: true,
      data: { canRefund: mayRefund, amountPaid, alreadyRefunded, maxRefundable, policySuggestion, paypalRefundable, barRefundable }
    }
  } catch (error) {
    logger.error('Failed to load event booking refund info', {
      error: error instanceof Error ? error : new Error(String(error))
    })
    return { error: getErrorMessage(error, 'Failed to load refund details.') }
  }
}

const refundEventBookingManualSchema = z.object({
  bookingId: z.string().uuid(),
  // One per refund the manager asks for, made when the refund window opens (BK-024). Required:
  // without it two refunds on one booking would share a key and the second would move no money.
  requestId: z
    .string({ required_error: 'Please reload the page and try the refund again.' })
    .uuid({ message: 'Please reload the page and try the refund again.' }),
  // Omitted → refund everything still refundable.
  amount: z.number().min(0.01).max(100000).optional(),
  reason: z.string().trim().max(200).optional(),
  // 'paypal' sends money back through PayPal. 'cash' or 'card_terminal' records money handed back
  // at the bar against tickets paid there; nothing moves through PayPal (BK-135).
  method: z.enum(['paypal', 'cash', 'card_terminal']).optional().default('paypal'),
  // The refund request this refund settles (owner decision D7), when it was opened from one.
  refundRequestId: z.string().uuid().optional()
})

type RefundEventBookingManualResult =
  | { error: string }
  | {
      success: true
      data: {
        booking_id: string
        refund_status: EventRefundResult['status']
        refund_amount: number
        max_refundable: number
        /** Set when the refund went through but the payment record did not update. */
        warning?: string | null
      }
    }

/**
 * After-the-fact refund for an event booking (cancelled OR still-confirmed paid
 * bookings). Managers only — reuses the cancel flow's refund machinery with a
 * stable idempotency key so retries never double-refund.
 */
export async function refundEventBookingManual(input: {
  bookingId: string
  requestId: string
  amount?: number
  reason?: string
  method?: 'paypal' | 'cash' | 'card_terminal'
  refundRequestId?: string
}): Promise<RefundEventBookingManualResult> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to refund event bookings.' }
    }

    const parsed = refundEventBookingManualSchema.safeParse(input)
    if (!parsed.success) {
      return { error: parsed.error.issues[0]?.message || 'Invalid refund details.' }
    }

    const supabase = createAdminClient()
    const { userId: actingUserId, email: actingUserEmail, mayRefund } = await resolveEventRefundActor(supabase)
    if (!mayRefund) {
      return { error: 'Only a manager can issue refunds.' }
    }

    const { data: bookingRow, error: bookingError } = await supabase.from('bookings')
      .select('id, event_id, customer_id, status, is_reminder_only')
      .eq('id', parsed.data.bookingId)
      .maybeSingle()

    if (bookingError || !bookingRow) {
      return { error: 'Booking not found.' }
    }

    if (bookingRow.is_reminder_only === true) {
      return { error: 'Reminder-only entries have no payments to refund.' }
    }

    const bookingStatus = typeof bookingRow.status === 'string' ? bookingRow.status : null
    if (bookingStatus !== 'confirmed' && bookingStatus !== 'cancelled') {
      return { error: 'Only paid or cancelled bookings can be refunded.' }
    }

    if (!bookingRow.customer_id || !bookingRow.event_id) {
      return { error: 'This booking is missing customer or event details, so it cannot be refunded here.' }
    }

    const refundable = await computeEventBookingRefundable(supabase, bookingRow.id)
    const { maxRefundable } = refundable
    if (maxRefundable <= 0) {
      return { error: 'There is nothing left to refund on this booking.' }
    }
    const atTheBar = parsed.data.method !== 'paypal'
    // PayPal returns only what PayPal took; a bar payment goes back across the bar (BK-135).
    const methodLimit = atTheBar ? refundable.barRefundable : refundable.paypalRefundable
    if (methodLimit <= 0) {
      return {
        error: atTheBar
          ? 'Nothing on this booking was paid at the bar. Refund it through PayPal instead.'
          : 'This booking was paid at the bar, in cash or by card. Hand the money back and choose Record cash or card refund.'
      }
    }

    let resolvedAmount = methodLimit
    if (typeof parsed.data.amount === 'number') {
      const requested = toMoney(Math.max(0, parsed.data.amount))
      if (requested <= 0) {
        return { error: 'Enter a refund amount greater than zero.' }
      }
      if (requested > methodLimit) {
        return {
          error: atTheBar
            ? `A cash or card refund cannot exceed what was paid at the bar (£${methodLimit.toFixed(2)}).`
            : `Refund cannot exceed the amount paid (£${methodLimit.toFixed(2)}).`
        }
      }
      resolvedAmount = requested
    }

    // Per request, not per booking (BK-024): a double click replays, a second refund is new.
    const idempotencyKey = `staff-manual-refund:${bookingRow.id}:${parsed.data.requestId}`
    let refundResult: EventRefundResult
    try {
      refundResult = atTheBar
        ? await recordManualEventRefund(supabase, {
            bookingId: bookingRow.id,
            amount: resolvedAmount,
            method: parsed.data.method as EventManualRefundMethod,
            reason: 'staff_manual_refund',
            idempotencyKey,
            recordedBy: actingUserId,
            note: parsed.data.reason || null,
            metadata: { max_refundable: maxRefundable, refund_request_id: parsed.data.refundRequestId ?? null }
          })
        : await processEventRefund(supabase, {
            bookingId: bookingRow.id,
            customerId: bookingRow.customer_id,
            eventId: bookingRow.event_id,
            amount: resolvedAmount,
            reason: 'staff_manual_refund',
            metadata: {
              idempotency_key: idempotencyKey,
              initiated_by: actingUserId,
              note: parsed.data.reason || null,
              max_refundable: maxRefundable,
              refund_request_id: parsed.data.refundRequestId ?? null
            }
          })
    } catch (refundError) {
      logger.error('Failed to process manual event refund', {
        error: refundError instanceof Error ? refundError : new Error(String(refundError)),
        metadata: {
          bookingId: bookingRow.id,
          customerId: bookingRow.customer_id,
          eventId: bookingRow.event_id,
          refundAmount: resolvedAmount
        }
      })
      return { error: 'The refund could not be processed. Please try again, or handle it in PayPal.' }
    }

    await logAuditEvent({
      user_id: actingUserId ?? undefined,
      user_email: actingUserEmail ?? undefined,
      operation_type: 'refund_event_booking',
      resource_type: 'event_booking',
      resource_id: bookingRow.id,
      operation_status: 'success',
      additional_info: {
        event_id: bookingRow.event_id,
        customer_id: bookingRow.customer_id,
        booking_status: bookingStatus,
        requested_amount: resolvedAmount,
        refund_status: refundResult.status,
        refund_amount: refundResult.amount,
        max_refundable: maxRefundable,
        method: parsed.data.method,
        refund_request_id: parsed.data.refundRequestId ?? null,
        reason: parsed.data.reason || null
      }
    })

    // A refund opened from a waiting refund request settles it (owner decision D7).
    if (parsed.data.refundRequestId && (refundResult.status === 'succeeded' || refundResult.status === 'pending') && refundResult.amount > 0) {
      await resolveEventRefundRequestRow(supabase, {
        requestId: parsed.data.refundRequestId,
        bookingId: bookingRow.id,
        status: 'refunded',
        amount: refundResult.amount,
        resolvedBy: actingUserId,
        note: parsed.data.reason || null
      })
    }

    if (bookingRow.event_id) {
      revalidatePath(`/events/${bookingRow.event_id}`)
    }
    revalidatePath('/events')
    revalidatePath('/table-bookings/foh')
    revalidateTag('dashboard', { expire: 0 })

    return {
      success: true,
      data: {
        booking_id: bookingRow.id,
        refund_status: refundResult.status,
        refund_amount: refundResult.amount,
        max_refundable: maxRefundable,
        warning: refundResult.staffWarning ?? null
      }
    }
  } catch (error) {
    logger.error('Unexpected refundEventBookingManual error', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'Failed to refund booking.') }
  }
}

const markEventBookingPaidSchema = z.object({
  bookingId: z.string().uuid(),
  method: z.enum(['cash', 'card_terminal', 'comp']),
  note: z.string().trim().max(500).optional(),
  /**
   * The amount the member of staff confirmed on screen for cash or card (BK-217). The payment is
   * refused if the door price has changed since, so nothing is recorded that nobody saw.
   */
  confirmedAmount: z.number().nonnegative().optional(),
  /**
   * Cash or card only: 'online' gives the guest the online price, the figure their payment link
   * charges, instead of the door price (owner, 10 November 2026: Rupi pays £160, not £180). The
   * door price stays the default (EV-02); the choice is noted on the payment and the audit row.
   */
  price: z.enum(['door', 'online']).optional().default('door'),
  sendSms: z.boolean().optional().default(true)
})
  // A free booking must be explainable later (BK-217): a comp needs a reason.
  .refine((value) => value.method !== 'comp' || Boolean(value.note), {
    message: 'Say why this booking is free.',
    path: ['note'],
  })
  .refine((value) => value.method === 'comp' || value.confirmedAmount !== undefined, {
    message: 'Confirm the amount taken before recording the payment.',
    path: ['confirmedAmount'],
  })

type EventDoorChargeEvent = {
  payment_mode?: string | null
  price?: number | string | null
  price_per_seat?: number | string | null
  is_free?: boolean | null
}

/**
 * What a door payment records for a booking: its real composition at FULL per-type price (the
 * online discount never applies at the venue; owner decision EV-02, 4 July 2026). Legacy bookings
 * without line items fall back to the event's full ticket price × seats.
 */
async function resolveManualDoorChargeAmount(
  supabase: ReturnType<typeof createAdminClient>,
  bookingId: string,
  eventRecord: EventDoorChargeEvent | null,
  seatCount: number
): Promise<number> {
  let doorItems: BookingItemWithBasePrice[] = []
  try {
    doorItems = await loadBookingItemsWithBasePrices(supabase, bookingId)
  } catch (itemsError) {
    logger.warn('Failed to load booking items for door charge; falling back to event price', {
      metadata: {
        bookingId,
        error: itemsError instanceof Error ? itemsError.message : String(itemsError),
      },
    })
  }
  return resolveDoorChargeAmount({
    items: doorItems,
    eventFullUnitPrice: resolveEventTicketPriceAmount((eventRecord ?? {}) as unknown as Event),
    seats: seatCount
  })
}

/** The booking's online price, as its payment link charges it; null when it cannot be worked out. */
async function resolveOnlineChargeAmount(
  supabase: ReturnType<typeof createAdminClient>,
  bookingId: string,
): Promise<number | null> {
  try {
    const due = await getEventAmountDueForBooking(supabase, bookingId)
    return due && due.amount > 0 ? due.amount : null
  } catch (error) {
    logger.warn('Could not work out the online price for a door payment', {
      metadata: { bookingId, error: error instanceof Error ? error.message : String(error) },
    })
    return null
  }
}

/** What a door payment records when staff give the online price, noted on the payment. */
const ONLINE_PRICE_AT_BAR_NOTE = 'Online price given at the bar'

/**
 * The amount Cash Paid or Card Paid would record, shown to staff before they confirm (BK-217),
 * and the online price they may give instead: the figure the booking's payment link charges, or
 * null when it is no lower than the door price or cannot be worked out.
 */
export async function getEventBookingDoorCharge(
  bookingId: string
): Promise<{ error: string } | { success: true; data: { amount: number; seats: number; onlineAmount: number | null } }> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to mark event bookings paid.' }
    }
    if (!z.string().uuid().safeParse(bookingId).success) {
      return { error: 'Booking not found.' }
    }

    const supabase = createAdminClient()
    const { data: bookingRow, error: bookingError } = await supabase
      .from('bookings')
      .select('id, seats, status, event:events(id, payment_mode, price, price_per_seat, is_free)')
      .eq('id', bookingId)
      .maybeSingle()
    if (bookingError || !bookingRow) {
      return { error: 'Booking not found.' }
    }
    if (bookingRow.status !== 'pending_payment') {
      return { error: 'This booking is not waiting for payment.' }
    }

    const eventRecord = Array.isArray(bookingRow.event) ? bookingRow.event[0] : bookingRow.event
    const seats = Math.max(1, Number(bookingRow.seats || 1))
    const amount = await resolveManualDoorChargeAmount(supabase, bookingId, eventRecord ?? null, seats)
    const online = await resolveOnlineChargeAmount(supabase, bookingId)
    return { success: true, data: { amount, seats, onlineAmount: online !== null && online < amount ? online : null } }
  } catch (error) {
    logger.error('Failed to work out the door charge for an event booking', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId },
    })
    return { error: 'Could not work out the amount to record.' }
  }
}

type MarkEventBookingPaidResult =
  | { error: string }
  | {
      success: true
      data: {
        state: 'confirmed' | 'already_confirmed' | 'manual_review' | 'blocked'
        reason: string | null
        booking_id: string
        payment_id: string | null
        sms_sent: boolean
      }
      meta?: { sms: SmsSafetyMeta }
    }

export async function markEventBookingPaidManually(input: {
  bookingId: string
  method: EventManualPaymentMethod
  /** Required for a comp: why the booking is free (BK-217). */
  note?: string
  /** Required for cash or card: the amount staff confirmed on screen (BK-217). */
  confirmedAmount?: number
  /** Cash or card: the door price (default) or the online price the payment link charges. */
  price?: 'door' | 'online'
  sendSms?: boolean
}): Promise<MarkEventBookingPaidResult> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to mark event bookings paid.' }
    }

    const parsed = markEventBookingPaidSchema.safeParse(input)
    if (!parsed.success) {
      return { error: parsed.error.issues[0]?.message || 'Invalid payment details.' }
    }

    const authSupabase = await createClient()
    const { data: { user }, error: authError } = await authSupabase.auth.getUser()
    if (authError || !user) {
      return { error: 'Unauthorized' }
    }

    const supabase = createAdminClient()
    const { data: bookingRow, error: bookingError } = await supabase
      .from('bookings')
      .select('id, event_id, customer_id, seats, status, event:events(id, name, payment_mode, price, price_per_seat, online_discount_type, online_discount_value, is_free)')
      .eq('id', parsed.data.bookingId)
      .maybeSingle()

    if (bookingError || !bookingRow) {
      return { error: 'Booking not found.' }
    }

    if (bookingRow.status === 'cancelled' || bookingRow.status === 'expired') {
      return { error: 'This booking is no longer payable.' }
    }

    const eventRecord = Array.isArray(bookingRow.event) ? bookingRow.event[0] : bookingRow.event
    const seatCount = Math.max(1, Number(bookingRow.seats || 1))

    const giveOnlinePrice = parsed.data.method !== 'comp' && parsed.data.price === 'online'
    let expectedAmount: number
    if (parsed.data.method === 'comp') {
      expectedAmount = 0
    } else if (giveOnlinePrice) {
      const online = await resolveOnlineChargeAmount(supabase, parsed.data.bookingId)
      if (online === null) {
        return { error: 'The online price could not be worked out for this booking. Record the door price instead.' }
      }
      expectedAmount = online
    } else {
      expectedAmount = await resolveManualDoorChargeAmount(supabase, parsed.data.bookingId, eventRecord ?? null, seatCount)
    }
    const paymentNote = giveOnlinePrice
      ? [ONLINE_PRICE_AT_BAR_NOTE, parsed.data.note].filter(Boolean).join('. ')
      : parsed.data.note || null

    // Record only the amount staff confirmed on screen (BK-217).
    if (
      parsed.data.method !== 'comp' &&
      Math.round((parsed.data.confirmedAmount ?? -1) * 100) !== Math.round(expectedAmount * 100)
    ) {
      return {
        error: `The amount to record is now ${new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(expectedAmount)}. Check it and try again.`,
      }
    }

    const { data: confirmRaw, error: confirmError } = await supabase.rpc(
      'confirm_event_manual_payment_v01',
      {
        p_event_booking_id: parsed.data.bookingId,
        p_payment_method: parsed.data.method,
        p_amount: expectedAmount,
        p_currency: 'GBP',
        p_performed_by: user.id,
        p_note: paymentNote
      }
    )

    if (confirmError) {
      return { error: confirmError.message || 'Failed to confirm manual payment.' }
    }

    const confirm = (confirmRaw || {}) as Record<string, unknown>
    const state = typeof confirm.state === 'string' ? confirm.state : 'blocked'
    const reason = typeof confirm.reason === 'string' ? confirm.reason : null
    const paymentId = typeof confirm.payment_id === 'string' ? confirm.payment_id : null
    const typedState: 'confirmed' | 'already_confirmed' | 'manual_review' | 'blocked' =
      state === 'confirmed' ||
      state === 'already_confirmed' ||
      state === 'manual_review'
        ? state
        : 'blocked'

    if (state === 'blocked') {
      return {
        success: true,
        data: {
          state: 'blocked',
          reason: reason || 'confirmation_blocked',
          booking_id: parsed.data.bookingId,
          payment_id: paymentId,
          sms_sent: false
        }
      }
    }

    // Email first, a text only when no email goes (BK-167, owner decision D14). Staff can still
    // turn the text off; a repeat confirmation re-checks the email only.
    let smsSent = false
    let smsMeta: SmsSafetyMeta = null
    if (state === 'confirmed' || state === 'already_confirmed' || state === 'manual_review') {
      const outcome = await notifyEventPaymentOutcome(supabase, {
        bookingId: parsed.data.bookingId,
        eventId: bookingRow.event_id ?? null,
        outcome: state === 'manual_review' ? 'manual_review' : 'confirmed',
        amount: expectedAmount,
        currency: 'GBP',
        appBaseUrl: getAppUrl(),
        textAllowed: state === 'manual_review' || (parsed.data.sendSms !== false && state === 'confirmed'),
      })
      smsSent = outcome.texted
      smsMeta = outcome.smsMeta
    }

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email ?? undefined,
      operation_type: 'mark_event_booking_paid',
      resource_type: 'event_booking',
      resource_id: parsed.data.bookingId,
      operation_status: 'success',
      additional_info: {
        event_id: bookingRow.event_id,
        method: parsed.data.method,
        amount: expectedAmount,
        price: parsed.data.method === 'comp' ? null : parsed.data.price,
        note: paymentNote,
        state,
        reason
      }
    })

    if (bookingRow.event_id) {
      await syncPubOpsEventCalendarByEventId(supabase, bookingRow.event_id, {
        bookingId: parsed.data.bookingId,
        context: 'admin_event_booking_marked_paid',
      })
      revalidatePath(`/events/${bookingRow.event_id}`)
    }
    revalidatePath('/events')
    revalidatePath('/table-bookings/foh')
    revalidateTag('dashboard', { expire: 0 })

    return {
      success: true,
      data: {
        state: typedState,
        reason,
        booking_id: parsed.data.bookingId,
        payment_id: paymentId,
        sms_sent: smsSent
      },
      meta: { sms: smsMeta }
    }
  } catch (error) {
    logger.error('Unexpected markEventBookingPaidManually error', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'Failed to mark booking paid.') }
  }
}

const decideNoEventRefundSchema = z.object({
  bookingId: z.string().uuid(),
  requestId: z.string().uuid(),
  note: z.string().trim().min(1, 'Say why no refund is due.').max(500),
})

/**
 * A manager decides that a waiting refund request is not refunded (owner decision D7), with a
 * reason. Refunding it goes through refundEventBookingManual with the request's id instead.
 */
export async function decideNoEventRefund(input: {
  bookingId: string
  requestId: string
  note: string
}): Promise<{ error: string } | { success: true }> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to decide refunds.' }
    }
    const parsed = decideNoEventRefundSchema.safeParse(input)
    if (!parsed.success) {
      return { error: parsed.error.issues[0]?.message || 'Invalid decision.' }
    }
    const supabase = createAdminClient()
    const { userId, email, mayRefund } = await resolveEventRefundActor(supabase)
    if (!mayRefund) {
      return { error: 'Only a manager can decide a refund.' }
    }
    const closed = await resolveEventRefundRequestRow(supabase, {
      requestId: parsed.data.requestId,
      bookingId: parsed.data.bookingId,
      status: 'no_refund',
      amount: 0,
      resolvedBy: userId,
      note: parsed.data.note,
    })
    if (!closed) {
      return { error: 'This refund has already been decided. Refresh the page.' }
    }
    await logAuditEvent({
      user_id: userId ?? undefined,
      user_email: email ?? undefined,
      operation_type: 'decide_no_event_refund',
      resource_type: 'event_booking',
      resource_id: parsed.data.bookingId,
      operation_status: 'success',
      additional_info: { refund_request_id: parsed.data.requestId, note: parsed.data.note },
    })
    const { data: decidedBooking } = await supabase.from('bookings')
      .select('event_id')
      .eq('id', parsed.data.bookingId)
      .maybeSingle()
    if (typeof decidedBooking?.event_id === 'string') {
      revalidatePath(`/events/${decidedBooking.event_id}`)
    }
    revalidatePath('/events')
    revalidatePath('/table-bookings/foh')
    return { success: true }
  } catch (error) {
    logger.error('Unexpected decideNoEventRefund error', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'Failed to record the decision.') }
  }
}
