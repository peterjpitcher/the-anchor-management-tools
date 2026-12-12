import type { SupabaseClient } from '@supabase/supabase-js'
import { recordAnalyticsEvent } from '@/lib/analytics/events'
import { logger } from '@/lib/logger'
import { getCanonicalDeposit, requiresDeposit } from '@/lib/table-bookings/deposit'
import { isChristmasBookingType } from '@/lib/table-bookings/christmas'

const DEFAULT_FEE_PER_HEAD = 15

function parseFeePerHeadSetting(value: any): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }

  if (typeof value === 'string') {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }

  if (value && typeof value === 'object') {
    const nested = Number((value as Record<string, unknown>).per_head || (value as Record<string, unknown>).amount)
    if (Number.isFinite(nested) && nested > 0) {
      return nested
    }
  }

  return DEFAULT_FEE_PER_HEAD
}

export async function getFeePerHead(
  supabase: SupabaseClient<any, 'public', any>
): Promise<number> {
  const { data, error } = await supabase
    .from('system_settings')
    .select('value')
    .in('key', ['fee_per_head_amount_gbp', 'table_booking_fee_per_head', 'booking_fee_per_head'])
    .order('updated_at', { ascending: false })
    .limit(1)

  if (error || !data || data.length === 0) {
    return DEFAULT_FEE_PER_HEAD
  }

  return parseFeePerHeadSetting((data[0] as any).value)
}

export type TableBookingForFoh = {
  id: string
  customer_id: string | null
  booking_reference: string | null
  status: string
  booking_type: string | null
  payment_status: string | null
  deposit_waived: boolean | null
  paypal_deposit_capture_id: string | null
  party_size: number | null
  committed_party_size: number | null
  /** What the deposit step recorded, if anything. The PayPal create-order route does not write it. */
  deposit_amount?: number | string | null
  deposit_amount_locked?: number | string | null
  christmas_diner_count?: number | null
  booking_date: string
  booking_time: string
  duration_minutes: number | null
  start_datetime: string | null
  end_datetime: string | null
  high_chair_count?: number
  is_outside_seating?: boolean
  /** Set when this table is the table half of an event booking (BK-074). */
  event_booking_id?: string | null
  seated_at?: string | null
  left_at?: string | null
}

export async function getTableBookingForFoh(
  supabase: SupabaseClient<any, 'public', any>,
  bookingId: string
): Promise<TableBookingForFoh | null> {
  const { data, error } = await supabase.from('table_bookings')
    .select(
      'id, customer_id, booking_reference, status, booking_type, payment_status, deposit_waived, paypal_deposit_capture_id, party_size, committed_party_size, deposit_amount, deposit_amount_locked, christmas_diner_count, booking_date, booking_time, duration_minutes, start_datetime, end_datetime, seated_at, left_at, high_chair_count, is_outside_seating, event_booking_id'
    )
    .eq('id', bookingId)
    .maybeSingle()

  if (error || !data) {
    return null
  }

  return data as TableBookingForFoh
}

export function hasUnpaidRequiredDeposit(
  booking: Pick<TableBookingForFoh, 'status' | 'payment_status' | 'deposit_waived' | 'party_size' | 'committed_party_size'>
    & Partial<Pick<TableBookingForFoh, 'paypal_deposit_capture_id' | 'booking_type' | 'deposit_amount' | 'deposit_amount_locked' | 'christmas_diner_count'>>
): boolean {
  if (booking.deposit_waived === true) return false
  if (booking.payment_status === 'completed' || booking.paypal_deposit_capture_id) return false

  const partySize = Math.max(
    0,
    Number(booking.committed_party_size ?? booking.party_size ?? 0)
  )

  // Christmas bookings owe a deposit at any party size, so callers must pass
  // booking_type through or a Christmas party of 6 would read as fully paid.
  // The party-size and Christmas rule, or a deposit the booking itself says is owed (a seasonal
  // period can set one at any size). The canonical reader looks at the recorded amount first and
  // computes from the booking otherwise, so it also covers a booking whose amount was never
  // written, as the PayPal create-order route leaves it. The state check below keeps a booking
  // taken without a deposit before the threshold moved from being asked for one now.
  const owedByRule = requiresDeposit(partySize, { isChristmas: isChristmasBookingType(booking.booking_type) })
  const owedByRecord = getCanonicalDeposit(
    {
      party_size: partySize,
      deposit_amount: booking.deposit_amount,
      deposit_amount_locked: booking.deposit_amount_locked,
      status: booking.status,
      payment_status: booking.payment_status,
      deposit_waived: booking.deposit_waived,
      booking_type: booking.booking_type,
      christmas_diner_count: booking.christmas_diner_count,
    },
  ) > 0
  if (!owedByRule && !owedByRecord) return false

  return booking.status === 'pending_payment' || booking.payment_status === 'pending'
}

export async function recordWalkoutForBooking(
  supabase: SupabaseClient<any, 'public', any>,
  input: {
    bookingId: string
    customerId?: string | null
    amount: number
    recordedByUserId: string
    notes?: string | null
  }
): Promise<{ amount: number }> {
  const amount = Number(input.amount.toFixed(2))

  if (!Number.isFinite(amount) || amount <= 0) {
    return { amount: 0 }
  }

  // A walkout is worth recording against the customer even though nothing is
  // collected, so the next booking from them carries the history. Analytics is
  // the only side effect: charge requests were withdrawn because no card is
  // ever held for a table booking, so nothing here could ever be charged.
  if (input.customerId) {
    try {
      await recordAnalyticsEvent(supabase, {
        customerId: input.customerId,
        tableBookingId: input.bookingId,
        eventType: 'walkout_recorded',
        metadata: {
          amount,
          currency: 'GBP',
          recorded_by: 'foh',
          recorded_by_user_id: input.recordedByUserId,
          notes: input.notes ?? null
        }
      })
    } catch (analyticsError) {
      logger.warn('Failed recording FOH walkout analytics event', {
        metadata: {
          bookingId: input.bookingId,
          customerId: input.customerId,
          error: analyticsError instanceof Error ? analyticsError.message : String(analyticsError)
        }
      })
    }
  }

  return { amount }
}
