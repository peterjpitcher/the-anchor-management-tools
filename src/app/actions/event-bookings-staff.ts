'use server'

import { buildStaffCancellationRefundNote } from '@/lib/events/staff-cancellation-refund-note'
import { isSundayLunchOnlyEvent, SUNDAY_LUNCH_ONLY_EVENT_MESSAGE } from '@/lib/events/sunday-lunch-only-policy'
import { z } from 'zod'
import { revalidatePath, revalidateTag } from 'next/cache'
import { logAuditEvent } from './audit'
import type { Event } from '@/types/database'
import { checkUserPermission } from '@/app/actions/rbac'
import { EventBookingService } from '@/services/event-bookings'
import { createClient } from '@/lib/supabase/server' // Required for getting user in action
import { createAdminClient } from '@/lib/supabase/admin'
import { getAppUrl } from '@/lib/env'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { formatPhoneForStorage } from '@/lib/utils'
import { ensureCustomerForPhone } from '@/lib/sms/customers'
import { recordStaffReadOutConsent } from '@/lib/consent/staff-capture'
import {
  processEventRefund,
  updateEventBookingSeatsById,
  type EventRefundResult,
} from '@/lib/events/manage-booking'
import {
  describeEventRefundRequestKind,
  loadOpenEventRefundRequests,
  type EventRefundRequest,
  type EventRefundRequestKind,
} from '@/lib/events/refund-requests'
import { sendEventBookingSeatUpdateSms } from '@/lib/events/event-payments'
import {
  sendEventBookingCancelledEmail,
} from '@/lib/email/event-ticket-emails'
import { recordAnalyticsEvent } from '@/lib/analytics/events'
import {
  syncPubOpsEventCalendarByEventId,
} from '@/lib/google-calendar-events'
import { sendSMS } from '@/lib/twilio'
import { ensureReplyInstruction } from '@/lib/sms/support'
import { getSmartFirstName } from '@/lib/sms/bulk'
import { logger } from '@/lib/logger'
import { resolveEventStartIso } from '@/lib/events/event-when'
import { buildEventBookingCancelledText, formatEventTextWhen } from '@/lib/events/event-guest-texts'
import { sendEventMessageEmailFirst, type EventTextAttempt } from '@/lib/events/event-guest-notify'
import {
  eventTicketTypesEnabled,
  buildTicketBreakdownLines,
  formatTicketBreakdownCompact,
  resolveBookingChargeAmount,
} from '@/lib/events/ticket-types'
import {
  loadBookingItems,
  loadBookingItemsWithTypes,
  getDefaultTicketTypeId,
  bookingItemsAreMultiType,
  bookingSeatsEditableDirectly,
} from '@/lib/events/ticket-type-queries'
import { normalizeAttendeeNames, MAX_ATTENDEE_NAME_LENGTH } from '@/lib/events/attendee-names'
import {
  staffEventAttendeesInputSchema,
  type StaffEventAttendeeInput,
} from '@/lib/events/booking-questions'
import { prepareStaffEventBooking } from '@/lib/events/staff-booking-guest-details'
import type { StoredEventAttendee } from '@/lib/events/booking-questions'
import {
  computeEventBookingRefundable,
  getErrorMessage,
  resolveEventRefundActor,
  toMoney,
  type SmsSafetyMeta,
} from '@/lib/events/booking-action-helpers'

export type EventBookingRow = {
  id: string
  customer_id: string
  event_id: string
  seats: number | null
  is_reminder_only: boolean
  notes: string | null
  created_at: string
  status?: string | null
  source?: string | null
  hold_expires_at?: string | null
  event_seating_type?: 'seated' | 'standing' | null
  attendees?: StoredEventAttendee[]
  attendee_names?: string[] | null
  paid_amount?: number | null
  payment_status_summary?: string | null
  payment_method_summary?: string | null
  /** Compact per-type summary (e.g. "1× Regular, 1× Non-Alcohol"); null for single-type bookings. */
  ticket_breakdown?: string | null
  /** How many ticket lines the booking has; null when they could not be read. */
  ticket_line_count?: number | null
  /** Sum of the booking's line items (post-discount snapshots); null when it has none. */
  charge_total?: number | null
  /** The guest's check-in for this event, from the door or the staff list (BK-130); null when none. */
  check_in?: { id: string; check_in_method: string | null } | null
  /** The email typed for this booking when the customer record holds a different one (BK-078). */
  contact_email?: string | null
  /** Refunds waiting for a manager after staff changed the booking (owner decision D7). */
  refund_requests?: Array<{ id: string; kind: EventRefundRequestKind; amount: number; label: string }>
  customer?: {
    id: string
    first_name: string | null
    last_name: string | null
    mobile_number: string | null
    email: string | null
  } | null
}

async function recordEventAnalyticsSafe(
  supabase: ReturnType<typeof createAdminClient>,
  payload: Parameters<typeof recordAnalyticsEvent>[1],
  context: Record<string, unknown>
): Promise<void> {
  try {
    await recordAnalyticsEvent(supabase, payload)
  } catch (analyticsError) {
    logger.warn('Failed to record event analytics event', {
      metadata: {
        ...context,
        error: analyticsError instanceof Error ? analyticsError.message : String(analyticsError)
      }
    })
  }
}

export async function getEventBookings(eventId: string): Promise<{ data?: EventBookingRow[], error?: string }> {
  try {
    const canView = await checkUserPermission('events', 'view')
    if (!canView) {
      return { error: 'Insufficient permissions to view event bookings' }
    }

    const supabase = createAdminClient()
    const { data, error } = await supabase
      .from('bookings')
      .select('id, customer_id, event_id, seats, event_seating_type, is_reminder_only, notes, attendee_names, attendees, created_at, status, source, hold_expires_at, contact_email, customer:customers(id, first_name, last_name, mobile_number, email)')
      .eq('event_id', eventId)
      .order('created_at', { ascending: false })

    if (error) throw error

    const bookings = (data ?? []) as unknown as EventBookingRow[]
    const bookingIds = bookings.map((booking) => booking.id).filter(Boolean)

    if (bookingIds.length === 0) {
      return { data: bookings }
    }

    // The four reads below are independent, so they run together. Payments and check-ins must
    // load; the ticket lines and refund requests are display-only and never block the list.
    const loadItems = async () => {
      try {
        const itemsByBooking = await loadBookingItemsWithTypes(supabase, bookingIds)
        const defaultTypeId = itemsByBooking.size > 0 ? await getDefaultTicketTypeId(supabase, eventId) : null
        return { itemsByBooking, defaultTypeId }
      } catch (breakdownError) {
        logger.warn('Failed to load ticket-type breakdown for event bookings', {
          metadata: {
            eventId,
            error: breakdownError instanceof Error ? breakdownError.message : String(breakdownError),
          },
        })
        return null
      }
    }

    // Refunds waiting for a manager (D7). A failed read shows none rather than blocking the list;
    // the manager inbox was told about each one when it was raised.
    const loadRefundRequests = async (): Promise<Map<string, EventRefundRequest[]>> => {
      try {
        return await loadOpenEventRefundRequests(supabase, bookingIds)
      } catch (refundRequestsError) {
        logger.error('Failed to load open refund requests for event bookings', {
          error: refundRequestsError instanceof Error ? refundRequestsError : new Error(String(refundRequestsError)),
          metadata: { eventId },
        })
        return new Map<string, EventRefundRequest[]>()
      }
    }

    const [paymentsResult, checkInsResult, itemsResult, refundRequestsByBooking] = await Promise.all([
      supabase
        .from('payments')
        .select('event_booking_id, amount, status, charge_type, payment_method, payment_provider')
        .in('event_booking_id', bookingIds),
      // Who came (BK-130): a check-in from the door kiosk or ticked from the staff list. One per
      // guest per event; older rows without a booking are matched to the guest's bookings.
      supabase
        .from('event_check_ins')
        .select('id, booking_id, customer_id, check_in_method')
        .eq('event_id', eventId),
      loadItems(),
      loadRefundRequests(),
    ])

    const { data: paymentRows, error: paymentsError } = paymentsResult
    if (paymentsError) throw paymentsError
    const { data: checkInRows, error: checkInsError } = checkInsResult
    if (checkInsError) throw checkInsError

    const checkInByBooking = new Map<string, { id: string; check_in_method: string | null }>()
    const checkInByCustomer = new Map<string, { id: string; check_in_method: string | null }>()
    for (const row of checkInRows ?? []) {
      const checkIn = { id: row.id, check_in_method: row.check_in_method }
      if (row.booking_id) checkInByBooking.set(row.booking_id, checkIn)
      else if (row.customer_id) checkInByCustomer.set(row.customer_id, checkIn)
    }

    type PaymentRow = {
      event_booking_id: string | null
      amount: number | null
      status: string | null
      charge_type: string | null
      payment_method: string | null
      payment_provider: string | null
    }

    const paymentsByBooking = new Map<string, PaymentRow[]>()
    for (const payment of (paymentRows ?? []) as PaymentRow[]) {
      if (!payment.event_booking_id) continue
      const current = paymentsByBooking.get(payment.event_booking_id) ?? []
      current.push(payment)
      paymentsByBooking.set(payment.event_booking_id, current)
    }

    // Per-type breakdown (display-only) for genuinely multi-type bookings, plus
    // each booking's line-item charge total (feeds the revenue stat).
    const breakdownByBooking = new Map<string, string>()
    const chargeTotalByBooking = new Map<string, number>()
    // How many ticket lines each booking has: two or more cannot be resized with Edit (BK-143).
    const lineCountByBooking = new Map<string, number>()
    if (itemsResult && itemsResult.itemsByBooking.size > 0) {
      const ticketTypesOn = eventTicketTypesEnabled()
      for (const [bookingId, items] of itemsResult.itemsByBooking) {
        chargeTotalByBooking.set(bookingId, resolveBookingChargeAmount(items))
        lineCountByBooking.set(bookingId, items.length)
        if (!ticketTypesOn) continue
        if (!bookingItemsAreMultiType(items, itemsResult.defaultTypeId)) continue
        breakdownByBooking.set(bookingId, formatTicketBreakdownCompact(buildTicketBreakdownLines(items)))
      }
    }

    const paidStatuses = new Set(['succeeded', 'paid', 'partially_refunded', 'refunded'])
    const refundStatuses = new Set(['refunded', 'succeeded', 'pending'])
    const withPayments = bookings.map((booking) => {
      const payments = paymentsByBooking.get(booking.id) ?? []
      // Refund rows are money OUT — they must never be counted as paid.
      const chargeRows = payments.filter((payment) => String(payment.charge_type || '').toLowerCase() !== 'refund')
      const refundRows = payments.filter((payment) => String(payment.charge_type || '').toLowerCase() === 'refund')
      const paidRows = chargeRows.filter((payment) => paidStatuses.has(String(payment.status || '').toLowerCase()))
      const chargePaid = paidRows.reduce((sum, payment) => sum + Math.max(0, Number(payment.amount || 0)), 0)
      const refundedAmount = refundRows
        .filter((payment) => refundStatuses.has(String(payment.status || '').toLowerCase()))
        .reduce((sum, payment) => sum + Math.max(0, Number(payment.amount || 0)), 0)
      const paidAmount = Math.max(0, chargePaid - refundedAmount)
      const statuses = new Set(chargeRows.map((payment) => String(payment.status || '').toLowerCase()).filter(Boolean))
      // £0 comp confirmations (e.g. transfer credits) must not mask the method
      // that actually paid for the booking.
      const hasRealCharge = paidRows.some((payment) => Number(payment.amount || 0) > 0)
      const methods = new Set(
        chargeRows
          .filter((payment) => {
            const method = String(payment.payment_method || payment.payment_provider || '').toLowerCase()
            return !(method === 'comp' && Number(payment.amount || 0) <= 0 && hasRealCharge)
          })
          .map((payment) => String(payment.payment_method || payment.payment_provider || '').toLowerCase())
          .filter(Boolean)
      )
      const paymentStatusSummary =
        statuses.has('refunded')
          ? 'Refunded'
          : statuses.has('partially_refunded')
            ? 'Part refunded'
            : paidRows.length > 0
              ? 'Paid'
              : statuses.has('pending')
                ? 'Pending'
                : null
      const paymentMethodSummary =
        methods.has('comp')
          ? 'Comp'
          : methods.has('card_terminal')
            ? 'Card'
            : methods.has('cash')
              ? 'Cash'
              : methods.has('paypal')
                ? 'PayPal'
                : null

      return {
        ...booking,
        paid_amount: Number(paidAmount.toFixed(2)),
        payment_status_summary: paymentStatusSummary,
        payment_method_summary: paymentMethodSummary,
        ticket_breakdown: breakdownByBooking.get(booking.id) ?? null,
        ticket_line_count: lineCountByBooking.get(booking.id) ?? null,
        charge_total: chargeTotalByBooking.get(booking.id) ?? null,
        check_in: checkInByBooking.get(booking.id) ?? checkInByCustomer.get(booking.customer_id) ?? null,
        refund_requests: (refundRequestsByBooking.get(booking.id) ?? []).map((request) => ({
          id: request.id,
          kind: request.kind,
          amount: request.amount,
          label: describeEventRefundRequestKind(request.kind),
        })),
      }
    })

    return { data: withPayments }
  } catch (error: unknown) {
    logger.error('Error fetching event bookings', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { eventId },
    })
    return { error: getErrorMessage(error, 'Failed to fetch event bookings') }
  }
}

const createEventManualBookingSchema = z.object({
  eventId: z.string().uuid(),
  phone: z.string().trim().min(7).max(32),
  defaultCountryCode: z.string().regex(/^\d{1,4}$/).optional(),
  seats: z.number().int().min(1).max(20),
  seatingPreference: z.enum(['seated', 'standing']).optional(),
  firstName: z.string().trim().max(80).optional(),
  lastName: z.string().trim().max(80).optional(),
  // Optional per-seat names (index 0 = lead booker). When provided the count
  // must equal seats — enforced below via normalizeAttendeeNames.
  attendeeNames: z.array(z.string().trim().min(1).max(MAX_ATTENDEE_NAME_LENGTH)).max(20).optional(),
  // Optional multi-ticket-type basket (staff parity with the website).
  // Quantities must sum to seats — enforced below.
  ticketSelections: z.array(z.object({
    ticketTypeId: z.string().uuid(),
    quantity: z.number().int().min(1).max(20)
  })).min(1).max(20).optional(),
  // One row per ticket: name, own mobile and answers, any of which may follow later
  // (BK-011, BK-013, owner decision D5).
  attendees: staffEventAttendeesInputSchema.optional(),
  // The booker's email, so the confirmation and payment link can go by email (BK-142).
  email: z.string().trim().email('Please enter a valid email address.').max(255).optional(),
  // Staff read the guest the marketing notice and they said yes (owner decision D32).
  marketingTextsYes: z.boolean().optional()
})

type EventManualBookingResult =
  | {
    error: string
  }
  | {
    success: true
    data: {
      state: 'confirmed' | 'pending_payment' | 'full_with_waitlist_option' | 'blocked'
      reason: string | null
      booking_id: string | null
      manage_booking_url: string | null
      next_step_url: string | null
      table_booking_id: string | null
      table_name: string | null
      event_seating_type: 'seated' | 'standing' | null
      /** Places left when the event is full for this request (BK-033). */
      seats_remaining?: number | null
      /** The event needs guest details and some are still to follow (BK-011). */
      details_to_follow?: boolean
    }
    meta?: {
      sms: SmsSafetyMeta
    }
  }

export async function createEventManualBooking(input: {
  eventId: string
  phone: string
  seats: number
  seatingPreference?: 'seated' | 'standing'
  defaultCountryCode?: string
  firstName?: string
  lastName?: string
  attendeeNames?: string[]
  ticketSelections?: Array<{ ticketTypeId: string; quantity: number }>
  attendees?: StaffEventAttendeeInput[]
  email?: string
  /** Staff read the guest the marketing notice and they said yes (owner decision D32). */
  marketingTextsYes?: boolean
}): Promise<EventManualBookingResult> {
  try {
    // ── Admin-specific pre-checks ────────────────────────────────────────────
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to create event bookings.' }
    }

    const parsed = createEventManualBookingSchema.safeParse(input)
    if (!parsed.success) {
      return { error: parsed.error.issues[0]?.message || 'Invalid booking details.' }
    }

    let normalizedPhone: string
    try {
      normalizedPhone = formatPhoneForStorage(parsed.data.phone, {
        defaultCountryCode: parsed.data.defaultCountryCode
      })
    } catch {
      return { error: 'Please enter a valid phone number.' }
    }

    const supabase = createAdminClient()

    // The event first: a missing event or a Sunday-lunch-only night must not create or update a
    // customer record on the way to refusing the booking.
    const { data: eventRow, error: eventError } = await supabase
      .from('events')
      .select('id, name, date, start_datetime, booking_mode')
      .eq('id', parsed.data.eventId)
      .maybeSingle()

    if (eventError || !eventRow) {
      return { error: 'Event not found.' }
    }

    // Mother's Day is sold as Sunday lunch tables, on every channel (BK-153, D35).
    if (
      isSundayLunchOnlyEvent({
        id: eventRow.id || null,
        name: eventRow.name || null,
        date: eventRow.date || null,
        start_datetime: eventRow.start_datetime || null
      })
    ) {
      return { error: SUNDAY_LUNCH_ONLY_EVENT_MESSAGE }
    }

    const customerResolution = await ensureCustomerForPhone(supabase, normalizedPhone, {
      firstName: parsed.data.firstName,
      lastName: parsed.data.lastName,
      email: parsed.data.email
    }, { trustedEntry: true })

    if (!customerResolution.customerId) {
      return { error: 'Could not create or find customer for this phone number.' }
    }

    const customerId = customerResolution.customerId

    const bookingMode = EventBookingService.normalizeBookingMode(eventRow.booking_mode)

    // Admin-specific duplicate booking pre-check (catches 23505 unique violation
    // before it reaches the RPC, giving a friendlier error message)
    const { data: existingBooking } = await supabase
      .from('bookings')
      .select('id')
      .eq('event_id', parsed.data.eventId)
      .eq('customer_id', customerId)
      .in('status', ['confirmed', 'pending_payment'])
      .maybeSingle()

    if (existingBooking) {
      return {
        success: true,
        data: {
          state: 'blocked',
          reason: 'customer_conflict',
          booking_id: null,
          manage_booking_url: null,
          next_step_url: null,
          table_booking_id: null,
          table_name: null,
          event_seating_type: null
        }
      }
    }

    // ── Optional per-seat names + multi-ticket-type basket ──────────────────
    // Staff parity with the website booking path: the service already accepts
    // both, this action just validates and maps them through.
    let attendeeNames: string[] | undefined
    if (parsed.data.attendeeNames && parsed.data.attendeeNames.length > 0) {
      const namesResult = normalizeAttendeeNames(parsed.data.attendeeNames, parsed.data.seats)
      if (!namesResult.ok) {
        return { error: namesResult.error }
      }
      attendeeNames = namesResult.names.length > 0 ? namesResult.names : undefined
    }

    // Ticket types and each ticket's guest details, shared with the FOH screen (BK-011, BK-141).
    const prepared = await prepareStaffEventBooking(supabase, {
      eventId: parsed.data.eventId,
      seats: parsed.data.seats,
      ticketSelections: parsed.data.ticketSelections,
      attendees: parsed.data.attendees,
      attendeeNames,
    })
    if (!prepared.ok) {
      return { error: prepared.error }
    }
    const { ticketSelections, attendees } = prepared

    // ── Delegate to shared service ───────────────────────────────────────────
    const result = await EventBookingService.createBooking({
      eventId: parsed.data.eventId,
      customerId,
      normalizedPhone: normalizedPhone || '',
      seats: parsed.data.seats,
      source: 'admin',
      bookingMode,
      seatingPreference: parsed.data.seatingPreference,
      appBaseUrl: getAppUrl(),
      shouldSendSms: true,
      supabaseClient: supabase,
      logTag: 'admin event booking',
      firstName: customerResolution.resolvedFirstName || parsed.data.firstName,
      attendeeNames: attendees ? undefined : attendeeNames,
      attendees,
      ticketSelections,
      contactEmail: customerResolution.bookingContactEmail ?? null
    })

    // ── Handle the result ────────────────────────────────────────────────────
    if (result.rpcFailed) {
      return { error: 'Failed to create booking.' }
    }

    if (result.rollbackFailed) {
      return { error: 'Failed to rollback booking after table reservation failure.' }
    }

    if (result.paymentLinkFailed) {
      logger.error('Admin booking: payment link generation failed', {
        metadata: { bookingId: result.bookingId, eventId: parsed.data.eventId }
      })
      return { error: 'Booking could not be created because the payment link failed. Please try again.' }
    }

    const { resolvedState, resolvedReason, bookingId, nextStepUrl, manageUrl, tableBookingId, tableName, eventSeatingType, smsMeta } = result

    // BK-033: a booking exists only when it is confirmed or waiting on payment. A full event
    // used to fall through to a 'create' audit row and a "Booking created" toast.
    if (resolvedState !== 'confirmed' && resolvedState !== 'pending_payment') {
      revalidatePath(`/events/${parsed.data.eventId}`)
      return {
        success: true,
        data: {
          state: resolvedState === 'full_with_waitlist_option' ? 'full_with_waitlist_option' : 'blocked',
          reason: resolvedReason,
          seats_remaining: result.seatsRemaining ?? null,
          booking_id: null,
          manage_booking_url: null,
          next_step_url: null,
          table_booking_id: null,
          table_name: null,
          event_seating_type: null
        }
      }
    }

    // Log audit event for successful bookings
    const authSupabase = await createClient()
    const { data: { user } } = await authSupabase.auth.getUser()
    if (user) {
      await logAuditEvent({
        user_id: user.id,
        operation_type: 'create',
        resource_type: 'event_booking',
        resource_id: bookingId || undefined,
        operation_status: 'success',
        additional_info: {
          event_id: parsed.data.eventId,
          customer_id: customerId,
          seats: parsed.data.seats,
          event_seating_type: eventSeatingType,
          state: resolvedState,
          source: 'admin',
          attendee_names_provided: (attendeeNames?.length ?? 0) > 0 || (attendees?.some((guest) => guest.name.trim()) ?? false),
          guest_details_to_follow: prepared.detailsToFollow,
          ticket_selections: ticketSelections?.map((line) => ({
            ticket_type_id: line.ticket_type_id,
            quantity: line.quantity
          })) ?? null
        }
      })
      await recordStaffReadOutConsent({
        saidYes: parsed.data.marketingTextsYes,
        customerId,
        actorUserId: user.id,
        source: 'staff_event_booking',
        relatedEntityType: 'event_booking',
        relatedEntityId: bookingId,
      })
    }

    revalidatePath(`/events/${parsed.data.eventId}`)
    revalidatePath('/events')
    revalidatePath('/table-bookings/foh')
    revalidateTag('dashboard', { expire: 0 })

    return {
      success: true,
      data: {
        state: resolvedState,
        reason: resolvedReason,
        booking_id: bookingId,
        manage_booking_url: manageUrl,
        next_step_url: nextStepUrl,
        table_booking_id: tableBookingId,
        table_name: tableName,
        event_seating_type: eventSeatingType,
        details_to_follow: prepared.detailsToFollow
      },
      meta: {
        sms: smsMeta,
      },
    }
  } catch (error) {
    logger.error('Unexpected createEventManualBooking error', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'Failed to create booking.') }
  }
}

const cancelEventManualBookingSchema = z.object({
  bookingId: z.string().uuid(),
  sendSms: z.boolean().optional().default(true),
  // Manager-only: whether to refund and how much. 'full' refunds everything still
  // refundable; 'partial' uses refundAmount. Defaults to no refund.
  refundDecision: z.enum(['none', 'full', 'partial']).optional().default('none'),
  refundAmount: z.number().min(0).max(100000).optional()
})

const updateEventManualBookingSeatsSchema = z.object({
  bookingId: z.string().uuid(),
  seats: z.number().int().min(1).max(20),
  sendSms: z.boolean().optional().default(true)
})

type CancelEventManualBookingResult =
  | {
    error: string
  }
  | {
    success: true
    data: {
      state: 'cancelled' | 'already_cancelled' | 'blocked'
      reason: string | null
      booking_id: string
      sms_sent: boolean
      refund_status: EventRefundResult['status']
      refund_amount: number
      /** Set when the booking was cancelled but a follow-up update failed. */
      warning?: string | null
    }
    meta?: {
      sms: SmsSafetyMeta
    }
  }

type UpdateEventManualBookingSeatsResult =
  | {
    error: string
  }
  | {
    success: true
    data: {
      state: 'updated' | 'unchanged' | 'blocked'
      reason: string | null
      booking_id: string
      old_seats: number
      new_seats: number
      delta: number
      sms_sent: boolean
    }
    meta?: {
      sms: SmsSafetyMeta
      table_booking_sync?: {
        success: boolean
        error: string | null
      }
    }
  }

export async function updateEventManualBookingSeats(input: {
  bookingId: string
  seats: number
  sendSms?: boolean
}): Promise<UpdateEventManualBookingSeatsResult> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to edit event bookings.' }
    }

    const parsed = updateEventManualBookingSeatsSchema.safeParse(input)
    if (!parsed.success) {
      return { error: parsed.error.issues[0]?.message || 'Invalid seat count.' }
    }

    const supabase = createAdminClient()

    const { data: bookingRow, error: bookingError } = await supabase.from('bookings')
      .select('id, event_id, customer_id, status, seats, is_reminder_only, attendee_names, attendees, event:events(id, payment_mode)')
      .eq('id', parsed.data.bookingId)
      .maybeSingle()

    if (bookingError || !bookingRow?.id) {
      return { error: 'Booking not found.' }
    }

    // Paid (prepaid + confirmed) bookings must not change size without money
    // moving — route staff to the refund/charge flows instead.
    const seatEditEventRecord = Array.isArray(bookingRow.event) ? bookingRow.event[0] : bookingRow.event
    const isPrepaidConfirmedBooking =
      bookingRow.status === 'confirmed' &&
      bookingRow.is_reminder_only !== true &&
      (seatEditEventRecord as { payment_mode?: string | null } | null)?.payment_mode === 'prepaid'

    if (isPrepaidConfirmedBooking) {
      return {
        error:
          // BK-023: these used to send staff to flows that did not exist.
          'This booking has already been paid, so the seat count cannot be changed here. Use Change tickets to add or remove guests.'
      }
    }

    if (Array.isArray(bookingRow.attendees) && bookingRow.attendees.length > 0 && parsed.data.seats !== bookingRow.seats) {
      return { error: 'This booking has named guests. Use Change tickets to add or remove a guest, so guest details and payment stay together.' }
    }

    // Multi-type bookings: the overall seat count is derived from the ticket
    // lines, and the default-item sync deliberately leaves them alone — editing
    // seats here would desync line items, charge and door lists.
    try {
      const bookingItems = await loadBookingItems(supabase, parsed.data.bookingId)
      if (bookingRow.event_id) {
        // A single line on any type changes size with the booking (BK-143).
        if (!bookingSeatsEditableDirectly(bookingItems)) {
          return {
            error:
              'This booking has more than one ticket type, so the overall seat count cannot be edited. Use Change tickets instead.'
          }
        }
      }
    } catch (itemsError) {
      // Fail closed: without the ticket lines a multi-type booking cannot be told apart.
      logger.warn('Failed to check booking items before staff seat update; refusing the change', {
        metadata: {
          bookingId: parsed.data.bookingId,
          error: itemsError instanceof Error ? itemsError.message : String(itemsError),
        },
      })
      return { error: 'The ticket lines for this booking could not be checked, so the seat count was not changed. Please try again.' }
    }

    const updateResult = await updateEventBookingSeatsById(supabase, {
      bookingId: parsed.data.bookingId,
      newSeats: parsed.data.seats,
      actor: 'admin'
    })

    if (!updateResult.booking_id) {
      return { error: 'Booking update failed.' }
    }

    if (updateResult.state === 'blocked') {
      return {
        success: true,
        data: {
          state: 'blocked',
          reason: updateResult.reason || 'unavailable',
          booking_id: updateResult.booking_id,
          old_seats: Math.max(1, Number(updateResult.old_seats ?? parsed.data.seats)),
          new_seats: Math.max(1, Number(updateResult.new_seats ?? parsed.data.seats)),
          delta: Number(updateResult.delta ?? 0),
          sms_sent: false
        }
      }
    }

    const oldSeats = Math.max(1, Number(updateResult.old_seats ?? parsed.data.seats))
    const newSeats = Math.max(1, Number(updateResult.new_seats ?? parsed.data.seats))
    const delta = Number(updateResult.delta ?? (newSeats - oldSeats))

    // Keep the attendee-name list no longer than the booking — a stale longer
    // list would put ghosts on door lists and confirmation emails.
    const existingAttendeeNames = Array.isArray(bookingRow.attendee_names)
      ? (bookingRow.attendee_names as string[])
      : null
    if (
      updateResult.state === 'updated' &&
      existingAttendeeNames &&
      existingAttendeeNames.length > newSeats
    ) {
      const { error: attendeeTrimError } = await supabase.from('bookings')
        .update({
          attendee_names: existingAttendeeNames.slice(0, newSeats),
          updated_at: new Date().toISOString()
        })
        .eq('id', updateResult.booking_id)

      if (attendeeTrimError) {
        logger.warn('Failed to trim attendee names after staff seat update', {
          metadata: {
            bookingId: updateResult.booking_id,
            error: attendeeTrimError.message,
          },
        })
      }
    }

    if (updateResult.state === 'updated' && delta !== 0) {
      const authSupabase = await createClient()
      const { data: { user: actingUser } } = await authSupabase.auth.getUser()
      await logAuditEvent({
        user_id: actingUser?.id,
        user_email: actingUser?.email ?? undefined,
        operation_type: 'update',
        resource_type: 'event_booking',
        resource_id: updateResult.booking_id,
        operation_status: 'success',
        additional_info: {
          action: 'update_seats',
          event_id: bookingRow.event_id,
          customer_id: bookingRow.customer_id,
          old_seats: oldSeats,
          new_seats: newSeats,
          delta
        }
      })
    }

    const tableSyncPromise = supabase.from('table_bookings')
      .update({
        party_size: newSeats,
        committed_party_size: newSeats,
        updated_at: new Date().toISOString()
      })
      .eq('event_booking_id', updateResult.booking_id)
      .not('status', 'in', '(cancelled,no_show)')
      .select('id')

    const analyticsPromise =
      delta !== 0 && bookingRow.event_id && updateResult.customer_id
        ? recordEventAnalyticsSafe(supabase, {
          customerId: updateResult.customer_id,
          eventBookingId: updateResult.booking_id,
          eventType: 'event_booking_updated',
          metadata: {
            event_id: bookingRow.event_id,
            source: 'admin',
            old_seats: oldSeats,
            new_seats: newSeats,
            delta
          }
        }, {
          customerId: updateResult.customer_id,
          eventId: bookingRow.event_id,
          eventBookingId: updateResult.booking_id,
          eventType: 'event_booking_updated'
        })
        : Promise.resolve()

    const [tableSyncOutcome, analyticsOutcome] = await Promise.allSettled([
      tableSyncPromise,
      analyticsPromise
    ])

    let tableBookingSyncMeta: { success: boolean; error: string | null } | null = null
    if (tableSyncOutcome.status === 'rejected') {
      const reason = tableSyncOutcome.reason instanceof Error ? tableSyncOutcome.reason.message : String(tableSyncOutcome.reason)
      tableBookingSyncMeta = { success: false, error: reason }
      logger.error('Linked table booking party-size sync task rejected unexpectedly', {
        metadata: {
          bookingId: updateResult.booking_id,
          error: reason,
        },
      })
    } else {
      const syncResult = tableSyncOutcome.value as {
        data?: Array<{ id?: string | null }> | null
        error?: { message?: string } | null
      } | null
      let tableSyncError: string | null = null

      if (syncResult?.error?.message) {
        tableSyncError = syncResult.error.message
      } else if (!Array.isArray(syncResult?.data)) {
        tableSyncError = 'mutation_result_unavailable'
      } else if (syncResult.data.length === 0) {
        const {
          data: remainingActiveLinkedBookings,
          error: remainingActiveLinkedBookingsError
        } = await supabase.from('table_bookings')
          .select('id')
          .eq('event_booking_id', updateResult.booking_id)
          .not('status', 'in', '(cancelled,no_show)')

        if (remainingActiveLinkedBookingsError?.message) {
          tableSyncError = `verification_error:${remainingActiveLinkedBookingsError.message}`
        } else if (!Array.isArray(remainingActiveLinkedBookings)) {
          tableSyncError = 'verification_result_unavailable'
        } else if (remainingActiveLinkedBookings.length > 0) {
          tableSyncError = `active_rows_remaining:${remainingActiveLinkedBookings.length}`
        }
      }

      if (tableSyncError) {
        tableBookingSyncMeta = { success: false, error: tableSyncError }
        logger.error('Failed to sync linked table booking party size after event booking seat update', {
          metadata: {
            bookingId: updateResult.booking_id,
            error: tableSyncError,
          },
        })
      } else {
        tableBookingSyncMeta = { success: true, error: null }
      }
    }

    if (analyticsOutcome.status === 'rejected') {
      const reason = analyticsOutcome.reason instanceof Error ? analyticsOutcome.reason.message : String(analyticsOutcome.reason)
      logger.warn('Event booking seat-update analytics task rejected unexpectedly', {
        metadata: {
          bookingId: updateResult.booking_id,
          error: reason,
        },
      })
    }

    if (bookingRow.event_id) {
      await syncPubOpsEventCalendarByEventId(supabase, bookingRow.event_id, {
        bookingId: updateResult.booking_id,
        context: 'admin_event_booking_seats_updated',
      })
    }

    let smsSent = false
    let smsMeta: SmsSafetyMeta = null
    if (parsed.data.sendSms !== false && delta !== 0) {
      try {
        const smsResult = await sendEventBookingSeatUpdateSms(supabase, {
          bookingId: updateResult.booking_id,
          eventName: updateResult.event_name || null,
          oldSeats,
          newSeats,
          appBaseUrl: getAppUrl()
        })
        const smsCode = typeof smsResult.code === 'string' ? smsResult.code : null
        const smsLogFailure = smsResult.logFailure === true || smsCode === 'logging_failed'
        const smsDeliveredOrUnknown = smsResult.success === true || smsLogFailure
        smsSent = smsDeliveredOrUnknown
        smsMeta = {
          success: smsDeliveredOrUnknown,
          code: smsCode,
          logFailure: smsLogFailure,
        }
      } catch (smsError) {
        logger.warn('Failed to send seat update SMS', {
          metadata: {
            bookingId: updateResult.booking_id,
            error: smsError instanceof Error ? smsError.message : String(smsError),
          },
        })
        smsMeta = { success: false, code: 'unexpected_exception', logFailure: false }
      }
    }

    if (bookingRow.event_id) {
      revalidatePath(`/events/${bookingRow.event_id}`)
    }
    revalidatePath('/events')
    revalidatePath('/table-bookings/foh')
    revalidatePath('/table-bookings/boh')
    revalidateTag('dashboard', { expire: 0 })

    return {
      success: true,
      data: {
        state: updateResult.state,
        reason: null,
        booking_id: updateResult.booking_id,
        old_seats: oldSeats,
        new_seats: newSeats,
        delta,
        sms_sent: smsSent
      },
      meta: {
        sms: smsMeta,
        table_booking_sync: tableBookingSyncMeta,
      },
    }
  } catch (error) {
    logger.error('Unexpected updateEventManualBookingSeats error', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'Failed to update booking seats.') }
  }
}

export async function cancelEventManualBooking(input: {
  bookingId: string
  sendSms?: boolean
  refundDecision?: 'none' | 'full' | 'partial'
  refundAmount?: number
}): Promise<CancelEventManualBookingResult> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to cancel event bookings.' }
    }

    const parsed = cancelEventManualBookingSchema.safeParse(input)
    if (!parsed.success) {
      return { error: parsed.error.issues[0]?.message || 'Invalid booking id.' }
    }

    const supabase = createAdminClient()
    const { data: bookingRow, error: bookingError } = await supabase.from('bookings')
      .select(`
        id,
        event_id,
        customer_id,
        seats,
        status,
        is_reminder_only,
        event:events(id, name, start_datetime, date, time, payment_mode, price, price_per_seat, online_discount_type, online_discount_value, is_free),
        customer:customers(id, first_name, mobile_number, sms_status)
      `)
      .eq('id', parsed.data.bookingId)
      .maybeSingle()

    if (bookingError || !bookingRow) {
      return { error: 'Booking not found.' }
    }

    const bookingStatus = typeof bookingRow.status === 'string' ? bookingRow.status : null
    if (bookingStatus === 'cancelled' || bookingStatus === 'expired') {
      return {
        success: true,
        data: {
          state: 'already_cancelled',
          reason: bookingStatus,
          booking_id: bookingRow.id,
          sms_sent: false,
          refund_status: 'none',
          refund_amount: 0
        }
      }
    }

    if (bookingStatus && !['confirmed', 'pending_payment'].includes(bookingStatus)) {
      return {
        success: true,
        data: {
          state: 'blocked',
          reason: 'status_not_cancellable',
          booking_id: bookingRow.id,
          sms_sent: false,
          refund_status: 'none',
          refund_amount: 0
        }
      }
    }

    // ── Manager refund decision (money actions are manager-only) ───────────────
    const eventForRefund = Array.isArray(bookingRow.event) ? bookingRow.event[0] : bookingRow.event
    const isPrepaidConfirmed =
      bookingStatus === 'confirmed' &&
      bookingRow.is_reminder_only !== true &&
      Boolean(bookingRow.customer_id) &&
      Boolean(bookingRow.event_id) &&
      Boolean(eventForRefund) &&
      (eventForRefund as any).payment_mode === 'prepaid'

    const { maxRefundable, paypalRefundable } = isPrepaidConfirmed
      ? await computeEventBookingRefundable(supabase, bookingRow.id)
      : { maxRefundable: 0, paypalRefundable: 0 }

    const { userId: actingUserId, mayRefund } = await resolveEventRefundActor(supabase)
    const refundDecision = parsed.data.refundDecision ?? 'none'

    // A paid booking can only be cancelled by a manager — it entails a refund decision.
    if (maxRefundable > 0 && !mayRefund) {
      return { error: 'Only a manager can cancel a paid booking. Please ask a manager to do this.' }
    }
    if (refundDecision !== 'none' && !mayRefund) {
      return { error: 'Only a manager can issue refunds.' }
    }

    let resolvedRefundAmount = 0
    if (refundDecision === 'full') {
      resolvedRefundAmount = maxRefundable
    } else if (refundDecision === 'partial') {
      const requested = toMoney(Math.max(0, Number(parsed.data.refundAmount ?? 0)))
      if (requested <= 0) {
        return { error: 'Enter a refund amount, or choose “No refund”.' }
      }
      if (requested > maxRefundable) {
        return { error: `Refund cannot exceed the amount paid (£${maxRefundable.toFixed(2)}).` }
      }
      resolvedRefundAmount = requested
    }

    const nowIso = new Date().toISOString()
    const { data: cancelledBooking, error: cancelError } = await supabase.from('bookings')
      .update({
        status: 'cancelled',
        cancelled_at: nowIso,
        cancelled_by: 'admin',
        updated_at: nowIso
      })
      .eq('id', bookingRow.id)
      // Only from the status the refund decision above was made on: a second click, a guest
      // cancelling, the hold job, or a payment landing in between must not be overwritten (and
      // must not send the cancellation messages twice).
      .eq('status', bookingStatus ?? 'confirmed')
      .select('id')
      .maybeSingle()

    if (cancelError) {
      return { error: cancelError.message || 'Failed to cancel booking.' }
    }

    if (!cancelledBooking) {
      const { data: currentRow } = await supabase.from('bookings')
        .select('id, status')
        .eq('id', bookingRow.id)
        .maybeSingle()
      const currentStatus = typeof currentRow?.status === 'string' ? currentRow.status : null
      if (!currentRow) {
        return { error: 'Booking not found.' }
      }
      if (currentStatus === 'cancelled' || currentStatus === 'expired') {
        return {
          success: true,
          data: {
            state: 'already_cancelled',
            reason: currentStatus,
            booking_id: bookingRow.id,
            sms_sent: false,
            refund_status: 'none',
            refund_amount: 0
          }
        }
      }
      return { error: 'This booking changed while it was being cancelled. Refresh the page and try again.' }
    }

    const [holdReleaseResult, tableBookingCancelResult] = await Promise.all([
      supabase.from('booking_holds')
        .update({
          status: 'released',
          released_at: nowIso,
          updated_at: nowIso
        })
        .eq('event_booking_id', bookingRow.id)
        .eq('status', 'active')
        .select('id'),
      supabase.from('table_bookings')
        .update({
          status: 'cancelled',
          cancellation_reason: 'event_booking_cancelled_admin',
          cancelled_at: nowIso,
          updated_at: nowIso
        })
        .eq('event_booking_id', bookingRow.id)
        .not('status', 'in', '(cancelled,no_show)')
        .select('id')
    ])

    const followupFailureSet = new Set<string>()
    let holdReleaseVerification: string | null = null
    let tableBookingCancelVerification: string | null = null
    let holdReleaseRemainingCount: number | null = null
    let tableBookingCancelRemainingCount: number | null = null

    if (holdReleaseResult?.error) {
      followupFailureSet.add('booking_holds_release')
    }
    if (tableBookingCancelResult?.error) {
      followupFailureSet.add('table_bookings_cancel')
    }

    const holdReleaseRows = Array.isArray(holdReleaseResult?.data) ? holdReleaseResult.data : null
    const tableBookingCancelRows = Array.isArray(tableBookingCancelResult?.data)
      ? tableBookingCancelResult.data
      : null

    if (!holdReleaseResult?.error && !holdReleaseRows) {
      followupFailureSet.add('booking_holds_release')
      holdReleaseVerification = 'mutation_result_unavailable'
    }

    if (!tableBookingCancelResult?.error && !tableBookingCancelRows) {
      followupFailureSet.add('table_bookings_cancel')
      tableBookingCancelVerification = 'mutation_result_unavailable'
    }

    if (followupFailureSet.size === 0) {
      if (holdReleaseRows && holdReleaseRows.length === 0) {
        const { data: remainingActiveHolds, error: remainingActiveHoldsError } = await (
          supabase.from('booking_holds')
        )
          .select('id')
          .eq('event_booking_id', bookingRow.id)
          .eq('status', 'active')

        if (remainingActiveHoldsError) {
          followupFailureSet.add('booking_holds_release')
          holdReleaseVerification = `verification_error:${remainingActiveHoldsError.message || 'unknown_error'}`
        } else if (!Array.isArray(remainingActiveHolds)) {
          followupFailureSet.add('booking_holds_release')
          holdReleaseVerification = 'verification_result_unavailable'
        } else if (remainingActiveHolds.length > 0) {
          followupFailureSet.add('booking_holds_release')
          holdReleaseVerification = 'active_rows_remaining'
          holdReleaseRemainingCount = remainingActiveHolds.length
        }
      }

      if (tableBookingCancelRows && tableBookingCancelRows.length === 0) {
        const {
          data: remainingActiveTableBookings,
          error: remainingActiveTableBookingsError
        } = await supabase.from('table_bookings')
          .select('id')
          .eq('event_booking_id', bookingRow.id)
          .not('status', 'in', '(cancelled,no_show)')

        if (remainingActiveTableBookingsError) {
          followupFailureSet.add('table_bookings_cancel')
          tableBookingCancelVerification = `verification_error:${remainingActiveTableBookingsError.message || 'unknown_error'}`
        } else if (!Array.isArray(remainingActiveTableBookings)) {
          followupFailureSet.add('table_bookings_cancel')
          tableBookingCancelVerification = 'verification_result_unavailable'
        } else if (remainingActiveTableBookings.length > 0) {
          followupFailureSet.add('table_bookings_cancel')
          tableBookingCancelVerification = 'active_rows_remaining'
          tableBookingCancelRemainingCount = remainingActiveTableBookings.length
        }
      }
    }

    const followupFailures = Array.from(followupFailureSet)

    if (bookingRow.event_id) {
      await syncPubOpsEventCalendarByEventId(supabase, bookingRow.event_id, {
        bookingId: bookingRow.id,
        context: 'admin_event_booking_cancelled',
      })
    }

    // The booking is already cancelled at this point, so follow-up failures must
    // NOT abort the flow — the manager's refund decision, customer notifications
    // and the audit trail still have to happen. Surface a warning instead.
    let followupWarning: string | null = null
    if (followupFailures.length > 0) {
      logger.warn('Event booking cancellation follow-up updates failed', {
        metadata: {
          bookingId: bookingRow.id,
          failures: followupFailures,
          holdReleaseError: holdReleaseResult?.error?.message,
          tableBookingCancelError: tableBookingCancelResult?.error?.message,
          holdReleaseVerification,
          tableBookingCancelVerification,
          holdReleaseRemainingCount,
          tableBookingCancelRemainingCount
        }
      })

      const warningParts: string[] = []
      if (followupFailureSet.has('booking_holds_release')) {
        warningParts.push('booking holds could not be released')
      }
      if (followupFailureSet.has('table_bookings_cancel')) {
        warningParts.push('linked table bookings could not be cancelled')
      }
      followupWarning = `Booking cancelled, but ${warningParts.join(' and ')}. Please refresh and contact engineering if this persists.`
    }

    const eventRecord = Array.isArray(bookingRow.event) ? bookingRow.event[0] : bookingRow.event
    const customerRecord = Array.isArray(bookingRow.customer) ? bookingRow.customer[0] : bookingRow.customer
    let refundStatus: EventRefundResult['status'] = 'none'
    let refundAmount = 0
    // Set when PayPal refunded the money but the payment record did not update.
    let refundStaffWarning: string | null = null
    // PayPal returns only what PayPal took. Any of the chosen refund paid at the bar is handed back
    // there and recorded from the booking's refund dialog (BK-135); staff are told how much.
    const paypalRefundAmount = toMoney(Math.min(resolvedRefundAmount, paypalRefundable))
    const barRefundAmount = toMoney(Math.max(0, resolvedRefundAmount - paypalRefundAmount))
    const barRefundWarning = barRefundAmount > 0
      ? `£${barRefundAmount.toFixed(2)} of this refund was paid at the bar. Hand it back, then record it with Refund, Record cash or card refund.`
      : null

    if (paypalRefundAmount > 0 && bookingRow.customer_id && bookingRow.event_id) {
      try {
        const refundResult = await processEventRefund(supabase, {
          bookingId: bookingRow.id,
          customerId: bookingRow.customer_id,
          eventId: bookingRow.event_id,
          amount: paypalRefundAmount,
          reason: 'staff_cancel_refund',
          metadata: {
            idempotency_key: `staff-cancel-refund:${bookingRow.id}`,
            cancelled_by: 'admin',
            initiated_by: actingUserId,
            decision: refundDecision,
            max_refundable: maxRefundable
          }
        })
        refundStatus = refundResult.status
        refundAmount = refundResult.amount
        refundStaffWarning = refundResult.staffWarning ?? null
      } catch (refundError) {
        refundStatus = 'manual_required'
        refundAmount = paypalRefundAmount
        logger.error('Failed to process event refund during staff cancellation', {
          error: refundError instanceof Error ? refundError : new Error(String(refundError)),
          metadata: {
            bookingId: bookingRow.id,
            customerId: bookingRow.customer_id,
            eventId: bookingRow.event_id,
            refundAmount: resolvedRefundAmount
          }
        })
      }
    }

    // Email first, a text only when no email goes (BK-167, owner decision D14). A cancellation on
    // the day of the event goes by both, so a guest on their way is told in time.
    const cancelState: { smsSent: boolean; smsMeta: SmsSafetyMeta } = { smsSent: false, smsMeta: null }
    const shouldSendSms = parsed.data.sendSms !== false
    const sendCancellationText = async (): Promise<EventTextAttempt> => {
    if (!(
      shouldSendSms &&
      customerRecord?.id &&
      typeof customerRecord.mobile_number === 'string' &&
      customerRecord.mobile_number.trim() &&
      customerRecord.sms_status === 'active'
    )) return null
      let smsSent = false
      let smsMeta: SmsSafetyMeta = null
      const smsBody = ensureReplyInstruction(
        buildEventBookingCancelledText({
          firstName: getSmartFirstName(customerRecord.first_name),
          eventName: eventRecord?.name || 'your event',
          // The date and time columns are a London wall clock reading, resolved in London.
          when: formatEventTextWhen(resolveEventStartIso({
            start_datetime: eventRecord?.start_datetime ?? null,
            date: eventRecord?.date ?? null,
            time: eventRecord?.time ?? null
          })),
          seats: Math.max(0, Number(bookingRow.seats || 0)),
          isReminderOnly: bookingRow.is_reminder_only === true,
          refundNote: buildStaffCancellationRefundNote({ refundStatus, refundAmount, paymentTaken: maxRefundable > 0, barRefundAmount })
        }),
        process.env.NEXT_PUBLIC_CONTACT_PHONE_NUMBER || process.env.TWILIO_PHONE_NUMBER || undefined
      )

      try {
        const smsResult = await sendSMS(customerRecord.mobile_number, smsBody, {
          customerId: customerRecord.id,
          metadata: {
            event_booking_id: bookingRow.id,
            event_id: bookingRow.event_id,
            template_key: 'event_booking_cancelled_admin'
          }
        })

        const smsCode = typeof smsResult.code === 'string' ? smsResult.code : null
        const smsLogFailure = smsResult.logFailure === true || smsCode === 'logging_failed'
        const smsDeliveredOrUnknown = smsResult.success === true || smsLogFailure
        smsSent = smsDeliveredOrUnknown
        smsMeta = { success: smsDeliveredOrUnknown, code: smsCode ?? (smsDeliveredOrUnknown ? null : 'send_failed'), logFailure: smsLogFailure }

        if (smsLogFailure) {
          logger.error('Event booking cancellation SMS sent but outbound message logging failed', {
            metadata: {
              bookingId: bookingRow.id,
              customerId: customerRecord.id,
              code: smsCode,
              logFailure: smsLogFailure,
            },
          })
        }
      } catch (smsError) {
        logger.warn('Event booking cancellation SMS threw unexpectedly', {
          metadata: {
            bookingId: bookingRow.id,
            customerId: customerRecord.id,
            error: smsError instanceof Error ? smsError.message : String(smsError)
          }
        })
        smsMeta = { success: false, code: 'unexpected_exception', logFailure: false }
      }
      cancelState.smsSent = smsSent
      cancelState.smsMeta = smsMeta
      return smsMeta
    }

    const eventDateIso = typeof eventRecord?.date === 'string' ? eventRecord.date : null
    const barRefundOnly = barRefundAmount > 0 && refundAmount <= 0
    await sendEventMessageEmailFirst({
      templateKey: 'event_booking_cancelled_admin',
      bookingId: bookingRow.id,
      eventId: bookingRow.event_id ?? null,
      customerId: bookingRow.customer_id ?? null,
      both: eventDateIso === getTodayIsoDate(),
      email: () => sendEventBookingCancelledEmail(supabase, {
        bookingId: bookingRow.id,
        refundStatus: barRefundOnly ? 'bar_refund_due' : refundStatus === 'none' ? null : refundStatus,
        // Zero is "no refund", not "a refund of £0.00". maxRefundable is what this booking actually
        // paid, so it decides whether a refund sentence has anything to say at all.
        refundAmount: barRefundOnly ? barRefundAmount : refundAmount > 0 ? refundAmount : null,
        ...(barRefundAmount > 0 && !barRefundOnly ? { barRefundAmount } : {}),
        currency: 'GBP',
        reason: 'staff_cancel',
        paymentTaken: maxRefundable > 0
      }),
      text: sendCancellationText,
    })
    const smsSent = cancelState.smsSent
    const smsMeta = cancelState.smsMeta

    await logAuditEvent({
      user_id: actingUserId ?? undefined,
      operation_type: 'update',
      resource_type: 'event_booking',
      resource_id: bookingRow.id,
      operation_status: 'success',
      additional_info: {
        action: 'cancel',
        refund_decision: refundDecision,
        refund_status: refundStatus,
        refund_amount: refundAmount,
        max_refundable: maxRefundable,
        followup_failures: followupFailures.length > 0 ? followupFailures : undefined
      }
    })

    if (bookingRow.customer_id) {
      await recordEventAnalyticsSafe(supabase, {
        customerId: bookingRow.customer_id,
        eventBookingId: bookingRow.id,
        eventType: 'event_booking_cancelled',
        metadata: {
          event_id: bookingRow.event_id,
          seats: bookingRow.seats,
          source: 'admin',
          sms_sent: smsSent,
          refund_status: refundStatus,
          refund_amount: refundAmount
        }
      }, {
        customerId: bookingRow.customer_id,
        eventId: bookingRow.event_id,
        eventBookingId: bookingRow.id,
        eventType: 'event_booking_cancelled'
      })
    }

    revalidatePath(`/events/${bookingRow.event_id}`)
    revalidatePath('/events')
    revalidatePath('/table-bookings/foh')
    revalidateTag('dashboard', { expire: 0 })

    return {
      success: true,
      data: {
        state: 'cancelled',
        reason: null,
        booking_id: bookingRow.id,
        sms_sent: smsSent,
        refund_status: refundStatus,
        refund_amount: refundAmount,
        warning: [followupWarning, refundStaffWarning, barRefundWarning].filter(Boolean).join(' ') || null
      },
      meta: {
        sms: smsMeta,
      },
    }
  } catch (error) {
    logger.error('Unexpected cancelEventManualBooking error', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'Failed to cancel booking.') }
  }
}
