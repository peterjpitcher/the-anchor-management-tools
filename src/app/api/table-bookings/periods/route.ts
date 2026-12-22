import { NextRequest } from 'next/server'
import {
  createApiResponse,
  createCorsPreflightResponse,
  createErrorResponse,
  withApiAuth,
} from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { errorLogFields } from '@/lib/errors'
import {
  getPeriodOfferability,
  mapBookingPeriodRow,
  type BookingPeriod,
  type BookingPeriodRow,
} from '@/lib/table-bookings/periods'
import { depositRejectionMessage } from '@/lib/table-bookings/period-deposit'
import { readChristmasOnlinePartyLimit, readTableBookingPartyLimit } from '@/lib/table-bookings/party-limit'

/**
 * The seasonal period that applies to a date, for the website.
 *
 * GET /api/table-bookings/periods?date=YYYY-MM-DD[&party_size=N]
 * Auth: the same API key as the other website-facing routes, permission `read:table_bookings`.
 *
 * Contract notes for the caller:
 *
 *   * `period` is null when no period is live for that date. That is the normal case for most of
 *     the year, and it is also what an INACTIVE period looks like: an inactive period is completely
 *     inert and this endpoint never mentions it.
 *   * `period.bookable` may be false on a live period, with `not_bookable_message` explaining why in
 *     plain words. The only current cause is a period that needs a pre-order whose menu has not been
 *     published. Show the message; do NOT show an empty menu.
 *   * `deposit` is present only when `party_size` is supplied. Every figure in it comes from the
 *     database's resolve_table_booking_deposit, the function the booking charges with. The website
 *     must never compute a deposit itself.
 *   * `deposit.collect` is the kill switch. When it is false a deposit is still owed under the
 *     rules but AMS is not taking money right now, so do not present a payment step.
 *   * `period.max_party_size` is the period's own limit, which for Christmas is the STAFF limit (60,
 *     A3). The website caps online booking at `period.max_party_size_online`, the ceiling
 *     create_table_booking_public_v06 enforces for a guest who accepts this period: for a Christmas
 *     period the setting `table_booking_max_party_christmas_online` (26, owner decision of
 *     10 November 2026), otherwise `table_booking_max_party_online` (20). A bigger group is asked to
 *     phone.
 *   * Answering "no" to `guest_question` is a supported answer. That guest gets the normal menu at
 *     normal terms, which is what `deposit.if_declined` prices.
 */

const PERIOD_COLUMNS =
  'id, code, period_kind, name, starts_on, ends_on, guest_question, guest_blurb, ' +
  'requires_preorder, preorder_cutoff_days, deposit_basis, deposit_amount, refund_cutoff_days, ' +
  'min_party_size, max_party_size, min_notice_hours, legacy_booking_type, is_active, archived_at'

function isValidCalendarDate(value: string | null): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false

  const [year, month, day] = value.split('-').map((part) => Number.parseInt(part, 10))
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return (
    parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
  )
}

function serialiseMenuItem(item: BookingPeriod['menuItems'][number]) {
  return {
    id: item.id,
    course: item.course,
    name: item.name,
    description: item.description,
    price_gbp: item.priceGbp,
    allergens: item.allergens,
  }
}

type SqlDepositAnswer = {
  ok?: boolean
  error_code?: string
  required?: boolean
  amount?: number | string
  rule?: string
  basis?: string | null
  rate?: number | string | null
  reason?: string
  refund_cutoff_days?: number | null
  refund_policy?: string | null
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function serialiseSqlDeposit(answer: SqlDepositAnswer) {
  return {
    required: answer.required === true,
    amount: toNumberOrNull(answer.amount) ?? 0,
    rule: answer.rule ?? null,
    basis: answer.basis ?? null,
    rate: toNumberOrNull(answer.rate),
    reason: answer.reason ?? null,
    refund_cutoff_days: answer.refund_cutoff_days ?? null,
    refund_policy: answer.refund_policy ?? null,
  }
}

/**
 * The two deposit answers, asked of resolve_table_booking_deposit, the function the booking charges
 * with (review of 19 December 2026). This used to price them with the TypeScript twin of that
 * function, which agreed only as long as nobody changed one without the other; the twin now serves
 * the settings preview alone. The kill switch is read inside the SQL resolver, so the quote and the
 * charge cannot disagree about it.
 *
 * Two answers, because the guest has not chosen yet. `if_accepted` is null when the period cannot be
 * accepted at all for this party or date, and the reason is carried alongside it. Throws when either
 * answer cannot be worked out: quoting a figure the booking might not charge is worse than none.
 */
async function quoteDeposits(
  supabase: ReturnType<typeof createAdminClient>,
  periodId: string,
  date: string,
  partySize: number,
) {
  const ask = (accepted: boolean) =>
    supabase.rpc('resolve_table_booking_deposit', {
      p_party_size: partySize,
      p_booking_date: date,
      p_period_id: periodId,
      p_period_answer: accepted,
      p_deposit_waived: false,
    })
  const [accepted, declined] = await Promise.all([ask(true), ask(false)])
  if (accepted.error) throw accepted.error
  if (declined.error) throw declined.error
  const acceptedAnswer = (accepted.data ?? {}) as SqlDepositAnswer
  const declinedAnswer = (declined.data ?? {}) as SqlDepositAnswer
  return { acceptedAnswer, declinedAnswer }
}

function serialiseDeposit(
  answers: { acceptedAnswer: SqlDepositAnswer; declinedAnswer: SqlDepositAnswer },
  partySize: number,
  bookable: boolean,
  collect: boolean,
) {
  const { acceptedAnswer, declinedAnswer } = answers
  const accepted = bookable ? acceptedAnswer : null
  return {
    party_size: partySize,
    collect,
    if_accepted: accepted && accepted.ok === true ? serialiseSqlDeposit(accepted) : null,
    if_accepted_rejection:
      accepted && accepted.ok !== true
        ? {
            code: accepted.error_code ?? 'unknown',
            message: depositRejectionMessage(accepted.error_code ?? 'unknown'),
          }
        : null,
    if_declined: declinedAnswer.ok === true ? serialiseSqlDeposit(declinedAnswer) : null,
  }
}

/**
 * The deposit kill switch. Defaults to ON: the owner asked for collection to be live. It exists so
 * a manager can stop taking money from the settings screen without a deploy.
 *
 * An unreadable setting also reads as ON, matching `get_setting_bool(..., true)` in the SQL
 * resolver that actually charges. Reporting "not collecting" here while the create path charges
 * would have the website hide the payment step from a guest who is about to be put into
 * pending_payment, so their hold expires and the table goes back with nobody having been asked for
 * anything.
 */
async function isDepositCollectionEnabled(
  supabase: ReturnType<typeof createAdminClient>
): Promise<boolean> {
  const { data, error } = await supabase
    .from('system_settings')
    .select('value')
    .eq('key', 'booking_period_deposits_enabled')
    .maybeSingle()

  if (error) {
    console.warn(
      '[periods] Could not read booking_period_deposits_enabled; reporting collection ON, which is what the database assumes',
    )
    return true
  }

  // Settings are stored wrapped, as {"value": true}. A bare boolean is read too, because a
  // switch that has been turned OFF must never come back as ON just because the row was written
  // in an older shape. Anything else means "never configured", which the owner wants to mean ON.
  const stored = data?.value ?? null
  if (typeof stored === 'boolean') return stored
  if (stored && typeof stored === 'object' && typeof (stored as { value?: unknown }).value === 'boolean') {
    return (stored as { value: boolean }).value
  }
  return true
}

export async function OPTIONS(request: NextRequest) {
  return createCorsPreflightResponse({ request, methods: 'GET, OPTIONS' })
}

export async function GET(request: NextRequest) {
  return withApiAuth(
    async (req) => {
      const url = new URL(req.url)
      const date = url.searchParams.get('date')
      const partySizeRaw = url.searchParams.get('party_size')

      if (!isValidCalendarDate(date)) {
        return createErrorResponse('Date must use YYYY-MM-DD format', 'VALIDATION_ERROR', 400)
      }

      let partySize: number | null = null
      if (partySizeRaw !== null) {
        const parsedSize = Number.parseInt(partySizeRaw, 10)
        if (!Number.isFinite(parsedSize) || parsedSize < 1 || parsedSize > 200) {
          return createErrorResponse('party_size must be between 1 and 200', 'VALIDATION_ERROR', 400)
        }
        partySize = parsedSize
      }

      const supabase = createAdminClient()

      try {
        // Only live periods are ever visible. The database exclusion constraint guarantees at most
        // one covers any date, so this is a single row by construction, not by optimism.
        const readPeriod = () =>
          supabase
            .from('booking_periods')
            .select(PERIOD_COLUMNS)
            .eq('is_active', true)
            .is('archived_at', null)
            .lte('starts_on', date)
            .gte('ends_on', date)
            .maybeSingle()

        // BK-152: one retry before giving up. A failed read here makes the website treat the date
        // as having no seasonal period, so a guest could be offered the ordinary menu at Christmas.
        const readPeriodWithRetry = async () => {
          let result = await readPeriod()
          if (result.error) {
            logger.warn('Seasonal booking period read failed; retrying once', {
              metadata: { date, ...errorLogFields(result.error) },
            })
            result = await readPeriod()
          }
          return result
        }

        // The kill switch does not depend on the period, so it is read alongside it rather than after.
        const [{ data: periodRow, error: periodError }, collect] = await Promise.all([
          readPeriodWithRetry(),
          isDepositCollectionEnabled(supabase),
        ])

        if (periodError) throw periodError

        if (!periodRow) {
          return createApiResponse({ date, period: null, deposit: null }, 200, {}, req.method)
        }

        const rawPeriod = periodRow as unknown as BookingPeriodRow
        const isChristmas = rawPeriod.period_kind === 'christmas'

        // Everything else hangs off the period row and not off each other, so it is read in one go
        // (review of 19 December 2026: these were five round trips one after another).
        const [menuResult, onlinePartyLimit, coursePolicyResult, depositAnswers] = await Promise.all([
          supabase
            .from('booking_period_menu_items')
            .select('id, course, name, description, price_gbp, allergens, sort_order, is_active')
            .eq('period_id', rawPeriod.id)
            .eq('is_active', true)
            .order('sort_order', { ascending: true })
            .order('name', { ascending: true }),
          // Never throws: an unreadable setting answers the default the booking functions use.
          isChristmas ? readChristmasOnlinePartyLimit(supabase) : readTableBookingPartyLimit(supabase),
          // Optional capability: an older database keeps the existing seasonal journey.
          // A missing RPC never advertises unsupported one-course booking.
          isChristmas
            ? supabase.rpc('christmas_course_policy_v01', { p_booking_date: date })
            : Promise.resolve({ data: null, error: null }),
          partySize === null
            ? Promise.resolve(null)
            : quoteDeposits(supabase, rawPeriod.id, date, partySize),
        ])

        if (menuResult.error) throw menuResult.error
        const coursePolicy: unknown = coursePolicyResult.error ? null : coursePolicyResult.data

        const period: BookingPeriod = mapBookingPeriodRow({
          ...rawPeriod,
          menu_items: menuResult.data ?? [],
        })

        const offerability = getPeriodOfferability(period, date)
        const bookable = offerability.offerable

        return createApiResponse(
          {
            date,
            period: {
              id: period.id,
              code: period.code,
              period_kind: period.periodKind,
              name: period.name,
              guest_question: period.guestQuestion,
              guest_blurb: period.guestBlurb,
              starts_on: period.startsOn,
              ends_on: period.endsOn,
              requires_preorder: period.requiresPreorder,
              course_policy: coursePolicy,
              preorder_cutoff_days: period.preorderCutoffDays,
              deposit_basis: period.depositBasis,
              deposit_amount: period.depositAmount,
              refund_cutoff_days: period.refundCutoffDays,
              min_party_size: period.minPartySize,
              max_party_size: period.maxPartySize,
              max_party_size_online: onlinePartyLimit,
              min_notice_hours: period.minNoticeHours,
              bookable,
              not_bookable_reason: bookable ? null : offerability.reason,
              not_bookable_message: bookable ? null : offerability.message,
              // Never send a half-menu. If it is not bookable there is nothing to choose from.
              menu: bookable && period.requiresPreorder ? period.menuItems.map(serialiseMenuItem) : [],
            },
            deposit:
              partySize === null || depositAnswers === null
                ? null
                : serialiseDeposit(depositAnswers, partySize, bookable, collect),
          },
          200,
          {},
          req.method,
        )
      } catch (error) {
        // Field by field: supabase-js errors are plain objects and used to log '[object Object]'.
        const fields = errorLogFields(error)
        logger.error('Failed to load the seasonal booking period', {
          error: error instanceof Error ? error : new Error(fields.message),
          metadata: { date, ...fields },
        })
        return createErrorResponse('Failed to load the booking period', 'INTERNAL_ERROR', 500)
      }
    },
    ['read:table_bookings'],
    request,
  )
}
