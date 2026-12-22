import type { SupabaseClient } from '@supabase/supabase-js'
import { logger } from '@/lib/logger'

/**
 * The deposit a table booking would owe, for the website to quote before the guest books (BK-186).
 *
 * Asked of resolve_table_booking_deposit, the same database function the booking function calls to
 * charge, so the figure quoted is the figure charged. The website used to work it out from its own
 * copy of the group rule (7 or more, GBP 10 a head) and must not do so any more.
 */
export type TableBookingDepositQuote = {
  party_size: number
  required: boolean
  amount: number
  rule: string | null
  reason: string | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parsePeriodId(value: string | null): string | null {
  return value && UUID.test(value) ? value : null
}

/**
 * The period the booking function would price with when the caller named none: create_table_booking_core_v06
 * treats the legacy 'christmas' purpose as accepting a Christmas-kind period, and a yes with no id as
 * accepting whichever live period covers the date. Without this, /load with purpose=christmas and no
 * period_id quoted GBP 0 to a party of 4 to 6 that create then charged. Null when no period applies.
 */
async function impliedPeriodId(
  supabase: SupabaseClient<any, 'public', any>,
  input: { date: string; periodAnswer?: boolean | null; legacyChristmas?: boolean }
): Promise<string | null | 'error'> {
  if (!input.periodAnswer && !input.legacyChristmas) return null
  const { data, error } = await supabase.rpc('get_booking_period_for_date', { p_date: input.date })
  if (error) {
    logger.error('get_booking_period_for_date failed for a deposit quote', {
      error: new Error(error.message),
      metadata: { date: input.date },
    })
    return 'error'
  }
  const row = (Array.isArray(data) ? data[0] : data) as { id?: string | null; period_kind?: string | null } | null
  if (!row?.id) return null
  if (input.periodAnswer === true || (input.legacyChristmas && row.period_kind === 'christmas')) return row.id
  return null
}

/** null when the figure cannot be worked out: the caller must not quote one then. */
export async function quoteTableBookingDeposit(
  supabase: SupabaseClient<any, 'public', any>,
  input: {
    date: string
    partySize: number
    periodId?: string | null
    periodAnswer?: boolean | null
    /** The legacy purpose=christmas, which create reads as accepting the Christmas period. */
    legacyChristmas?: boolean
  }
): Promise<TableBookingDepositQuote | null> {
  let periodId = input.periodId ?? null
  let periodAnswer = input.periodAnswer ?? false
  if (!periodId) {
    const implied = await impliedPeriodId(supabase, input)
    if (implied === 'error') return null
    if (implied) {
      periodId = implied
      periodAnswer = true
    }
  }
  const { data, error } = await supabase.rpc('resolve_table_booking_deposit', {
    p_party_size: input.partySize,
    p_booking_date: input.date,
    p_period_id: periodId ?? undefined,
    p_period_answer: periodId ? periodAnswer : undefined,
  })
  if (error) {
    logger.error('resolve_table_booking_deposit failed for a deposit quote', {
      error: new Error(error.message),
      metadata: { date: input.date, partySize: input.partySize },
    })
    return null
  }
  const result = (data ?? {}) as Record<string, unknown>
  const amount = Number(result.amount)
  if (result.ok !== true || !Number.isFinite(amount) || amount < 0) {
    return null
  }
  return {
    party_size: input.partySize,
    required: result.required === true,
    amount: Math.round(amount * 100) / 100,
    rule: typeof result.rule === 'string' ? result.rule : null,
    reason: typeof result.reason === 'string' ? result.reason : null,
  }
}
