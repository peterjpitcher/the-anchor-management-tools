import type { SupabaseClient } from '@supabase/supabase-js'
import { getTodayIsoDate, shiftIsoDate } from '@/lib/dateUtils'
import { logger } from '@/lib/logger'
import { hasBookingStarted, isAnswerable } from '@/lib/table-bookings/confirm-token'

/**
 * The call list for the day-before 'please confirm' text (BK-094, customer bookings review of 24
 * October 2026). Guests asked to tap to confirm who have not answered sit in the view
 * table_bookings_awaiting_confirmation; nothing showed it to staff, so nobody rang them.
 *
 * Read with the service role after a table_bookings view check. A call is recorded as an audit row
 * ('table_booking.confirmation_call_made', ids only), so no new column or table is needed; the
 * guest's name and number are read from the booking when the list is shown.
 */

export const CONFIRMATION_CALL_OPERATION = 'table_booking.confirmation_call_made'
export const CONFIRMED_BY_PHONE_OPERATION = 'table_booking.confirmed_by_phone'

export type AwaitingConfirmationItem = {
  bookingId: string
  bookingReference: string | null
  bookingDate: string
  bookingTime: string | null
  partySize: number | null
  customerId: string | null
  guestName: string | null
  phone: string | null
  reminderSentAt: string | null
  /** When someone recorded that they rang the guest, or null. */
  calledAt: string | null
}

type Client = SupabaseClient<any, 'public', any>

/** Today's and tomorrow's silent guests (London dates), soonest first. Throws on a failed read. */
export async function listAwaitingConfirmation(
  supabase: Client,
  options: { today?: string } = {}
): Promise<AwaitingConfirmationItem[]> {
  const today = options.today ?? getTodayIsoDate()
  const tomorrow = shiftIsoDate(today, 1) ?? today

  const { data: rows, error } = await supabase
    .from('table_bookings_awaiting_confirmation')
    .select('id, booking_reference, booking_date, booking_time, party_size, customer_id, reminder_sent_at')
    .gte('booking_date', today)
    .lte('booking_date', tomorrow)
    .order('booking_date', { ascending: true })
    .order('booking_time', { ascending: true })
  if (error) throw new Error(error.message)

  const list = (rows ?? []).filter((row) => typeof row?.id === 'string')
  if (list.length === 0) return []

  const bookingIds = list.map((row) => row.id as string)
  const customerIds = Array.from(
    new Set(list.map((row) => row.customer_id).filter((id): id is string => typeof id === 'string'))
  )

  const [customersResult, callsResult] = await Promise.all([
    customerIds.length > 0
      ? supabase.from('customers').select('id, first_name, last_name, mobile_e164, mobile_number').in('id', customerIds)
      : Promise.resolve({ data: [], error: null }),
    supabase
      .from('audit_logs')
      .select('resource_id, created_at')
      .eq('resource_type', 'table_booking')
      .eq('operation_type', CONFIRMATION_CALL_OPERATION)
      .in('resource_id', bookingIds)
      .order('created_at', { ascending: false }),
  ])
  if (customersResult.error) throw new Error(customersResult.error.message)
  if (callsResult.error) throw new Error(callsResult.error.message)

  const customerById = new Map<string, { first_name: string | null; last_name: string | null; mobile_e164: string | null; mobile_number: string | null }>()
  for (const customer of customersResult.data ?? []) {
    customerById.set(customer.id as string, customer as never)
  }
  const calledAtByBooking = new Map<string, string>()
  for (const call of callsResult.data ?? []) {
    const id = typeof call?.resource_id === 'string' ? call.resource_id : null
    if (id && !calledAtByBooking.has(id)) calledAtByBooking.set(id, String(call.created_at))
  }

  return list.map((row): AwaitingConfirmationItem => {
    const customer = typeof row.customer_id === 'string' ? customerById.get(row.customer_id) : undefined
    const name = [customer?.first_name, customer?.last_name].filter(Boolean).join(' ').trim()
    return {
      bookingId: row.id as string,
      bookingReference: (row.booking_reference as string | null) ?? null,
      bookingDate: row.booking_date as string,
      bookingTime: (row.booking_time as string | null) ?? null,
      partySize: typeof row.party_size === 'number' ? row.party_size : null,
      customerId: (row.customer_id as string | null) ?? null,
      guestName: name || null,
      phone: customer?.mobile_number || customer?.mobile_e164 || null,
      reminderSentAt: (row.reminder_sent_at as string | null) ?? null,
      calledAt: calledAtByBooking.get(row.id as string) ?? null,
    }
  })
}

/** "Rung them": records who rang a silent guest. Throws when it could not be saved. */
export async function markConfirmationCallMade(
  supabase: Client,
  input: { bookingId: string; userId: string }
): Promise<void> {
  const { error } = await supabase.from('audit_logs').insert({
    user_id: input.userId,
    operation_type: CONFIRMATION_CALL_OPERATION,
    resource_type: 'table_booking',
    resource_id: input.bookingId,
    operation_status: 'success',
    additional_info: { comm_type: 'table_booking_confirm_reminder' },
  })
  if (error) throw new Error(error.message)
}

export type ConfirmByPhoneRefusal = 'not_found' | 'not_confirmed' | 'already_confirmed' | 'started'

export type ConfirmByPhoneResult = { ok: true } | { ok: false; reason: ConfirmByPhoneRefusal }

/** What staff read when a phone confirmation is refused. */
export const CONFIRM_BY_PHONE_REFUSAL_MESSAGES: Record<ConfirmByPhoneRefusal, string> = {
  not_found: 'That booking was not found.',
  not_confirmed: 'This booking is cancelled or not confirmed, so it cannot be confirmed by phone.',
  already_confirmed: 'This booking is already confirmed by the guest.',
  started: 'This booking has already started, so it cannot be confirmed now.',
}

type ConfirmByPhoneBooking = {
  id: string
  status: string | null
  guest_confirmed_at: string | null
  booking_date: string | null
  booking_time: string | null
  start_datetime: string | null
}

const CONFIRM_BY_PHONE_COLUMNS = 'id, status, guest_confirmed_at, booking_date, booking_time, start_datetime'

/**
 * The same rule the guest page applies before it takes a "yes" (confirm-token.ts): the booking
 * must be confirmed and not yet started, and nothing may already have answered it.
 */
function refusalFor(booking: ConfirmByPhoneBooking, now: Date): ConfirmByPhoneRefusal | null {
  if (!isAnswerable(booking.status ?? '')) return 'not_confirmed'
  if (booking.guest_confirmed_at) return 'already_confirmed'
  const started = hasBookingStarted(
    {
      startDateTime: booking.start_datetime,
      bookingDate: booking.booking_date ?? '',
      bookingTime: booking.booking_time,
    },
    now
  )
  return started ? 'started' : null
}

async function readBooking(supabase: Client, bookingId: string): Promise<ConfirmByPhoneBooking | null> {
  const { data, error } = await supabase
    .from('table_bookings')
    .select(CONFIRM_BY_PHONE_COLUMNS)
    .eq('id', bookingId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return (data as ConfirmByPhoneBooking | null) ?? null
}

/**
 * "Confirmed by phone": staff spoke to the guest and they said they are coming. Sets
 * guest_confirmed_at, the same column the guest's own tap sets, so the guest leaves the call list.
 *
 * The update repeats the status and unanswered conditions, so a guest who taps the link between
 * the read and the write is never overwritten. Throws when the booking could not be read or saved.
 * A failed audit row is logged but does not undo the confirmation, which has already happened.
 */
export async function confirmBookingByPhone(
  supabase: Client,
  input: { bookingId: string; userId: string; now?: Date }
): Promise<ConfirmByPhoneResult> {
  const now = input.now ?? new Date()
  const booking = await readBooking(supabase, input.bookingId)
  if (!booking) return { ok: false, reason: 'not_found' }
  const refusal = refusalFor(booking, now)
  if (refusal) return { ok: false, reason: refusal }

  const { data: updated, error } = await supabase
    .from('table_bookings')
    .update({ guest_confirmed_at: now.toISOString() })
    .eq('id', input.bookingId)
    .eq('status', 'confirmed')
    .is('guest_confirmed_at', null)
    .select('id')
  if (error) throw new Error(error.message)

  if (!updated || updated.length === 0) {
    // Changed under us: say what it is now rather than pretend it saved.
    const current = await readBooking(supabase, input.bookingId)
    if (!current) return { ok: false, reason: 'not_found' }
    return { ok: false, reason: refusalFor(current, now) ?? 'already_confirmed' }
  }

  const { error: auditError } = await supabase.from('audit_logs').insert({
    user_id: input.userId,
    operation_type: CONFIRMED_BY_PHONE_OPERATION,
    resource_type: 'table_booking',
    resource_id: input.bookingId,
    operation_status: 'success',
    additional_info: { comm_type: 'table_booking_confirm_reminder' },
  })
  if (auditError) {
    logger.error('A booking was confirmed by phone but the audit row was not saved', {
      metadata: { bookingId: input.bookingId, error: auditError.message },
    })
  }
  return { ok: true }
}
