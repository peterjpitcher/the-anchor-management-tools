import type { SupabaseClient } from '@supabase/supabase-js'
import { hashGuestToken } from '@/lib/guest/tokens'

/**
 * Ties private feedback to the booking whose review request prompted it.
 *
 * Every review request carries its own `/r/<token>` link. That redirect passes the token on to the
 * feedback page as `?v=`, the form posts it back, and the booking is looked up here from the token.
 * The browser never sends a booking id, so feedback cannot be pinned on somebody else's visit.
 *
 * It travels in the address rather than in a cookie on purpose: a cookie that is not needed to run
 * the page would need the guest's consent, and one left over from an old link would tie later,
 * unrelated feedback to the wrong booking.
 *
 * The visit (when, how many, which table) goes in the manager email and the inbox. Who booked it
 * (name, mobile, email) goes in the staff inbox only, behind the feedback permission (owner
 * decision of 15 December 2026, the same day, reversing "visit only" so a complaint can be traced
 * to the guest). `FEEDBACK_VISIT_SELECT` must stay free of contact details because the manager
 * email is built from it; `FEEDBACK_BOOKER_SELECT` is the inbox's alone.
 */

export const FEEDBACK_VISIT_PARAM = 'v'

const VISIT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,128}$/

export interface FeedbackVisitLink {
  table_booking_id: string | null
  event_booking_id: string | null
  private_booking_id: string | null
}

export function sanitizeVisitToken(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return VISIT_TOKEN_PATTERN.test(trimmed) ? trimmed : null
}

function isOwnHost(hostname: string): boolean {
  return hostname === 'management.orangejelly.co.uk'
    || hostname === 'the-anchor.pub'
    || hostname.endsWith('.the-anchor.pub')
}

/** Adds the visit token to the feedback page's address. Any other destination is left alone. */
export function withVisitToken(target: string, rawToken: string): string {
  const token = sanitizeVisitToken(rawToken)
  if (!token) return target
  try {
    const url = new URL(target)
    if (!isOwnHost(url.hostname)) return target
    url.searchParams.set(FEEDBACK_VISIT_PARAM, token)
    return url.toString()
  } catch {
    return target
  }
}

/**
 * The booking behind a review link, or null. Never throws: feedback must save with or without it.
 * Expiry is ignored, because an old link still names the right visit and opens nothing.
 */
export async function findFeedbackVisitLink(
  supabase: SupabaseClient<any, 'public', any>,
  rawToken: unknown
): Promise<FeedbackVisitLink | null> {
  const token = sanitizeVisitToken(rawToken)
  if (!token) return null
  try {
    const { data, error } = await supabase
      .from('guest_tokens')
      .select('table_booking_id, event_booking_id, private_booking_id')
      .eq('hashed_token', hashGuestToken(token))
      .eq('action_type', 'review_redirect')
      .maybeSingle()
    if (error) throw error
    if (!data || !(data.table_booking_id || data.event_booking_id || data.private_booking_id)) return null
    return {
      table_booking_id: data.table_booking_id ?? null,
      event_booking_id: data.event_booking_id ?? null,
      private_booking_id: data.private_booking_id ?? null,
    }
  } catch (error) {
    console.error('[Feedback] Could not look up the booking behind a review link', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/** Embeds for a `review_feedback` select. Visit facts only: no customer columns. */
export const FEEDBACK_VISIT_SELECT =
  'booking_match, '
  + 'table_booking:table_bookings!review_feedback_table_booking_id_fkey(booking_date, booking_time, party_size, '
  + 'assignments:booking_table_assignments!booking_table_assignments_table_booking_id_fkey('
  + 'table:tables!booking_table_assignments_table_id_fkey(name, table_number))), '
  + 'event_booking:bookings!review_feedback_event_booking_id_fkey(seats, event:events(name, date, time)), '
  + 'private_booking:private_bookings!review_feedback_private_booking_id_fkey(event_date, start_time, guest_count)'

/** Who made the booking behind the feedback. For the staff inbox only, never the manager email. */
export const FEEDBACK_BOOKER_SELECT =
  'booker_table:table_bookings!review_feedback_table_booking_id_fkey('
  + 'customer:customers!table_bookings_customer_id_fkey(first_name, last_name, mobile_number, email)), '
  + 'booker_event:bookings!review_feedback_event_booking_id_fkey('
  + 'customer:customers!bookings_customer_id_fkey(first_name, last_name, mobile_number, email)), '
  + 'booker_private:private_bookings!review_feedback_private_booking_id_fkey('
  + 'customer:customers!private_bookings_customer_id_fkey(first_name, last_name, mobile_number, email))'
