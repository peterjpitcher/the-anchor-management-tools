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
  createEventManageToken,
} from '@/lib/events/manage-booking'
import {
  alertEventRefundRequest,
} from '@/lib/events/refund-requests'
import {
  sendEventTicketTransferredEmail,
} from '@/lib/email/event-ticket-emails'
import {
  syncPubOpsEventCalendarByEventId,
} from '@/lib/google-calendar-events'
import { sendSMS } from '@/lib/twilio'
import { ensureReplyInstruction } from '@/lib/sms/support'
import { getSmartFirstName } from '@/lib/sms/bulk'
import { logger } from '@/lib/logger'
import { resolveEventStartIso, type EventWhenSource } from '@/lib/events/event-when'
import { sendEventMessageEmailFirst } from '@/lib/events/event-guest-notify'
import {
  getErrorMessage,
  toMoney,
  type SmsSafetyMeta,
} from '@/lib/events/booking-action-helpers'

type RequiredSmsSafetyMeta = NonNullable<SmsSafetyMeta>

async function sendEventTransferSms(input: {
  supabase: ReturnType<typeof createAdminClient>
  bookingId: string
  customerId: string
  fromEventName: string
  toEventName: string
  eventStartIso?: string | null
  appBaseUrl?: string
  /** Amount the customer overpaid vs the new event; mentioned calmly when > 0. */
  overpayment?: number
}): Promise<RequiredSmsSafetyMeta> {
  const { data: customer, error: customerError } = await input.supabase
    .from('customers')
    .select('id, first_name, mobile_number, sms_status')
    .eq('id', input.customerId)
    .maybeSingle()

  if (customerError || !customer || customer.sms_status !== 'active' || !customer.mobile_number) {
    return { success: false, code: customerError ? 'safety_unavailable' : null, logFailure: false }
  }

  let manageLink: string | null = null
  try {
    const token = await createEventManageToken(input.supabase, {
      customerId: input.customerId,
      bookingId: input.bookingId,
      eventStartIso: input.eventStartIso,
      appBaseUrl: input.appBaseUrl || getAppUrl()
    })
    manageLink = token.url
  } catch {
    manageLink = null
  }

  const firstName = getSmartFirstName(customer.first_name)
  const overpaymentPart =
    typeof input.overpayment === 'number' && input.overpayment > 0
      // Not a promise of an amount: a manager decides the refund from what was paid (D7, BK-028).
      ? ` The new night costs £${input.overpayment.toFixed(2)} less than you paid, and we will be in touch about the difference.`
      : ''
  const body = ensureReplyInstruction(
    `The Anchor: Hi ${firstName}, your tickets have been transferred from ${input.fromEventName} to ${input.toEventName}.${overpaymentPart}${manageLink ? ` Manage booking: ${manageLink}` : ''}`,
    process.env.NEXT_PUBLIC_CONTACT_PHONE_NUMBER || process.env.TWILIO_PHONE_NUMBER || undefined
  )

  try {
    const smsResult = await sendSMS(customer.mobile_number, body, {
      customerId: customer.id,
      metadata: {
        event_booking_id: input.bookingId,
        template_key: 'event_ticket_transferred'
      }
    })
    const code = typeof smsResult.code === 'string' ? smsResult.code : null
    const logFailure = smsResult.logFailure === true || code === 'logging_failed'
    return { success: smsResult.success === true, code, logFailure }
  } catch (smsError) {
    logger.warn('Event transfer SMS send failed', {
      metadata: {
        bookingId: input.bookingId,
        customerId: input.customerId,
        error: smsError instanceof Error ? smsError.message : String(smsError)
      }
    })
    return { success: false, code: 'unexpected_exception', logFailure: false }
  }
}

const transferAnswersSchema = z.record(
  z.string().uuid(),
  z.record(z.string().min(1).max(100), z.string().max(2000))
)

const transferEventBookingSchema = z.object({
  bookingId: z.string().uuid(),
  targetEventId: z.string().uuid(),
  // The new night's answers for each guest, by guest id then question id (BK-028). A required
  // answer may be left to follow, as on any staff booking.
  answers: transferAnswersSchema.optional().default({}),
  sendSms: z.boolean().optional().default(true)
})

type TransferEventBookingResult =
  | { error: string }
  | {
      success: true
      data: {
        state: 'transferred' | 'blocked'
        reason: string | null
        original_booking_id: string
        new_booking_id: string | null
        sms_sent: boolean
        /** Paid beyond the new night's price, waiting for a manager as a refund request (D7). */
        overpayment?: number
        refund_request_id?: string | null
        /** Required answers left to follow on the new night. */
        answers_to_follow?: number
      }
      meta?: { sms: SmsSafetyMeta }
    }

type TransferRpcResult = {
  state?: string
  reason?: string
  new_booking_id?: string
  from_event_id?: string
  to_event_id?: string
  seats?: number
  paid_total?: number
  target_amount?: number
  overpayment?: number
  refund_request_id?: string | null
  answers_to_follow?: number
}

/**
 * Moves a paid or free booking to another night (BK-028, customer bookings review of 24 October
 * 2026; owner decision D7).
 *
 * The whole move is one database transaction, transfer_event_booking_v01: the replacement is
 * created and confirmed at once with no payment hold, so the guest is never sent "Complete your
 * payment"; its ticket lines map to the new night's ticket types by name; the guests travel with
 * their names and phones and the new night's answers; the payments move with the booking; the
 * original is cancelled with its table; the move is recorded. It used to run as a dozen separate
 * writes that emailed a payment link, lost ticket types (the deferred seat-sum check refused the
 * separate delete of ticket lines) and refused named bookings.
 *
 * A dearer night is refused. On a cheaper night the difference is not promised in a text: it is a
 * refund request a manager decides, and the manager inbox is told.
 */
export async function transferEventBooking(input: {
  bookingId: string
  targetEventId: string
  answers?: Record<string, Record<string, string>>
  sendSms?: boolean
}): Promise<TransferEventBookingResult> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to transfer event bookings.' }
    }

    const parsed = transferEventBookingSchema.safeParse(input)
    if (!parsed.success) {
      return { error: parsed.error.issues[0]?.message || 'Invalid transfer details.' }
    }

    const authSupabase = await createClient()
    const { data: { user }, error: authError } = await authSupabase.auth.getUser()
    if (authError || !user) {
      return { error: 'Unauthorized' }
    }

    const supabase = createAdminClient()
    const { data: bookingRow, error: bookingError } = await supabase
      .from('bookings')
      .select('id, event_id, customer_id, event:events(id, name, start_datetime, date, time)')
      .eq('id', parsed.data.bookingId)
      .maybeSingle()

    if (bookingError || !bookingRow) {
      return { error: 'Booking not found.' }
    }
    if (bookingRow.event_id === parsed.data.targetEventId) {
      return { error: 'Choose a different event.' }
    }

    const { data: rpcData, error: rpcError } = await supabase.rpc('transfer_event_booking_v01', {
      p_booking_id: parsed.data.bookingId,
      p_target_event_id: parsed.data.targetEventId,
      p_answers: parsed.data.answers,
      p_performed_by: user.id
    })
    if (rpcError) {
      logger.error('transfer_event_booking_v01 failed', {
        error: new Error(rpcError.message),
        metadata: { bookingId: parsed.data.bookingId, targetEventId: parsed.data.targetEventId, code: rpcError.code ?? null }
      })
      return { error: 'The booking could not be moved. Nothing has changed; please try again.' }
    }
    const moved = (rpcData ?? {}) as TransferRpcResult

    if (moved.state !== 'transferred' || !moved.new_booking_id) {
      return {
        success: true,
        data: {
          state: 'blocked',
          reason: moved.reason || 'target_event_unavailable',
          original_booking_id: parsed.data.bookingId,
          new_booking_id: null,
          sms_sent: false
        }
      }
    }

    const newBookingId = moved.new_booking_id
    const overpayment = toMoney(Math.max(0, Number(moved.overpayment ?? 0)))
    const fromEvent = Array.isArray(bookingRow.event) ? bookingRow.event[0] : bookingRow.event
    const { data: targetEvent } = await supabase
      .from('events')
      .select('id, name, start_datetime, date, time')
      .eq('id', parsed.data.targetEventId)
      .maybeSingle()

    if (moved.refund_request_id && overpayment > 0) {
      await alertEventRefundRequest(supabase, {
        requestId: moved.refund_request_id,
        bookingId: newBookingId,
        eventId: parsed.data.targetEventId,
        eventName: targetEvent?.name ?? null,
        kind: 'transfer_overpayment',
        amount: overpayment,
        pricePaid: typeof moved.paid_total === 'number' ? moved.paid_total : null
      })
    }

    // Email first, a text only when no email goes (BK-167, owner decision D14), as cancel and
    // mark-paid do. It used to send both every time.
    let smsMeta: SmsSafetyMeta = null
    const transferCustomerId = bookingRow.customer_id
    const transferOutcome = await sendEventMessageEmailFirst({
      templateKey: 'event_ticket_transferred',
      bookingId: newBookingId,
      eventId: parsed.data.targetEventId,
      customerId: transferCustomerId ?? null,
      email: () => sendEventTicketTransferredEmail(supabase, {
        bookingId: newBookingId,
        fromEventName: fromEvent?.name || 'your original event',
        toEventName: targetEvent?.name || 'your new event',
        // Two months of the same recurring night share a name, so the old date is what makes the
        // email readable: without it a move between two Quiz Nights said "from Quiz Night to
        // Quiz Night".
        fromEventStartIso: resolveEventStartIso(fromEvent as EventWhenSource | null),
        eventStartIso: resolveEventStartIso(targetEvent as EventWhenSource | null),
        appBaseUrl: getAppUrl(),
        overpayment
      }),
      text: parsed.data.sendSms !== false && transferCustomerId
        ? async () => {
            smsMeta = await sendEventTransferSms({
              supabase,
              bookingId: newBookingId,
              customerId: transferCustomerId,
              fromEventName: fromEvent?.name || 'your original event',
              toEventName: targetEvent?.name || 'your new event',
              eventStartIso: resolveEventStartIso(targetEvent as EventWhenSource | null),
              appBaseUrl: getAppUrl(),
              overpayment
            })
            return smsMeta
          }
        : null,
    })
    const smsSent = transferOutcome.texted

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email ?? undefined,
      operation_type: 'transfer_event_booking',
      resource_type: 'event_booking',
      resource_id: parsed.data.bookingId,
      operation_status: 'success',
      additional_info: {
        new_booking_id: newBookingId,
        from_event_id: bookingRow.event_id,
        to_event_id: parsed.data.targetEventId,
        paid_total: moved.paid_total ?? null,
        target_amount: moved.target_amount ?? null,
        overpayment,
        refund_request_id: moved.refund_request_id ?? null,
        answers_to_follow: moved.answers_to_follow ?? 0
      }
    })

    await Promise.allSettled([
      bookingRow.event_id
        ? syncPubOpsEventCalendarByEventId(supabase, bookingRow.event_id, {
            bookingId: parsed.data.bookingId,
            context: 'admin_event_booking_transferred_from',
          })
        : Promise.resolve(),
      syncPubOpsEventCalendarByEventId(supabase, parsed.data.targetEventId, {
        bookingId: newBookingId,
        context: 'admin_event_booking_transferred_to',
      })
    ])

    if (bookingRow.event_id) revalidatePath(`/events/${bookingRow.event_id}`)
    revalidatePath(`/events/${parsed.data.targetEventId}`)
    revalidatePath('/events')
    revalidatePath('/table-bookings/foh')
    revalidateTag('dashboard', { expire: 0 })

    return {
      success: true,
      data: {
        state: 'transferred',
        reason: null,
        original_booking_id: parsed.data.bookingId,
        new_booking_id: newBookingId,
        sms_sent: smsSent,
        overpayment,
        refund_request_id: moved.refund_request_id ?? null,
        answers_to_follow: Number(moved.answers_to_follow ?? 0)
      },
      meta: { sms: smsMeta }
    }
  } catch (error) {
    logger.error('Unexpected transferEventBooking error', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'Failed to transfer booking.') }
  }
}

type TransferPreviewResult =
  | { error: string }
  | {
      success: true
      data: {
        guests: Array<{ id: string; name: string }>
        questions: Array<{ id: string; label: string; type: string; required: boolean; options: string[] }>
        /** Answers already given that match a new night's question by its wording. */
        prefill: Record<string, Record<string, string>>
      }
    }

/**
 * What a move to another night asks (BK-028): the new night's questions for each guest, with the
 * answers already given carried over where a question reads the same.
 */
export async function getEventTransferPreview(bookingId: string, targetEventId: string): Promise<TransferPreviewResult> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'You do not have permission to transfer event bookings.' }
    }
    if (!z.string().uuid().safeParse(bookingId).success || !z.string().uuid().safeParse(targetEventId).success) {
      return { error: 'Booking not found.' }
    }
    const supabase = createAdminClient()
    const [{ data: bookingRow, error: bookingError }, { data: targetEvent, error: eventError }] = await Promise.all([
      supabase.from('bookings').select('id, attendees').eq('id', bookingId).maybeSingle(),
      supabase.from('events').select('id, booking_questions').eq('id', targetEventId).maybeSingle()
    ])
    if (bookingError || !bookingRow) return { error: 'Booking not found.' }
    if (eventError || !targetEvent) return { error: 'Target event not found.' }

    const questions = (Array.isArray(targetEvent.booking_questions) ? targetEvent.booking_questions : [])
      .map((raw) => raw as Record<string, unknown>)
      .filter((q) => typeof q.id === 'string' && typeof q.label === 'string')
      .map((q) => ({
        id: String(q.id),
        label: String(q.label),
        type: typeof q.type === 'string' ? q.type : 'text',
        required: q.required === true,
        options: Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === 'string') : []
      }))
    const attendees = Array.isArray(bookingRow.attendees) ? (bookingRow.attendees as Array<Record<string, unknown>>) : []
    const guests = attendees
      .filter((a) => typeof a.id === 'string')
      .map((a) => ({ id: String(a.id), name: typeof a.name === 'string' ? a.name : '' }))
    const prefill: Record<string, Record<string, string>> = {}
    const normalise = (value: string) => value.trim().toLowerCase()
    for (const attendee of attendees) {
      if (typeof attendee.id !== 'string') continue
      const given = Array.isArray(attendee.answers) ? (attendee.answers as Array<Record<string, unknown>>) : []
      const answers: Record<string, string> = {}
      for (const question of questions) {
        const match = given.find((answer) => typeof answer.label === 'string' && normalise(answer.label) === normalise(question.label))
        const value = typeof match?.value === 'string' ? match.value : ''
        if (!value) continue
        if (question.type === 'yes_no' && value !== 'yes' && value !== 'no') continue
        if (question.type === 'choice' && !question.options.includes(value)) continue
        answers[question.id] = value
      }
      prefill[attendee.id] = answers
    }
    return { success: true, data: { guests, questions, prefill } }
  } catch (error) {
    logger.error('Failed to load the event transfer preview', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'Failed to load the questions for the new night.') }
  }
}
