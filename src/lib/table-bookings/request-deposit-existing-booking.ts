import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/app/actions/audit'
import { logger } from '@/lib/logger'
import { createTablePaymentToken } from '@/lib/table-bookings/bookings'
import { isChristmasBookingType } from '@/lib/table-bookings/christmas'
import { computeDepositAmount, LARGE_GROUP_DEPOSIT_PER_PERSON_GBP } from '@/lib/table-bookings/deposit'
import { describePartySizeDeposit } from '@/lib/table-bookings/guest-texts'
import type { GuestNotificationOutcome } from '@/lib/table-bookings/guest-notification-outcome'
import { sendPartySizeDepositRequestEmailFirst } from '@/lib/table-bookings/staff-deposit-transitions'

/**
 * A manager asks a booking that was taken before the group deposit applied to a party its size to
 * pay that deposit now (owner decision, 7 December 2026, for the bookings of 7 to 14 taken while
 * the rule started at 15).
 *
 * Nothing else asks such a booking: the deposit is requested when a booking is made or when a
 * party grows across the line, and a booking already over the line that owes nothing is left alone
 * (staff-deposit-transitions.ts). This is the one deliberate way to ask it.
 *
 * The booking STAYS CONFIRMED with the deposit owed, exactly as a booking converted to Christmas
 * dinner does (christmas-conversion.ts): payment_status pending, the amount from the one rule, and
 * hold_expires_at set to the booking's start, which is only how long the payment link takes the
 * money. There is no hold row and the status never becomes pending_payment, so the timeout cron
 * (which reads pending_payment only) has nothing to cancel. The guest gets ONE request, by email
 * first, which says the rule came in after they booked and never that their party size changed.
 *
 * Only the ordinary group rule is asked for here. A Christmas booking, a booking on an accepted
 * seasonal menu, an event table, a party already seated, a waived deposit, a paid deposit and a
 * booking that already owes one are all refused with a sentence staff can act on.
 */

export type RequestDepositFromExistingBookingResult =
  | {
      ok: true
      bookingReference: string | null
      partySize: number
      depositAmount: number
      depositUrl: string
      /** When the payment link stops taking the money: the booking's start. */
      linkExpiresAt: string
      notification: GuestNotificationOutcome
      warning: string | null
    }
  | { ok: false; status: 404 | 409 | 500; error: string }

const BOOKING_COLUMNS =
  'id, booking_reference, customer_id, party_size, status, payment_status, booking_type, booking_date, start_datetime, ' +
  'deposit_amount, deposit_amount_locked, deposit_waived, deposit_rule, paypal_deposit_capture_id, ' +
  'booking_period_id, booking_period_name, booking_period_answer, event_id, is_venue_event, seated_at, left_at'

type ExistingBooking = {
  id: string
  booking_reference: string | null
  customer_id: string | null
  party_size: number | null
  status: string | null
  payment_status: string | null
  booking_type: string | null
  booking_date: string | null
  start_datetime: string | null
  deposit_amount: number | string | null
  deposit_amount_locked: number | string | null
  deposit_waived: boolean | null
  deposit_rule: string | null
  paypal_deposit_capture_id: string | null
  booking_period_id: string | null
  booking_period_name: string | null
  booking_period_answer: boolean | null
  event_id: string | null
  is_venue_event: boolean | null
  seated_at: string | null
  left_at: string | null
}

function formatGbp(amount: number): string {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(amount)
}

/** Why this booking cannot be asked, or null when it can. */
function refusal(booking: ExistingBooking, partySize: number, depositAmount: number, now: Date): string | null {
  if (booking.status !== 'confirmed') {
    return `Only a confirmed booking can be asked for a deposit. This one is ${String(booking.status || 'not confirmed').replace(/_/g, ' ')}.`
  }
  // A party already at its table is never sent to a payment screen (owner decision, 22 November
  // 2026). Seating keeps the status confirmed, so the status check above does not catch it.
  if (booking.seated_at || booking.left_at) return 'This party has already been seated, so no deposit is asked for.'
  if (booking.deposit_waived === true) return 'The deposit on this booking has been waived.'
  if (booking.paypal_deposit_capture_id || booking.payment_status) {
    return 'This booking already has a deposit owed or paid. Use the deposit actions on the booking instead.'
  }
  if (booking.event_id || booking.is_venue_event === true) return 'Event tables do not take a table deposit.'
  if (isChristmasBookingType(booking.booking_type) || (booking.booking_period_answer === true && booking.booking_period_id)) {
    return 'This booking is on a seasonal menu, which has its own deposit. It cannot be asked for the group deposit here.'
  }
  if (!booking.customer_id) return 'This booking has no customer to ask.'
  const startMs = booking.start_datetime ? Date.parse(booking.start_datetime) : Number.NaN
  if (!Number.isFinite(startMs) || startMs <= now.getTime()) return 'This booking has already started.'
  if (depositAmount <= 0) return `A party of ${partySize} does not owe a deposit.`
  return null
}

export async function requestDepositFromExistingBooking(
  supabase: SupabaseClient<any, 'public', any>,
  input: { bookingId: string; userId: string; reason: string; appBaseUrl: string }
): Promise<RequestDepositFromExistingBookingResult> {
  const { data, error } = await supabase
    .from('table_bookings')
    .select(BOOKING_COLUMNS)
    .eq('id', input.bookingId)
    .maybeSingle()

  if (error) {
    logger.error('Could not load a booking to ask it for a deposit', {
      error: new Error(error.message),
      metadata: { tableBookingId: input.bookingId, code: error.code, details: error.details, hint: error.hint },
    })
    return { ok: false, status: 500, error: 'Failed to load the booking.' }
  }
  if (!data) return { ok: false, status: 404, error: 'Booking not found' }

  const booking = data as unknown as ExistingBooking
  const partySize = Math.max(1, Math.floor(Number(booking.party_size || 1)))
  const depositAmount = computeDepositAmount(partySize)
  const refused = refusal(booking, partySize, depositAmount, new Date())
  if (refused) return { ok: false, status: 409, error: refused }

  const customerId = booking.customer_id as string
  const startIso = new Date(Date.parse(booking.start_datetime as string)).toISOString()

  // Claimed in one conditional update, so two requests at once cannot both ask the guest, and a
  // deposit paid, owed or waived since the read above is never written over.
  const { data: claimed, error: claimError } = await supabase
    .from('table_bookings')
    .update({
      payment_status: 'pending',
      payment_method: 'payment_link',
      // How long the payment link and the PayPal capture take the money: until the booking starts.
      hold_expires_at: startIso,
      deposit_amount: depositAmount,
      deposit_rule: 'group',
      deposit_basis: 'per_head',
      deposit_rate: LARGE_GROUP_DEPOSIT_PER_PERSON_GBP,
      paypal_deposit_order_id: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', booking.id)
    .eq('status', 'confirmed')
    .eq('deposit_waived', false)
    .is('payment_status', null)
    .is('paypal_deposit_capture_id', null)
    // Seated since the read above: leave it alone.
    .is('seated_at', null)
    .select('id')
    .maybeSingle()

  if (claimError) {
    logger.error('Could not record a deposit as owed on an existing booking', {
      error: new Error(claimError.message),
      metadata: { tableBookingId: booking.id, code: claimError.code, details: claimError.details, hint: claimError.hint },
    })
    return { ok: false, status: 500, error: 'The deposit could not be recorded. Nothing was sent; please try again.' }
  }
  if (!claimed) {
    return { ok: false, status: 409, error: 'This booking has just changed. Refresh to see it as it is now.' }
  }

  await logAuditEvent({
    user_id: input.userId,
    operation_type: 'table_booking.deposit_owed',
    resource_type: 'table_booking',
    resource_id: booking.id,
    operation_status: 'success',
    old_values: { payment_status: null, deposit_amount: null, deposit_rule: booking.deposit_rule },
    new_values: { payment_status: 'pending', deposit_amount: depositAmount, deposit_rule: 'group', status: 'confirmed' },
    additional_info: {
      trigger: 'deposit_rule_now_applies',
      stays_confirmed: true,
      hold_expires_at: startIso,
      note: input.reason,
    },
  }).catch(() => {})

  let depositUrl: string
  try {
    const token = await createTablePaymentToken(createAdminClient(), {
      customerId,
      tableBookingId: booking.id,
      holdExpiresAt: startIso,
      appBaseUrl: input.appBaseUrl,
    })
    depositUrl = token.url
  } catch (linkError) {
    const message = linkError instanceof Error ? linkError.message : String(linkError)
    logger.error('A deposit was recorded as owed but its payment link could not be made', {
      error: linkError instanceof Error ? linkError : new Error(message),
      metadata: { tableBookingId: booking.id },
    })
    return {
      ok: false,
      status: 500,
      error:
        `The booking now owes a ${formatGbp(depositAmount)} deposit, but the payment link could not be made and nothing was sent. ` +
        'Copy a deposit link from the booking page and send it to the guest.',
    }
  }

  const notification = await sendPartySizeDepositRequestEmailFirst(supabase, {
    booking: {
      ...booking,
      payment_status: 'pending',
      deposit_amount: depositAmount,
      deposit_rule: 'group',
    },
    customerId,
    newPartySize: partySize,
    depositAmount,
    paymentUrl: depositUrl,
    holdExpiresAt: startIso,
    wording: describePartySizeDeposit({
      newPartySize: partySize,
      depositAmount,
      isChristmas: false,
      bookingType: booking.booking_type,
    }),
    stillBooked: true,
    trigger: 'deposit_rule_now_applies',
    perPersonGbp: LARGE_GROUP_DEPOSIT_PER_PERSON_GBP,
  })

  return {
    ok: true,
    bookingReference: booking.booking_reference,
    partySize,
    depositAmount,
    depositUrl,
    linkExpiresAt: startIso,
    notification,
    warning:
      notification.status === 'sent'
        ? null
        : `The booking now owes a ${formatGbp(depositAmount)} deposit, but the request could not be sent to the guest. ` +
          'Send them the payment link from the booking page.',
  }
}
