import { NextRequest } from 'next/server'
import {
  createApiResponse,
  createErrorResponse,
  withApiAuth,
} from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  getBookingLoadForDate,
  getPacingSettings,
  toPublicPacingSettings,
} from '@/lib/table-bookings/load'
import {
  getKitchenPacingOverrideForDate,
  getKitchenPacingSettings,
  isSundayDate,
  resolveKitchenCeiling,
  type KitchenAvailabilitySlot,
} from '@/lib/table-bookings/kitchen-pacing'
import { PARTY_SIZE_INPUT_CEILING } from '@/lib/table-bookings/party-limit'
import { logger } from '@/lib/logger'
import { daysAhead, recordFunnelEvent, summariseAvailability } from '@/lib/booking-funnel/events'
import { parsePeriodId, quoteTableBookingDeposit, type TableBookingDepositQuote } from '@/lib/table-bookings/deposit-quote'

// The party size the legacy covers-only `slots` are worked out for when the caller gives none.
const LEGACY_SLOT_PARTY_SIZE = 2
// High chairs are a hard cap of two for everyone (the booking functions clamp to the same).
const MAX_HIGH_CHAIRS = 2

function isValidCalendarDate(value: string | null): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false
  }

  const [year, month, day] = value.split('-').map((part) => Number.parseInt(part, 10))
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  )
}

type AvailabilityAnswer = {
  calculation_state?: string
  slots?: Array<{ time?: string; state?: string; high_chairs_remaining?: number }>
}

/**
 * The legacy covers-only `slots` (time, covers, remaining, high_chairs_remaining), derived from the
 * database's own slot answer so they can never offer a time create would refuse (review of
 * 19 December 2026). They used to be rebuilt in JavaScript from three more reads with a pacing model
 * that disagreed with the SQL one. A time the database offers reads as the full ceiling remaining
 * (at least the party size asked about), a refused time as none; the chair figure is the database's.
 */
function legacySlotsFrom(
  answer: AvailabilityAnswer | null,
  ceilingCovers: number,
  partySize: number,
): KitchenAvailabilitySlot[] {
  if (!answer || answer.calculation_state !== 'complete' || !Array.isArray(answer.slots)) return []
  const open = Math.max(ceilingCovers, partySize)
  return answer.slots
    .filter((slot) => typeof slot.time === 'string')
    .map((slot) => {
      const available = slot.state === 'available'
      return {
        time: slot.time as string,
        covers: available ? 0 : open,
        remaining: available ? open : 0,
        ...(typeof slot.high_chairs_remaining === 'number' ? { high_chairs_remaining: slot.high_chairs_remaining } : {}),
      }
    })
}

export async function OPTIONS() {
  return createApiResponse({}, 200)
}

export async function GET(request: NextRequest) {
  return withApiAuth(async (req, apiKey) => {
    const url = new URL(req.url)
    const date = url.searchParams.get('date')

    // The inputs that decide which TABLES qualify, not just how many covers fit. The old
    // endpoint accepted none of these, which is why its answer was the same whether one
    // person or six were booking.
    const partySizeRaw = url.searchParams.get('party_size')
    const parsedPartySize = partySizeRaw ? Number.parseInt(partySizeRaw, 10) : Number.NaN
    // Clamped to the input ceiling, as the create route's typo guard: the database answers anything
    // above the party limit as too large.
    const partySize = Number.isFinite(parsedPartySize) && parsedPartySize > 0
      ? Math.min(parsedPartySize, PARTY_SIZE_INPUT_CEILING)
      : null
    const requestedPurpose = url.searchParams.get('purpose')
    const purpose = requestedPurpose === 'drinks' ? 'drinks' : 'food'
    const outside = url.searchParams.get('outside') === 'true'
    const requiresAccessibleTable = url.searchParams.get('requires_accessible_table') === 'true'
    const highChairCountRaw = url.searchParams.get('high_chair_count')
    // 0 to 2: a negative count used to reach the database unchecked.
    const highChairCount = Math.min(
      MAX_HIGH_CHAIRS,
      Math.max(0, highChairCountRaw ? Number.parseInt(highChairCountRaw, 10) || 0 : 0),
    )
    // The seasonal answer, so the deposit quoted matches the one the booking would charge (BK-186).
    const periodId = parsePeriodId(url.searchParams.get('period_id'))
    const periodAnswer = url.searchParams.get('period_answer') === 'true'
    // A food booking that is a Christmas dinner (the legacy purpose, or the guest accepting the
    // period) asks the slot list as 'christmas', so on a Christmas date it reads the online Christmas
    // ceiling (26, owner decision of 10 November 2026) instead of the ordinary 20. The database
    // treats it as food in every other respect, and as plain food on any other date. Counted as
    // food in the funnel, as before.
    const availabilityPurpose =
      purpose === 'food' && (requestedPurpose === 'christmas' || periodAnswer) ? 'christmas' : purpose

    if (!isValidCalendarDate(date)) {
      return createErrorResponse('Date must use YYYY-MM-DD format', 'VALIDATION_ERROR', 400)
    }

    const supabase = createAdminClient()

    async function checkAvailability(party: number, slotPurpose: string) {
      return supabase.rpc('check_table_availability_v06', {
        p_booking_date: date,
        p_party_size: party,
        p_purpose: slotPurpose,
        p_outside: outside,
        p_requires_accessible_table: requiresAccessibleTable,
        p_high_chair_count: highChairCount,
        p_channel: 'online',
      })
    }

    // The settings behind the legacy fields, and the bookings list, in parallel with the database's
    // slot answer. The legacy slots reuse the main answer when it is a food one for the party asked
    // about; otherwise one food answer for a party of two is asked for them.
    const mainAvailabilityPromise = partySize ? checkAvailability(partySize, availabilityPurpose) : null
    const legacyReusesMain = Boolean(partySize) && availabilityPurpose !== 'drinks' && !outside
    const legacyAvailabilityPromise = legacyReusesMain
      ? mainAvailabilityPromise
      : checkAvailability(LEGACY_SLOT_PARTY_SIZE, 'food')
    const [settings, bookings, kitchenSettings, kitchenOverride, depositQuote, mainAvailability, legacyAvailability] =
      await Promise.all([
        getPacingSettings(supabase),
        getBookingLoadForDate(date, supabase),
        getKitchenPacingSettings(supabase),
        getKitchenPacingOverrideForDate(date, supabase),
        partySize
          ? quoteTableBookingDeposit(supabase, {
              date,
              partySize,
              periodId,
              periodAnswer,
              legacyChristmas: requestedPurpose === 'christmas',
            })
          : Promise.resolve(null),
        mainAvailabilityPromise,
        legacyAvailabilityPromise,
      ])

    const publicSettings = toPublicPacingSettings(settings)
    const ceilingCovers = resolveKitchenCeiling(kitchenSettings, date, kitchenOverride)
    const slots = legacySlotsFrom(
      legacyAvailability && !legacyAvailability.error ? (legacyAvailability.data as AvailabilityAnswer) : null,
      ceilingCovers,
      legacyReusesMain && partySize ? partySize : LEGACY_SLOT_PARTY_SIZE,
    )

    // ---------------------------------------------------------------------
    // Real table availability, additive alongside the existing covers fields.
    //
    // The covers-only `slots` above is what made the website advertise 7pm when
    // every table was taken: it never looks at tables, joins, private bookings or
    // communal events, and it is not party-size aware. `table_availability` asks
    // the same picker the booking function asks, so if it says yes, create agrees.
    //
    // Additive on purpose. An un-deployed website keeps reading `slots` and works
    // exactly as before; a deployed one reads `table_availability` and stops lying.
    // The old shape goes only once no client is reading it.
    // ---------------------------------------------------------------------
    let tableAvailability: unknown = null
    // The deposit for this party on this date, from the function the booking charges with, so the
    // website quotes AMS's figure rather than its own copy of the rule (BK-186). Additive: null
    // when no party size is given or the figure cannot be worked out, and then nothing is quoted.
    let deposit: TableBookingDepositQuote | null = null
    if (partySize && mainAvailability) {
      deposit = depositQuote
      const { data, error } = mainAvailability

      if (error) {
        // Never fail open. A failed calculation is "unknown", so the website says
        // "we cannot check right now, please ring" rather than offering a slot it
        // cannot stand behind.
        logger.error('check_table_availability_v06 failed', {
          error: new Error(error.message),
          metadata: { date, partySize, purpose },
        })
        tableAvailability = {
          contract_version: 1,
          calculation_state: 'unknown',
          date,
          party_size: partySize,
          slots: [],
          public_reason: 'unknown',
        }
      } else {
        tableAvailability = data
      }

      // BK-101 and BK-097: every answer is counted, so "no tables" and "could not check" can be
      // told apart from fewer visitors. No personal data: the date, party size and outcome only.
      const outcome = summariseAvailability(tableAvailability)
      if (outcome.calculationState === 'unknown' && !error) {
        // The database function caught its own error and answered "unknown"; its WARNING in the
        // database log says why. Logged here as well, so it shows in the app's logs too.
        logger.error('Table availability came back unknown', {
          error: new Error('check_table_availability_v06 answered unknown'),
          metadata: { date, partySize, purpose, publicReason: outcome.publicReason },
        })
      }
      await recordFunnelEvent(supabase, {
        source: 'ams',
        stage: 'availability',
        route: 'table-bookings/load',
        booking_date: date,
        days_ahead: daysAhead(date),
        party_size: partySize <= 500 ? partySize : null,
        purpose,
        calculation_state: outcome.calculationState,
        slots_offered: outcome.slotsOffered,
        public_reason: outcome.publicReason,
        api_key_id: apiKey?.id ?? null,
      })
    }

    return createApiResponse(
      {
        date,
        table_availability: tableAvailability,
        deposit,
        window_minutes: publicSettings.window_minutes,
        busy_threshold_covers: publicSettings.busy_threshold_covers,
        filling_threshold_covers: publicSettings.filling_threshold_covers,
        bookings,
        capacity: {
          enabled: kitchenSettings.enabled,
          window_minutes: kitchenSettings.windowMinutes,
          ceiling_covers: ceilingCovers,
          walk_in_reserve: isSundayDate(date)
            ? kitchenSettings.walkInReserveSunday
            : kitchenSettings.walkInReserveRegular,
        },
        slots,
      },
      200,
      {
        // Chairs are a 2-unit physical resource — this response now carries
        // `high_chairs_remaining` per slot, so it must never be served from a
        // stale/CDN copy (spec §6). Overrides the default GET cache header.
        'Cache-Control': 'no-store',
      },
      req.method
    )
  }, ['read:table_bookings'], request)
}
