import { NextRequest } from 'next/server'
import { createApiResponse, createErrorResponse, withApiAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadDayHours } from '@/lib/business-hours/day-hours'
import { eachIsoDateInRange, getIsoWeekday, isValidIsoDate } from '@/lib/dateUtils'
import { logger } from '@/lib/logger'

// GET /api/till/trading-days?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// The till (OJ-EPOS) reads, for each date, the opening hours in force and the day's sales target.
// Called server to server with the till's own API key; the body is never cached.
//
// Hours: special hours over the weekly versioned row (loadDayHours). A date with no hours at all
// is `hours_known: false`, never "closed". A close earlier than the open runs past midnight and is
// passed through exactly as stored.
//
// Kitchen: kitchen_windows is null when hours are unknown, [] when the kitchen does not serve that
// date, else the serving windows as HH:MM pairs in time order (resolveKitchenWindows, so the till agrees with booking).
//
// Target: a date override in `cashup_target_overrides` wins; otherwise the `cashup_targets` row
// for that weekday (0 = Sunday) with the newest `effective_from` on or before the date; otherwise
// null. A target of 0 means no target. The site is the one row the cashing-up screens use. Amounts cross as integer pence.

const MAX_DAYS = 62

type Db = ReturnType<typeof createAdminClient>

type SupabaseError = { code?: string; message?: string; details?: string; hint?: string }

type TargetSource = 'date' | 'weekday'

interface TradingDay {
  date: string
  hours_known: boolean
  is_closed: boolean
  opens: string | null
  closes: string | null
  kitchen_windows: { opens: string; closes: string }[] | null
  target_pence: number | null
  target_source: TargetSource | null
}

interface WeekdayTargetRow {
  day_of_week: number
  effective_from: string
  target_amount: number | string | null
}

interface OverrideRow {
  target_date: string
  target_amount: number | string | null
}

/** Carries a Supabase error's fields to the log, which JSON.stringify of the raw error hides. */
class ReadError extends Error {
  constructor(readonly what: string, readonly cause: SupabaseError) {
    super(`Could not read ${what}: ${cause.message ?? 'unknown error'}`)
    this.name = 'ReadError'
  }
}

/**
 * The overrides table is absent in some environments. Only "relation does not exist" counts as no
 * overrides; any other error (a permission or column fault naming the table) is a real failure.
 */
function isMissingOverridesTable(error: SupabaseError): boolean {
  return error.code === '42P01' || error.code === 'PGRST205'
}

/**
 * Pounds (numeric(10,2), which PostgREST sends as a JSON number) to integer pence, from the
 * decimal text and never through a float multiply: 5.5 and "5.50" become 550, "1200" becomes
 * 120000. Null stays null. Anything that is not a plain amount of at most two places throws.
 */
function poundsToPence(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const text = typeof value === 'number' ? String(value) : value.trim()
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(text)
  if (!match) throw new Error(`Unexpected target amount: ${text}`)
  const [, sign, pounds, fraction = ''] = match
  const pence = Number(pounds) * 100 + Number(fraction.padEnd(2, '0'))
  return sign === '-' && pence !== 0 ? -pence : pence
}

/** 0 = Sunday, as `cashup_targets.day_of_week`, from the calendar date (no host time zone). */
function dayOfWeek(isoDate: string): number {
  return (getIsoWeekday(isoDate) ?? 0) % 7
}

/**
 * AMS treats a target of 0 (the column default) as unset everywhere (the daily cash-up screen and
 * the chart both test `target > 0`), so 0, a negative or a null amount is no target at all.
 * target_pence and target_source are therefore always null together.
 */
function asTarget(amount: number | string | null | undefined, source: TargetSource): { pence: number; source: TargetSource } | null {
  const pence = poundsToPence(amount)
  return pence !== null && pence > 0 ? { pence, source } : null
}

async function loadTargets(
  db: Db,
  from: string,
  to: string,
  dates: string[],
): Promise<Map<string, { pence: number; source: TargetSource } | null>> {
  const targets = new Map<string, { pence: number; source: TargetSource } | null>()

  // The same site row the cashing-up screens read.
  const siteResult = await db.from('sites').select('id').limit(1).maybeSingle()
  if (siteResult.error) throw new ReadError('sites', siteResult.error)
  const siteId = (siteResult.data as { id: string } | null)?.id
  if (!siteId) {
    for (const date of dates) targets.set(date, null)
    return targets
  }

  const weekdays = [...new Set(dates.map(dayOfWeek))]
  const [weekdayResult, overrideResult] = await Promise.all([
    db
      .from('cashup_targets')
      .select('day_of_week, effective_from, target_amount')
      .eq('site_id', siteId)
      .in('day_of_week', weekdays)
      .lte('effective_from', to)
      .order('effective_from', { ascending: false }),
    db
      .from('cashup_target_overrides')
      .select('target_date, target_amount')
      .eq('site_id', siteId)
      .gte('target_date', from)
      .lte('target_date', to),
  ])
  if (weekdayResult.error) throw new ReadError('cashup_targets', weekdayResult.error)
  if (overrideResult.error && !isMissingOverridesTable(overrideResult.error)) {
    throw new ReadError('cashup_target_overrides', overrideResult.error)
  }

  const weekdayRows = (weekdayResult.data ?? []) as WeekdayTargetRow[]
  const overrides = new Map<string, OverrideRow>()
  for (const row of (overrideResult.error ? [] : (overrideResult.data ?? [])) as OverrideRow[]) {
    overrides.set(row.target_date, row)
  }

  for (const date of dates) {
    const override = overrides.get(date)
    if (override) {
      // An override of 0 clears the date: no target, and no fall back to the weekday row.
      targets.set(date, asTarget(override.target_amount, 'date'))
      continue
    }
    // Rows are newest first, so the first match is the one in force on this date.
    const weekday = dayOfWeek(date)
    const row = weekdayRows.find((candidate) => candidate.day_of_week === weekday && candidate.effective_from <= date)
    targets.set(date, row ? asTarget(row.target_amount, 'weekday') : null)
  }
  return targets
}

function validationError(message: string): Response {
  return createErrorResponse(message, 'VALIDATION_ERROR', 400, undefined, 'private')
}

export async function GET(request: NextRequest) {
  return withApiAuth(
    async (req) => {
      const params = new URL(req.url).searchParams
      const from = params.get('from') ?? ''
      const to = params.get('to') ?? ''

      if (!isValidIsoDate(from) || !isValidIsoDate(to)) {
        return validationError('from and to must both be real dates as YYYY-MM-DD')
      }
      if (from > to) {
        return validationError('from must be on or before to')
      }
      const dates = eachIsoDateInRange(from, to)
      if (dates.length > MAX_DAYS) {
        return validationError(`The range may cover at most ${MAX_DAYS} days`)
      }

      try {
        const db = createAdminClient()
        const [hours, targets] = await Promise.all([loadDayHours(from, to, db), loadTargets(db, from, to, dates)])

        const days: TradingDay[] = dates.map((date) => {
          const day = hours.get(date)
          const known = Boolean(day?.known)
          const target = targets.get(date) ?? null
          return {
            date,
            hours_known: known,
            is_closed: known ? Boolean(day?.closed) : false,
            opens: known ? (day?.opens ?? null) : null,
            closes: known ? (day?.closes ?? null) : null,
            kitchen_windows: known ? (day?.kitchenWindows ?? []) : null,
            target_pence: target ? target.pence : null,
            target_source: target ? target.source : null,
          }
        })

        return createApiResponse(
          { generated_at: new Date().toISOString(), days },
          200,
          {},
          req.method,
          'private',
        )
      } catch (error) {
        const cause = error instanceof ReadError ? error.cause : undefined
        logger.error('Failed to load till trading days', {
          error: error instanceof Error ? error : new Error(String(error)),
          metadata: {
            from,
            to,
            code: cause?.code,
            message: cause?.message,
            details: cause?.details,
            hint: cause?.hint,
          },
        })
        return createErrorResponse('Could not load trading days', 'INTERNAL_ERROR', 500, undefined, 'private')
      }
    },
    ['read:till_trading_days'],
    request,
    { cacheMode: 'private' },
  )
}
