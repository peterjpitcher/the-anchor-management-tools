import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'

/**
 * What a table booking's deposit holds right now, in pounds: the captured deposit less refunds that
 * have actually gone back (cross-app review, 19 December 2026).
 *
 * `deposit_amount_locked` always stays at what was captured, and a party that gets smaller in time
 * has part of its deposit refunded and moves to `partial_refund`. The till takes "the deposit" off
 * the bill, so it needs the figure still held, not the figure captured.
 *
 * - `completed` or `partial_refund`: the locked amount (or the quoted amount for an older row) less
 *   completed refunds, never below 0.
 * - `refunded`: 0.
 * - anything else (unpaid, pending, waived and never paid): null, no deposit is held.
 * - null too when the refunds could not be read (`completedRefundsGbp` null): the caller must treat
 *   that as unknown and not take a deposit off on the strength of it.
 */
export function depositHeldGbp(
  booking: {
    payment_status?: string | null
    deposit_amount_locked?: number | string | null
    deposit_amount?: number | string | null
  },
  completedRefundsGbp: number | null,
): number | null {
  const status = booking.payment_status ?? null
  if (status === 'refunded') return 0
  if (status !== 'completed' && status !== 'partial_refund') return null
  const raw = booking.deposit_amount_locked ?? booking.deposit_amount
  const base = raw === null || raw === undefined ? NaN : Number(raw)
  if (!Number.isFinite(base)) return null
  if (completedRefundsGbp === null) return null
  const held = Math.round((base - completedRefundsGbp) * 100) / 100
  return held > 0 ? held : 0
}

/**
 * Completed refunds per table booking, in pounds, from the refund ledger (`payment_refunds`, which
 * is service-role only). Null when the ledger cannot be read, so every booking's held figure reads
 * as unknown rather than as the whole deposit. Never throws.
 */
export async function loadCompletedDepositRefundsGbp(bookingIds: string[]): Promise<Map<string, number> | null> {
  const totals = new Map<string, number>()
  if (bookingIds.length === 0) return totals
  try {
    const { data, error } = await createAdminClient()
      .from('payment_refunds')
      .select('source_id, amount')
      .eq('source_type', 'table_booking')
      .eq('status', 'completed')
      .in('source_id', bookingIds)
    if (error) throw new Error(error.message)
    for (const row of (data ?? []) as Array<{ source_id: string; amount: number | string | null }>) {
      const amount = Number(row.amount) || 0
      totals.set(row.source_id, Math.round(((totals.get(row.source_id) ?? 0) + amount) * 100) / 100)
    }
    return totals
  } catch (error) {
    logger.error('Could not read deposit refunds for the FOH schedule; deposits held are sent as unknown', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookings: bookingIds.length },
    })
    return null
  }
}

/** The held figure for one booking, given the loaded refunds map (null map = unknown). */
export function depositHeldFromRefunds(
  booking: { id: string; payment_status?: string | null; deposit_amount_locked?: number | string | null; deposit_amount?: number | string | null },
  refunds: Map<string, number> | null,
): number | null {
  return depositHeldGbp(booking, refunds === null ? null : refunds.get(booking.id) ?? 0)
}
