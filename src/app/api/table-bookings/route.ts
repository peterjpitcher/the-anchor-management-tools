import { NextRequest } from 'next/server'
import { getAppUrl } from '@/lib/env'
import { isValidIsoDate } from '@/lib/dateUtils'
import { z } from 'zod'
import {
  withApiAuth,
  createApiResponse,
  createErrorResponse,
  getApiKeyAuthState
} from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  getIdempotencyKey,
  claimIdempotencyKey,
  lookupIdempotencyKey,
  markIdempotencyClaimCommitted,
  persistIdempotencyResponse,
  releaseIdempotencyClaim
} from '@/lib/api/idempotency'
import { attributionLabel } from '@/lib/api/attribution-labels'
import { computeTableBookingRequestHash, canonicalFixtureBookingNotes } from '@/lib/table-bookings/booking-idempotency'
import { formatPhoneForStorage } from '@/lib/utils'
import { ensureCustomerForPhone } from '@/lib/sms/customers'
import { recordBookingContactEmail } from '@/lib/bookings/contact-email'
import { linkLeadToBooking } from '@/lib/table-bookings/christmas-leads'
import { EMAIL_REQUIRED_FOR_NON_MOBILE_CODE, EMAIL_REQUIRED_FOR_NON_MOBILE_MESSAGE, isUkMobile } from '@/lib/phone/uk-mobile'
import { INVALID_EMAIL_CODE, INVALID_EMAIL_MESSAGE, INVALID_PHONE_CODE, INVALID_PHONE_MESSAGE, isOnlyEmailInvalid } from '@/lib/bookings/contact-refusals'
import { recordAnalyticsEvent } from '@/lib/analytics/events'
import { recordTableBookingMarketingConversion } from '@/lib/email/marketing/table-booking-conversion'
import {
  alignTablePaymentHoldToScheduledSend,
  chargedDepositAmount,
  createTablePaymentToken,
  mapTableBookingBlockedReason,
  sendTableBookingCreatedSmsIfAllowed,
  type TableBookingNotificationChannel,
  type TableBookingRpcResult
} from '@/lib/table-bookings/bookings'
import { computeDepositAmount, LARGE_GROUP_DEPOSIT_PER_PERSON_GBP } from '@/lib/table-bookings/deposit'
import {
  CHRISTMAS_MIN_PARTY_SIZE,
  extractChristmasRuleErrorMessage,
  isChristmasBookingType,
  isChristmasPurpose,
} from '@/lib/table-bookings/christmas'
import {
  christmasRefusalMessage,
  classifyChristmasBlockedReason,
  classifyChristmasRuleError,
  noticeHoursFromRuleMessage,
  type ChristmasRefusalCode,
} from '@/lib/table-bookings/christmas-refusals'
import { loadBookingPeriodContext } from '@/lib/table-bookings/period-lookup'
import type { BookingPeriod } from '@/lib/table-bookings/periods'
import { extractServiceWindowRuleErrorMessage } from '@/lib/table-bookings/service-window-guard'
import { PARTY_SIZE_INPUT_CEILING, readChristmasOnlinePartyLimit } from '@/lib/table-bookings/party-limit'
import { isAssignmentConflictError } from '@/lib/table-bookings/move-table'
import { savePreorderCover, syncPreorderCovers } from '@/lib/table-bookings/preorder'
import { reportPreorderSaveFailure } from '@/lib/table-bookings/preorder-alerts'
import { oneCourseForEveryone, recordOneCourseInsideCutoff } from '@/lib/table-bookings/christmas-one-course'
import { logAuditEvent } from '@/app/actions/audit'
import { logger } from '@/lib/logger'
import {
  ANONYMOUS_BOOKING_MAX_PER_HOUR,
  GUEST_BOOKING_MAX_PER_HOUR,
  limitBookingAttempt
} from '@/lib/api/booking-rate-limits'
import { OptionalCommunicationConsentSchema } from '@/lib/consent/validation'
import { applyBookingContactConsentSafe } from '@/lib/consent/apply-booking-consent-safe'
import { alertMoneyNeedsAPerson } from '@/lib/money-alerts'
import { raceRequestAlert } from '@/lib/table-bookings/alert-timeout'

// Flood limits (BK-108). Both count across every server copy through Upstash, falling back to a
// per-copy count. The anonymous one is per IP and only for callers without a valid key: every
// booking the brand site proxies arrives from the website's own servers, so an IP bucket used to
// hold the WHOLE public site. The per-guest one is per phone number, for every caller, because the
// phone is the only guest identity a proxied booking carries and the thing a flood would have to
// vary to do damage.
const TABLE_BOOKING_IP_PREFIX = 'table-booking-ip'
const TABLE_BOOKING_GUEST_PREFIX = 'table-booking-guest'

type SmsSafetyMeta = Awaited<ReturnType<typeof sendTableBookingCreatedSmsIfAllowed>>['sms']
type NotificationChannelMeta = TableBookingNotificationChannel

// Page-source labels: which web page and advert a website booking came from. The website reads
// them from the page address, never from a cookie or browser storage. They are reporting hints
// only: never a permission, and never proof that someone saw an advert. Once stored they are
// personal data, because they sit against a named booking, so only these six bounded strings are
// ever kept. A click id (fbclid, gclid) or any other key is not listed here, so the schema below
// drops it and it never enters this path.
const PAGE_SOURCE_LABEL_CAPS = {
  booking_source: 80,
  utm_source: 80,
  utm_medium: 80,
  utm_campaign: 160,
  utm_content: 160,
  short_code: 32
} as const

type PageSourceLabelKey = keyof typeof PAGE_SOURCE_LABEL_CAPS
type TableBookingAttribution = Partial<Record<PageSourceLabelKey, string>>

const PAGE_SOURCE_LABEL_KEYS = Object.keys(PAGE_SOURCE_LABEL_CAPS) as PageSourceLabelKey[]

const CreateTableBookingSchema = z.object({
  fixture_id: z.string().uuid().optional(),
  phone: z.string().trim().min(7).max(32),
  first_name: z.string().trim().min(1).max(100).optional(),
  last_name: z.string().trim().max(100).optional(),
  email: z.string().trim().email().max(320).optional(),
  // A real calendar date: the shape alone let 2026-02-30 through to the booking function, which
  // threw and answered 500 (the load and periods routes already refuse it).
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, { message: 'Date must be a real calendar date' }),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/),
  // A typo guard only. The limit is the setting create_table_booking_public_v06 reads (D30, BK-146):
  // a bigger party comes back blocked as too_large_party, not a number kept here as well.
  party_size: z.preprocess(
    (value) => (typeof value === 'string' ? Number.parseInt(value, 10) : value),
    z.number().int().min(1).max(PARTY_SIZE_INPUT_CEILING)
  ),
  // `christmas` creates a `booking_type = 'christmas'` booking. The RPC maps it
  // to a food purpose internally, so kitchen hours, duration and pacing behave
  // exactly as for `food`, but a deposit is always taken and the 4-guest
  // minimum (CHRISTMAS_MIN_PARTY_SIZE) and 24-hour notice are enforced in the database. Note the service
  // window (10 Nov to 20 Dec 2026) is NOT enforced here or in the database, so
  // the calling site must restrict the dates it offers.
  purpose: z.enum(['food', 'drinks', 'christmas']),
  // The seasonal period the guest was offered, and what they answered. Both are ADVISORY: the
  // database re-reads whichever live period covers the booking date and refuses an id that names a
  // different one, so nothing here can pick a cheaper season or conjure a deposit. Only the answer
  // is taken on trust, and answering "no" is a supported answer that books the normal menu at
  // normal terms. See GET /api/table-bookings/periods for what to show the guest.
  booking_period_id: z.string().uuid().optional(),
  booking_period_answer: z.boolean().optional(),
  // Up to the typo guard: create_table_booking_christmas_v01 refuses a party above the online Christmas
  // ceiling (26), which comes back as CHRISTMAS_PARTY_TOO_LARGE with the phone number.
  christmas_course_counts: z.array(z.number().int().min(1).max(3)).min(CHRISTMAS_MIN_PARTY_SIZE).max(PARTY_SIZE_INPUT_CEILING).optional(),
  notes: z.string().trim().max(500).optional(),
  // Deprecated. Older public clients may still post this while their bundle
  // rolls forward, but Sunday bookings no longer have a pre-order flow.
  sunday_lunch: z.boolean().optional(),
  dietary_requirements: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  allergies: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  // High-chair request (hard cap of 2; the DB grants atomically and may clamp
  // below the request). `outside_seating` holds no indoor table but still paces.
  high_chair_count: z.coerce.number().int().min(0).max(2).optional(),
  outside_seating: z.boolean().optional(),
  // "I need an accessible table (step-free, with standard-height seating)". A booking-level
  // seating requirement, never a reason or a diagnosis: under UK GDPR a health reason would be
  // special-category data and a seating requirement is not, provided we never record why.
  requires_accessible_table: z.boolean().optional(),
  default_country_code: z.string().regex(/^\d{1,4}$/).optional(),
  skip_customer_sms: z.boolean().optional(),
  communication_consent: OptionalCommunicationConsentSchema,
  // What each seat is eating, for a booking on a period that requires a pre-order.
  //
  // Position is the seat: the first entry is seat 1. There is no seat number in
  // the payload on purpose, because the seats do not exist until the booking
  // does, so a client-supplied ordinal could only ever be a guess at what the
  // database is about to create.
  //
  // Every id is checked against THIS booking's own period before it is written
  // (see loadMenuItemsForSnapshot), so nothing here can attach last year's menu
  // or another season's dish to a booking. Sending more entries than the party
  // size is rejected rather than truncated: silently dropping the last guest's
  // dinner is how someone goes hungry on the night.
  preorder: z
    .array(
      z.object({
        guest_name: z.string().trim().max(100).optional(),
        // Staff and kitchen only. Never emailed, never logged, never put in a digest.
        dietary_note: z.string().trim().max(200).optional(),
        starter_menu_item_id: z.string().uuid().nullish(),
        main_menu_item_id: z.string().uuid().nullish(),
        dessert_menu_item_id: z.string().uuid().nullish(),
        // Whole set, not a patch: whatever is absent is not ordered.
        addon_menu_item_ids: z.array(z.string().uuid()).max(10).optional()
      })
    )
    .max(PARTY_SIZE_INPUT_CEILING)
    .optional(),
  // The website's unfinished-booking record for this guest (Christmas funnel, owner decision 5),
  // linked to the booking once it is made so no follow-up email goes. Like the labels below it
  // changes nothing about the booking and stays out of the idempotency hash.
  lead_ref: z.string().uuid().optional(),
  // Page-source labels (see PAGE_SOURCE_LABEL_CAPS). Optional and cleaned leniently by the shared
  // helper in src/lib/api/attribution-labels.ts, so a bad label never rejects a booking. They change
  // nothing about the booking: they stay out of the idempotency hash and out of the booking
  // RPCs, and reach only the `table_booking_created` analytics event.
  booking_source: attributionLabel(PAGE_SOURCE_LABEL_CAPS.booking_source),
  utm_source: attributionLabel(PAGE_SOURCE_LABEL_CAPS.utm_source),
  utm_medium: attributionLabel(PAGE_SOURCE_LABEL_CAPS.utm_medium),
  utm_campaign: attributionLabel(PAGE_SOURCE_LABEL_CAPS.utm_campaign),
  utm_content: attributionLabel(PAGE_SOURCE_LABEL_CAPS.utm_content),
  short_code: attributionLabel(PAGE_SOURCE_LABEL_CAPS.short_code)
})

type CreateTableBookingPayload = z.infer<typeof CreateTableBookingSchema>

/** Only the labels actually sent, or null when none was. Mirrors the event-bookings route. */
/** True only when this request made a booking: its state, never an id that came back with it. */
function tableBookingWasMade(result: TableBookingRpcResult): boolean {
  return (result.state === 'confirmed' || result.state === 'pending_payment') && Boolean(result.table_booking_id)
}

function buildTableBookingAttribution(data: CreateTableBookingPayload): TableBookingAttribution | null {
  const attribution: TableBookingAttribution = {}
  for (const key of PAGE_SOURCE_LABEL_KEYS) {
    const value = data[key]
    if (value) attribution[key] = value
  }
  return Object.keys(attribution).length > 0 ? attribution : null
}

/**
 * The labels as the `table_booking_created` event stores them: nested under `attribution` and
 * repeated as flat keys, the shape event bookings already use, so one query reads both. Empty
 * when no label was sent, which leaves the metadata exactly as it was before the labels existed.
 */
function pageSourceMetadata(attribution: TableBookingAttribution | null): Record<string, unknown> {
  if (!attribution) return {}
  const flat: Record<string, string | null> = {}
  for (const key of PAGE_SOURCE_LABEL_KEYS) {
    flat[key] = attribution[key] ?? null
  }
  return { attribution, ...flat }
}

/** The booking request with the labels taken out, for anything that creates the booking itself. */
function withoutPageSourceLabels(data: CreateTableBookingPayload): Omit<CreateTableBookingPayload, PageSourceLabelKey> {
  const rest: Partial<CreateTableBookingPayload> = { ...data }
  for (const key of PAGE_SOURCE_LABEL_KEYS) {
    delete rest[key]
  }
  return rest as Omit<CreateTableBookingPayload, PageSourceLabelKey>
}

type TableBookingResponseData = {
  state: 'confirmed' | 'pending_payment' | 'blocked'
  table_booking_id: string | null
  booking_reference: string | null
  reason: string | null
  blocked_reason:
    | 'outside_hours'
    | 'cut_off'
    | 'no_table'
    | 'private_booking_blocked'
    | 'too_large_party'
    | 'customer_conflict'
    | 'in_past'
    | 'slot_full'
    | 'drinks_full'
    | 'outside_full'
    | 'blocked'
    | null
  next_step_url: string | null
  hold_expires_at: string | null
  table_name: string | null
  booking_id: string | null
  deposit_amount: number | null
  fallback_payment_url: string | null
  notification_channel: NotificationChannelMeta
  // True only when a confirmation is known to have gone. False means the website
  // must not tell the guest a message was sent.
  notification_sent: boolean
  /**
   * True when the booking's guests choose their food afterwards, on the food page. Every Christmas
   * booking does (owner decisions D1 and D15, 6 November 2026), whatever its course counts: the
   * course snapshot trigger stores it so, and create_table_booking_christmas_v01 still answers false
   * for a party all on 1 course, so the route reports what is stored. Null on a blocked answer.
   */
  requires_preorder: boolean | null
  // Granted high-chair count (may be below the requested count when inventory
  // is short) and whether the booking holds an outside table instead of indoor.
  high_chairs_granted: number | null
  is_outside_seating: boolean | null
  /**
   * The fate of the pre-order, when one was sent. Null when none was.
   *
   * Reported rather than thrown because the booking is already committed by the
   * time the seats are written: failing the request here would tell the guest
   * their booking failed when it did not, and they would book again. The caller
   * gets the truth instead, so it can confirm the table and say plainly that the
   * meal choices did not save.
   */
  preorder: {
    requested_covers: number
    saved_covers: number
    saved: boolean
    error: string | null
    /**
     * Why, as a code the website can branch on (BK-059). Added after `saved`, so an older reader
     * still has the flag. `late_one_course` is not a failure: the booking was made after the
     * Christmas pre-order deadline, so every guest is on 1 course. Every guest still chooses their
     * dish in advance on the food page (owner decision D4, 6 November 2026); the dishes sent with this
     * request are just not saved here.
     */
    reason: 'saved' | 'late_one_course' | 'too_many_choices' | 'save_failed'
  } | null
}

/**
 * The answer a retry gets for a booking that was saved but whose full answer was never stored
 * (BK-127): the function died after saving, or the answer could not be written. It names the
 * booking and says no message is known to have gone, so the website never tells the guest a
 * confirmation is on its way that may not be. Written onto the idempotency claim the moment the
 * booking exists; replayed only once the claim is stale, so a live request is never cut short.
 */
function buildCommittedTableBookingResponse(
  bookingResult: TableBookingRpcResult,
  depositAmount: number | null
) {
  const state: TableBookingResponseData['state'] =
    bookingResult.state === 'pending_payment' ? 'pending_payment' : 'confirmed'
  return {
    success: true,
    data: {
      state,
      table_booking_id: bookingResult.table_booking_id || null,
      booking_reference: bookingResult.booking_reference || null,
      reason: null,
      blocked_reason: null,
      next_step_url: null,
      hold_expires_at: state === 'pending_payment' ? bookingResult.hold_expires_at || null : null,
      table_name: bookingResult.table_name || null,
      booking_id: state === 'pending_payment' ? bookingResult.table_booking_id || null : null,
      deposit_amount: state === 'pending_payment' ? depositAmount : null,
      fallback_payment_url: null,
      notification_channel: null,
      notification_sent: false,
      requires_preorder: isChristmasBookingType(bookingResult.booking_type)
        ? true
        : typeof bookingResult.booking_period_requires_preorder === 'boolean'
          ? bookingResult.booking_period_requires_preorder
          : null,
      high_chairs_granted:
        typeof bookingResult.high_chairs_granted === 'number' ? bookingResult.high_chairs_granted : null,
      is_outside_seating:
        typeof bookingResult.is_outside_seating === 'boolean' ? bookingResult.is_outside_seating : null,
      preorder: null,
    } satisfies TableBookingResponseData,
    meta: {
      status_code: 201,
      recovered: true,
    },
  }
}

type PreorderEntry = NonNullable<z.infer<typeof CreateTableBookingSchema>['preorder']>[number]

type PreorderPersistResult = NonNullable<TableBookingResponseData['preorder']>

/**
 * Write the guests' meal choices onto a booking that has just been created.
 *
 * The seats do not exist yet: `preorder_sync_covers` creates one per head, and
 * the submitted entries are then matched to them in order, so entry 0 is seat 1.
 *
 * Never throws. The booking is already committed by the time this runs, so the
 * only useful thing to do with a failure is report it and let the caller tell
 * the guest their table is booked but their choices are not.
 */
async function persistPreorderSafe(
  supabase: ReturnType<typeof createAdminClient>,
  tableBookingId: string,
  entries: PreorderEntry[]
): Promise<PreorderPersistResult> {
  const result: PreorderPersistResult = {
    requested_covers: entries.length,
    saved_covers: 0,
    saved: false,
    error: null,
    reason: 'save_failed'
  }

  try {
    await syncPreorderCovers(supabase, tableBookingId)

    const { data: coverRows, error: coversError } = await supabase
      .from('booking_preorder_covers')
      .select('id, ordinal')
      .eq('table_booking_id', tableBookingId)
      .order('ordinal', { ascending: true })

    if (coversError) throw coversError

    const covers = (coverRows ?? []) as Array<{ id: string; ordinal: number }>
    if (covers.length < entries.length) {
      // Refuse the whole thing rather than write the seats that do fit. A
      // partial write looks complete to the kitchen while a guest has no dinner.
      throw new Error('The booking has fewer seats than the meal choices sent.')
    }

    for (const [index, entry] of entries.entries()) {
      await savePreorderCover(supabase, {
        coverId: covers[index].id,
        // The booking-time payload is the organiser's own choices, sent with their booking.
        actor: { savedBy: 'organiser' },
        guestName: entry.guest_name ?? null,
        dietaryNote: entry.dietary_note ?? null,
        // Every course is named on every seat so that an omitted course is
        // stored as "not having one" rather than left at whatever a retry of
        // this request wrote a moment earlier.
        selections: [
          { course: 'starter', menuItemId: entry.starter_menu_item_id ?? null },
          { course: 'main', menuItemId: entry.main_menu_item_id ?? null },
          { course: 'dessert', menuItemId: entry.dessert_menu_item_id ?? null }
        ],
        addonMenuItemIds: entry.addon_menu_item_ids ?? []
      })
      result.saved_covers += 1
    }

    result.saved = true
    result.reason = 'saved'
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
    // Seat names and dietary notes are staff-and-kitchen only, so the log
    // carries counts and the message, never the entries themselves. An error,
    // not a warning: warnings are silent in production, and this is a guest
    // whose dinner choices are missing (BK-059). The caller also alerts the pub.
    logger.error('Failed to persist pre-order on public table booking', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: {
        tableBookingId,
        requestedCovers: result.requested_covers,
        savedCovers: result.saved_covers
      }
    })
  }

  return result
}

async function recordTableBookingAnalyticsSafe(
  supabase: ReturnType<typeof createAdminClient>,
  payload: Parameters<typeof recordAnalyticsEvent>[1],
  context: Record<string, unknown>
) {
  try {
    await recordAnalyticsEvent(supabase, payload)
  } catch (analyticsError) {
    logger.warn('Failed to record table booking analytics event', {
      metadata: {
        ...context,
        error: analyticsError instanceof Error ? analyticsError.message : String(analyticsError)
      }
    })
  }
}

/**
 * Cancel a pending-payment booking whose payment link could not be made (BK-127). Mirrors the FOH
 * create route. Returns 'held' when the booking could not be cancelled: it still holds a table
 * with no way to pay. Either way the manager is told. Never throws.
 */
async function cancelPendingBookingAfterPaymentLinkFailure(
  supabase: ReturnType<typeof createAdminClient>,
  input: { tableBookingId: string; bookingReference: string | null; bookingDate: string }
): Promise<'cancelled' | 'held'> {
  const failureAt = new Date().toISOString()
  let outcome: 'cancelled' | 'held' = 'held'
  let cancelErrorMessage: string | null = null

  try {
    const { data, error } = await supabase
      .from('table_bookings')
      .update({
        status: 'cancelled',
        cancelled_at: failureAt,
        cancelled_by: 'system',
        cancellation_reason: 'payment_link_generation_failed',
        hold_expires_at: null,
        paypal_deposit_order_id: null,
        updated_at: failureAt,
      })
      .eq('id', input.tableBookingId)
      .eq('status', 'pending_payment')
      .select('id')
      .maybeSingle()
    if (error) {
      cancelErrorMessage = error.message
    } else if (data) {
      outcome = 'cancelled'
    } else {
      cancelErrorMessage = 'The booking was no longer awaiting payment.'
    }
  } catch (cancelError) {
    cancelErrorMessage = cancelError instanceof Error ? cancelError.message : String(cancelError)
  }

  if (outcome === 'held') {
    logger.error('Could not cancel a pending table booking after its payment link failed', {
      error: new Error(cancelErrorMessage ?? 'unknown'),
      metadata: { tableBookingId: input.tableBookingId },
    })
  }

  await alertMoneyNeedsAPerson(supabase, {
    domain: 'table_bookings',
    bookingId: input.tableBookingId,
    kind: outcome === 'cancelled' ? 'payment_link_failed_cancelled' : 'payment_link_failed_held',
    subjectTag: 'BOOKING ACTION NEEDED',
    title: outcome === 'cancelled'
      ? 'An online table booking was cancelled because its deposit link failed'
      : 'An online table booking is holding a table with no way to pay',
    summary: outcome === 'cancelled'
      ? 'A guest booked a table that needs a deposit, but the payment link could not be made, so the booking was cancelled and the guest was asked to try again. If they do not rebook, you may want to ring them.'
      : 'A guest booked a table that needs a deposit, but the payment link could not be made and the booking could not be cancelled. It is holding a table. Open it, then either send the guest a payment link or cancel it, and ring them to explain.',
    context: {
      Reference: input.bookingReference ?? input.tableBookingId,
      Date: input.bookingDate,
      ...(cancelErrorMessage && outcome === 'held' ? { 'Cancel error': cancelErrorMessage } : {}),
    },
  })

  return outcome
}

export async function OPTIONS(_request: NextRequest) {
  return createApiResponse({}, 200)
}

export async function POST(request: NextRequest) {
  // Resolved once for the IP limiter below. It must be a real validation, not a test for the
  // presence of an x-api-key header: nobody authenticates that header, so a header test would let
  // any anonymous caller send `x-api-key: anything` and walk past the limiter. withApiAuth
  // re-validates and rejects the junk key.
  const authState = await getApiKeyAuthState(request.headers)

  // IP-based rate limiting, the first line of defence before any DB work, for anonymous callers.
  // Authenticated callers are exempt: they arrive from a proxy's egress IPs, so one bucket
  // covered every guest on the public site at once. Their budget is the per-key hourly limit
  // enforced in withApiAuth (5,000/hour for the website key) plus the per-guest limit below.
  // 'unavailable' is limited alongside anonymous: we cannot prove the caller is trusted, and
  // the limiter only delays them.
  if (authState !== 'authenticated') {
    const ipRateLimitResponse = await limitBookingAttempt(request, {
      prefix: TABLE_BOOKING_IP_PREFIX,
      max: ANONYMOUS_BOOKING_MAX_PER_HOUR,
      message: 'Too many booking requests from this address. Please try again later.'
    })
    if (ipRateLimitResponse) {
      return ipRateLimitResponse
    }
  }

  // No Turnstile check here (BK-129). The website verifies its own Turnstile token before it
  // proxies a booking, with its own widget and secret, and this route takes only API-key callers:
  // withApiAuth refuses an anonymous one, so a bot check for anonymous callers could never let one
  // through anyway. A key we could not check is our outage, and withApiAuth answers it 503.
  return withApiAuth(async (req) => {
    const idempotencyKey = getIdempotencyKey(req)
    if (!idempotencyKey) {
      return createErrorResponse('Missing Idempotency-Key header', 'IDEMPOTENCY_KEY_REQUIRED', 400)
    }

    let body: unknown
    try {
      body = await req.json()
    } catch {
      return createErrorResponse('Invalid JSON body', 'VALIDATION_ERROR', 400)
    }

    const replayOnly = req.headers.get('X-Idempotency-Replay-Only') === 'true'
    if (replayOnly && authState !== 'authenticated') {
      return createErrorResponse('API key required for booking recovery', 'UNAUTHORIZED', 401)
    }
    // The envelope makes an older server reject a recovery probe before it can create a booking.
    const candidate = replayOnly && body && typeof body === 'object' && 'replay_request' in body
      ? (body as { replay_request: unknown }).replay_request
      : replayOnly ? null : body
    const parsed = CreateTableBookingSchema.safeParse(candidate)
    if (!parsed.success) {
      if (isOnlyEmailInvalid(parsed.error.issues)) {
        return createErrorResponse(INVALID_EMAIL_MESSAGE, INVALID_EMAIL_CODE, 400, { issues: parsed.error.issues })
      }
      return createErrorResponse(
        parsed.error.issues[0]?.message || 'Invalid table booking payload',
        'VALIDATION_ERROR',
        400,
        { issues: parsed.error.issues }
      )
    }

    const payload = parsed.data
    if ((replayOnly || payload.fixture_id) && authState !== 'authenticated') {
      return createErrorResponse('API key required for fixture booking recovery', 'UNAUTHORIZED', 401)
    }
    if (payload.fixture_id) {
      try { canonicalFixtureBookingNotes(payload.fixture_id, payload.notes || '') } catch {
        return createErrorResponse('Fixture notes do not match fixture ID', 'VALIDATION_ERROR', 400)
      }
    }

    let normalizedPhone: string
    try {
      normalizedPhone = formatPhoneForStorage(payload.phone, {
        defaultCountryCode: payload.default_country_code
      })
    } catch {
      return createErrorResponse(INVALID_PHONE_MESSAGE, INVALID_PHONE_CODE, 400)
    }

    // A landline or non-UK number cannot take our texts, so without an email the guest would get
    // no confirmation, reminder or payment link (BK-162). Ask for an email instead.
    if (!payload.email && !isUkMobile(normalizedPhone)) {
      return createErrorResponse(EMAIL_REQUIRED_FOR_NON_MOBILE_MESSAGE, EMAIL_REQUIRED_FOR_NON_MOBILE_CODE, 400)
    }

    const bookingTime = payload.time.length === 5 ? `${payload.time}:00` : payload.time

    const supabase = createAdminClient()

    // Is this a Christmas booking? Either the legacy purpose, or the guest accepted the live period
    // for the date and that period is the Christmas one. Read once here: it decides whether an email
    // is needed, and it words the refusals below with the period's own notice and party minimum.
    // Advisory only, like the period answer itself: the database re-reads the period and decides
    // every rule and every penny. A failed read is logged and the booking carries on, because the
    // database still refuses whatever it must.
    let christmasPeriod: BookingPeriod | null = null
    if (payload.booking_period_answer === true || isChristmasPurpose(payload.purpose)) {
      try {
        const context = await loadBookingPeriodContext(supabase, payload.date)
        if (context.period?.periodKind === 'christmas') christmasPeriod = context.period
      } catch (periodError) {
        logger.warn('Could not read the seasonal period before a public table booking', {
          metadata: {
            bookingDate: payload.date,
            error: periodError instanceof Error ? periodError.message : String(periodError),
          },
        })
      }
    }
    const isChristmasRequest = isChristmasPurpose(payload.purpose) || christmasPeriod !== null

    // A Christmas booking needs an email address, because the food link goes by email (D3, spec
    // section 3.6). Only the new shape, with no course counts, is held to it: the website still live
    // today sends counts and treats email as optional, and it must keep taking bookings until it is
    // replaced. Asked before the idempotency claim, like every other validation answer.
    if (isChristmasRequest && !payload.christmas_course_counts && !payload.email) {
      return createErrorResponse(
        christmasRefusalMessage('CHRISTMAS_EMAIL_REQUIRED'),
        'CHRISTMAS_EMAIL_REQUIRED',
        400
      )
    }

    // A Christmas refusal as the guest reads it: always status 400 with the phone number, never a
    // success status, so the website cannot mistake it for a booking (spec section 3.6).
    const christmasRefusal = async (code: ChristmasRefusalCode, ruleMessage?: string | null) => {
      // The online Christmas ceiling (26), which the database applied to this booking.
      const onlinePartyLimit =
        code === 'CHRISTMAS_PARTY_TOO_LARGE' ? await readChristmasOnlinePartyLimit(supabase) : null
      logger.info('Public Christmas table booking refused', {
        metadata: { code, bookingDate: payload.date, partySize: payload.party_size },
      })
      return createErrorResponse(
        christmasRefusalMessage(code, {
          minNoticeHours: christmasPeriod?.minNoticeHours ?? noticeHoursFromRuleMessage(ruleMessage),
          minPartySize: christmasPeriod?.minPartySize ?? CHRISTMAS_MIN_PARTY_SIZE,
          onlinePartyLimit,
        }),
        code,
        400
      )
    }

    const requestHash = computeTableBookingRequestHash({
      phone: normalizedPhone,
      first_name: payload.first_name,
      last_name: payload.last_name,
      email: payload.email,
      date: payload.date,
      time: bookingTime,
      party_size: payload.party_size,
      purpose: payload.purpose,
      notes: payload.notes,
      fixture_id: payload.fixture_id,
      dietary_requirements: payload.dietary_requirements,
      allergies: payload.allergies,
      high_chair_count: payload.high_chair_count,
      outside_seating: payload.outside_seating,
      requires_accessible_table: payload.requires_accessible_table,
      communication_consent: payload.communication_consent,
      // Answering the seasonal question differently is a different booking: it changes the menu,
      // the deposit and the refund terms. Following the accessibility precedent above, these vary
      // the hash only when actually supplied, so a client that never sends them produces
      // byte-for-byte the hash this route produced before the fields existed.
      booking_period_id: payload.booking_period_id,
      booking_period_answer: payload.booking_period_answer,
      preorder: payload.preorder,
      christmas_course_counts: payload.christmas_course_counts
    })
    // Collected after the hash, and deliberately not part of it: a retry that carries different
    // labels is the same booking and must replay, not conflict with a 409. First success wins.
    // A replay returns the original response below, before any analytics is written, so the
    // retry's labels are ignored and the first request's labels stay on the booking's event.
    const attribution = buildTableBookingAttribution(payload)

    const idempotencyState = replayOnly
      ? await lookupIdempotencyKey(supabase, idempotencyKey, requestHash)
      : await claimIdempotencyKey(supabase, idempotencyKey, requestHash)

    if (idempotencyState.state === 'new' && replayOnly) {
      return createErrorResponse('No previous booking attempt found', 'IDEMPOTENCY_KEY_NOT_FOUND', 404)
    }
    if (idempotencyState.state === 'replay' && (idempotencyState.response as { state?: string })?.state === 'processing') {
      return createErrorResponse('This request is already being processed. Please retry shortly.', 'IDEMPOTENCY_KEY_IN_PROGRESS', 409)
    }

    if (idempotencyState.state === 'conflict') {
      return createErrorResponse(
        'Idempotency key already used with a different request payload',
        'IDEMPOTENCY_KEY_CONFLICT',
        409
      )
    }

    if (idempotencyState.state === 'replay') {
      const replayPayload = idempotencyState.response as { meta?: { status_code?: number } }
      const replayStatus =
        typeof replayPayload?.meta?.status_code === 'number'
          ? replayPayload.meta.status_code
          : 201
      return createApiResponse(replayPayload, replayStatus, {}, 'POST')
    }

    if (idempotencyState.state === 'in_progress') {
      return createErrorResponse(
        'This request is already being processed. Please retry shortly.',
        'IDEMPOTENCY_KEY_IN_PROGRESS',
        409
      )
    }

    // Per-guest cap, applied to every caller including the website proxy (see the prefixes above).
    // Asked only once this request holds a fresh claim, so a retry of a booking already made
    // replays above instead of being refused as a flood. A refused attempt gives its claim back.
    const guestLimitResponse = await limitBookingAttempt(request, {
      prefix: TABLE_BOOKING_GUEST_PREFIX,
      subject: normalizedPhone,
      max: GUEST_BOOKING_MAX_PER_HOUR
    })
    if (guestLimitResponse) {
      try {
        await releaseIdempotencyClaim(supabase, idempotencyKey, requestHash)
      } catch (releaseError) {
        logger.warn('Failed to release a rate-limited table booking idempotency claim', {
          metadata: {
            key: idempotencyKey,
            error: releaseError instanceof Error ? releaseError.message : String(releaseError)
          }
        })
      }
      return guestLimitResponse
    }

    let claimHeld = true
    let mutationCommitted = false
    try {
      const customerResolution = await ensureCustomerForPhone(supabase, normalizedPhone, {
        firstName: payload.first_name,
        lastName: payload.last_name,
        email: payload.email || null
      })
      if (!customerResolution.customerId) {
        logger.error('Table booking could not find or create the customer', {
          error: new Error('customer_resolution_failed'),
          metadata: { bookingDate: payload.date },
        })
        return createErrorResponse('Failed to resolve customer', 'CUSTOMER_RESOLUTION_FAILED', 500)
      }

      // Public path, so the PUBLIC entry point. It cannot be told who is calling: no
      // channel, no overrides, no pin, and it cannot bypass the cut-off or pacing whatever
      // is passed. Privileged behaviour lives in create_table_booking_staff_v06, which is
      // service-role only.
      //
      // v06 falls back to v05 internally while table_allocation_v06_enabled is false, so
      // this switch is inert until the flag is turned on.
      const { data: rpcResultRaw, error: rpcError } = await (payload.christmas_course_counts
        ? supabase.rpc('create_table_booking_christmas_v01', {
            // The page-source labels are taken out of the spread: the function ignores unknown
            // keys today, but the request should carry only what the function reads.
            p_request: { ...withoutPageSourceLabels(payload), customer_id: customerResolution.customerId, time: bookingTime, source: 'brand_site' },
            p_course_counts: payload.christmas_course_counts
          })
        : supabase.rpc('create_table_booking_public_v06', {
        p_customer_id: customerResolution.customerId,
        p_booking_date: payload.date,
        p_booking_time: bookingTime,
        p_party_size: payload.party_size,
        p_booking_purpose: payload.purpose,
        p_notes: payload.notes || null,
        // Sunday-lunch flag is legacy; new public bookings always use the
        // regular table-booking path.
        p_sunday_lunch: false,
        p_source: 'brand_site',
        // Drinks pacing is handled by the drinks arrivals ceiling inside v06, so the
        // caller no longer asks to bypass anything. A public caller could not bypass
        // pacing even if it did.
        p_high_chair_count: payload.high_chair_count ?? 0,
        p_outside_seating: payload.outside_seating ?? false,
        p_requires_accessible_table: payload.requires_accessible_table ?? false,
        // The seasonal answer. The deposit itself is resolved inside the RPC from the period it
        // re-reads by booking date, so nothing about the amount, the basis or the refund terms is
        // computed here or trusted from the browser. A period id that does not match the live
        // period for the date is refused rather than priced.
        p_booking_period_id: payload.booking_period_id ?? null,
        p_booking_period_answer: payload.booking_period_answer ?? null
      }))

      let bookingResult: TableBookingRpcResult
      if (rpcError) {
        if (isAssignmentConflictError(rpcError)) {
          bookingResult = {
            state: 'blocked',
            reason: rpcError.message?.includes('table_assignment_private_blocked')
              ? 'private_booking_blocked'
              : 'no_table'
          }
        } else if (extractServiceWindowRuleErrorMessage(rpcError)) {
          // The kitchen is not serving at that time. Availability applies the same rule, so the
          // website should never have offered it: reaching the guard means the two have drifted,
          // which has to be visible. The guest gets the usual "not that time" answer, worded by the
          // website, rather than a 500 or the guard's sentence written for staff.
          logger.error('Public table booking refused by the service-window guard', {
            metadata: {
              customerId: customerResolution.customerId,
              bookingDate: payload.date,
              bookingTime,
              purpose: payload.purpose
            }
          })
          bookingResult = { state: 'blocked', reason: 'outside_service_window' }
        } else {
          // Christmas rule breaches (party size below 6, under 24 hours notice)
          // are raised by the RPC with customer-appropriate wording. Surface
          // them verbatim as a 400 rather than a generic 500.
          const christmasRuleMessage = extractChristmasRuleErrorMessage(rpcError)
          if (christmasRuleMessage) {
            // The four refusals a guest can act on get a code and a sentence with the phone number.
            // Anything else (a malformed course list from an old client) keeps its own words.
            const refusalCode = classifyChristmasRuleError(christmasRuleMessage, {
              partySize: payload.party_size,
              minPartySize: christmasPeriod?.minPartySize ?? null,
            })
            if (refusalCode) return christmasRefusal(refusalCode, christmasRuleMessage)
            return createErrorResponse(christmasRuleMessage, 'VALIDATION_ERROR', 400)
          }
          // Name the function this request called: a Christmas booking with course counts goes
          // through create_table_booking_christmas_v01, not the public entry point.
          logger.error(`${payload.christmas_course_counts ? 'create_table_booking_christmas_v01' : 'create_table_booking_public_v06'} RPC failed`, {
            error: new Error(rpcError.message),
            metadata: {
              customerId: customerResolution.customerId,
              bookingDate: payload.date,
              bookingTime,
              purpose: payload.purpose
            }
          })
          return createErrorResponse('Failed to create table booking', 'DATABASE_ERROR', 500)
        }
      } else {
        bookingResult = (rpcResultRaw ?? {}) as TableBookingRpcResult
      }

      // The new website shape books Christmas as an accepted period with purpose food, which the
      // database refuses with a blocked answer rather than an exception. The ones a guest can act on
      // become the same coded 400s; a full slot or no table stays the ordinary blocked answer.
      if (isChristmasRequest && bookingResult.state === 'blocked') {
        const refusalCode = classifyChristmasBlockedReason(bookingResult.reason ?? null, {
          bookingDate: payload.date,
          bookingTime,
          minNoticeHours: christmasPeriod?.minNoticeHours ?? null,
          now: new Date(),
        })
        if (refusalCode) return christmasRefusal(refusalCode)
      }

      // Gated on the state, never on an id coming back: a refused answer can name somebody's
      // existing booking (.claude/rules/deposits-and-bookings.md).
      const bookingMade = tableBookingWasMade(bookingResult)
      mutationCommitted = bookingMade

      // The booking exists from here on. Note it on the claim, so a retry after this function
      // dies (or after the answer fails to store) replays the booking instead of making a second
      // one (BK-127). Best effort: the booking is already made, so a failure here is logged only.
      if (
        bookingResult.table_booking_id &&
        (bookingResult.state === 'confirmed' || bookingResult.state === 'pending_payment')
      ) {
        try {
          await markIdempotencyClaimCommitted(
            supabase,
            idempotencyKey,
            requestHash,
            buildCommittedTableBookingResponse(
              bookingResult,
              bookingResult.state === 'pending_payment'
                ? chargedDepositAmount(bookingResult, () =>
                    computeDepositAmount(payload.party_size, { isChristmas: isChristmasPurpose(payload.purpose) }),
                  )
                : null,
            ),
          )
        } catch (markError) {
          logger.error('Could not note a saved table booking on its idempotency claim', {
            error: markError instanceof Error ? markError : new Error(String(markError)),
            metadata: { key: idempotencyKey, tableBookingId: bookingResult.table_booking_id },
          })
        }
      }

      // The email typed for this booking when the customer record does not hold it, kept before
      // any message goes so the confirmation and payment link reach it (BK-078). Only on a booking
      // this request made, as the event path and the FOH route do: an id on a refused answer is
      // somebody's existing booking, which a typed address must never redirect.
      if (bookingResult.state === 'confirmed' || bookingResult.state === 'pending_payment') {
        await recordBookingContactEmail('table_bookings', bookingResult.table_booking_id, customerResolution.bookingContactEmail)
      }

      // The website's unfinished-booking record becomes this booking, so it is never followed up.
      // linkLeadToBooking never throws: a failed link is logged and the booking carries on.
      if (
        payload.lead_ref &&
        bookingResult.table_booking_id &&
        (bookingResult.state === 'confirmed' || bookingResult.state === 'pending_payment')
      ) {
        await linkLeadToBooking(supabase, { leadRef: payload.lead_ref, tableBookingId: bookingResult.table_booking_id })
      }

      // Only on a booking this request made: an id on a refused answer is somebody's existing
      // booking. A failure is logged and raised with the manager, and the booking carries on to
      // its confirmation (BK-039): the guest must never be told a saved booking failed.
      if (
        customerResolution.customerId &&
        bookingResult.table_booking_id &&
        (bookingResult.state === 'confirmed' || bookingResult.state === 'pending_payment')
      ) {
        await applyBookingContactConsentSafe({
          customerId: customerResolution.customerId,
          consent: payload.communication_consent,
          context: {
            source: 'public_table_booking',
            captureMethod: 'checkbox',
            sourceUrl: req.headers.get('referer'),
            userAgent: req.headers.get('user-agent'),
            relatedEntityType: 'table_booking',
            relatedEntityId: bookingResult.table_booking_id,
            metadata: { idempotency_key: idempotencyKey }
          },
          alert: { domain: 'table_bookings', bookingId: bookingResult.table_booking_id },
        })
      }

      // Persist structured dietary/allergy arrays directly on the booking row.
      // The RPC doesn't accept these so we write them post-insert. Best-effort:
      // failures are logged, not surfaced to the caller — the booking itself is
      // still valid without them.
      if (
        bookingMade &&
        bookingResult.table_booking_id &&
        ((payload.dietary_requirements?.length ?? 0) > 0 ||
          (payload.allergies?.length ?? 0) > 0)
      ) {
        const { error: arraysError } = await supabase
          .from('table_bookings')
          .update({
            dietary_requirements: payload.dietary_requirements ?? null,
            allergies: payload.allergies ?? null,
          })
          .eq('id', bookingResult.table_booking_id)
        if (arraysError) {
          // An error, not a warning: warnings are silent in production, and this is an allergy the
          // kitchen will not see (BK-052).
          logger.error('Failed to persist dietary/allergy arrays on table booking', {
            error: new Error(arraysError.message),
            metadata: {
              tableBookingId: bookingResult.table_booking_id,
            },
          })
          // Tell the manager too, by booking reference only: the kitchen will not see this guest's
          // allergy unless a person adds it. Nothing the guest typed goes in the alert, and it
          // never changes the answer the guest gets.
          const reference = bookingResult.booking_reference || bookingResult.table_booking_id
          await raceRequestAlert(
            alertMoneyNeedsAPerson(supabase, {
              domain: 'table_bookings',
              bookingId: bookingResult.table_booking_id,
              kind: 'allergies_not_saved',
              subjectTag: 'BOOKING ACTION NEEDED',
              title: 'A booking was saved but its allergy or dietary details did not',
              summary:
                'A guest booked online and told us about an allergy or dietary need, but it did not save to the booking. The booking itself went through. Ring the guest, ask again and record it on the booking before the kitchen is briefed. No message has been sent to the guest about this.',
              context: { 'Booking reference': reference },
            }),
            'table-bookings allergy save',
            { tableBookingId: bookingResult.table_booking_id },
          )
        }
      }

      // Sunday lunch pre-order persistence has been removed from the public
      // booking path. New public bookings never use the legacy `sunday_lunch`
      // booking type, so legacy pre-order line items are ignored.

      // A Christmas booking that arrived without per-guest courses (an older client: today's form
      // always sends them) is recorded as one course for every guest once the pre-order deadline
      // has passed, because inside it the 1 course tier is the only one on offer (SSOT §7, owner
      // decision 10 September 2026). Done before the dish write, so no dish is saved against a
      // guest who cannot pre-order. Before the deadline this changes nothing.
      const lateChristmasOneCourse =
        bookingResult.table_booking_id &&
        !payload.christmas_course_counts &&
        (payload.booking_period_answer === true || payload.purpose === 'christmas') &&
        (bookingResult.state === 'confirmed' || bookingResult.state === 'pending_payment')
          ? await recordOneCourseInsideCutoff(supabase, {
              id: bookingResult.table_booking_id,
              bookingDate: payload.date,
              partySize: payload.party_size,
            })
          : 'not_needed'
      if (lateChristmasOneCourse === 'recorded') {
        // Keep the in-memory booking in step: the confirmation text is built from it.
        bookingResult = {
          ...bookingResult,
          booking_period_requires_preorder: false,
          christmas_course_counts: oneCourseForEveryone(payload.party_size),
        }
      }

      // Seasonal pre-order. Only ever attempted on a booking that actually
      // exists and that the database attached to a period: without a period
      // there is no menu to choose from, and every dish id is validated against
      // that period before anything is written.
      let preorderResult: PreorderPersistResult | null = null
      if (bookingMade && bookingResult.table_booking_id && (payload.preorder?.length ?? 0) > 0 && lateChristmasOneCourse === 'recorded') {
        preorderResult = {
          requested_covers: payload.preorder?.length ?? 0,
          saved_covers: 0,
          saved: false,
          error: 'The deadline to choose food for this date has passed, so every guest is booked for 1 course. Call us on 01753 682707 and we\'ll help with everyone\'s food.',
          reason: 'late_one_course'
        }
      } else if (bookingMade && bookingResult.table_booking_id && (payload.preorder?.length ?? 0) > 0
          // A Christmas party all on 1 course has no dishes, but its guests' names and dietary notes
          // still save to their seats (BK-148). With neither, there is nothing to write.
          && !(payload.christmas_course_counts && bookingResult.booking_period_requires_preorder === false
            && !(payload.preorder ?? []).some((entry) => Boolean(entry.guest_name?.trim() || entry.dietary_note?.trim())))) {
        const entries = payload.preorder ?? []

        if (entries.length > payload.party_size) {
          // Caught before touching the database. Truncating instead would seat
          // fewer dinners than guests and look like a complete pre-order.
          preorderResult = {
            requested_covers: entries.length,
            saved_covers: 0,
            saved: false,
            error: 'More meal choices were sent than there are guests on the booking.',
            reason: 'too_many_choices'
          }
        } else {
          preorderResult = await persistPreorderSafe(
            supabase,
            bookingResult.table_booking_id,
            entries
          )
        }

        // Missing dinner choices are the pub's problem to see, not just the guest's: an audit row
        // and an email to the manager, naming the booking (BK-059). The guest is told by the
        // website from `preorder.saved`.
        if (!preorderResult.saved) {
          await reportPreorderSaveFailure({
            tableBookingId: bookingResult.table_booking_id,
            bookingReference: bookingResult.booking_reference ?? null,
            bookingDate: payload.date,
            requestedCovers: preorderResult.requested_covers,
            savedCovers: preorderResult.saved_covers,
            error: preorderResult.error ?? 'Unknown error'
          })
        }
      }

      // Every Christmas booking's guests choose their food on the food page (D1, D15), so it requires
      // a pre-order whatever its courses. The course snapshot trigger stores exactly that, but
      // create_table_booking_christmas_v01 still answers false for a party all on 1 course. Set after
      // the dish write above, which keeps its older test, and before the confirmation is built.
      if (
        (bookingResult.state === 'confirmed' || bookingResult.state === 'pending_payment') &&
        (isChristmasBookingType(bookingResult.booking_type) || isChristmasRequest)
      ) {
        bookingResult = { ...bookingResult, booking_period_requires_preorder: true }
      }

      const appBaseUrl = getAppUrl()

      let nextStepUrl: string | null = null
      let holdExpiresAt = bookingResult.hold_expires_at || null
      let smsMeta: SmsSafetyMeta = null
      let notificationChannel: NotificationChannelMeta = null
      let notificationSent = false

      if (
        bookingResult.state === 'pending_payment' &&
        bookingResult.table_booking_id &&
        bookingResult.hold_expires_at
      ) {
        try {
          const token = await createTablePaymentToken(supabase, {
            customerId: customerResolution.customerId,
            tableBookingId: bookingResult.table_booking_id,
            holdExpiresAt: bookingResult.hold_expires_at,
            appBaseUrl,
          })
          nextStepUrl = token.url
        } catch (tokenError) {
          // Without a payment link the guest cannot pay, and the unpaid booking would hold its
          // table for up to 24 hours with no link sent (BK-127). Cancel it, as the event route and
          // FOH already do, and let the guest try again with nothing left behind.
          logger.error('Failed to create table payment token; cancelling the pending booking', {
            error: tokenError instanceof Error ? tokenError : new Error(String(tokenError)),
            metadata: {
              tableBookingId: bookingResult.table_booking_id,
            },
          })
          const outcome = await cancelPendingBookingAfterPaymentLinkFailure(supabase, {
            tableBookingId: bookingResult.table_booking_id,
            bookingReference: bookingResult.booking_reference ?? null,
            bookingDate: payload.date,
          })

          if (outcome === 'cancelled') {
            // Nothing is left in the guest's name, so the claim is released (finally) and a retry
            // makes a fresh attempt.
            mutationCommitted = false
            return createErrorResponse(
              'We could not set up the deposit payment, so the booking was not made. Please try again.',
              'PAYMENT_LINK_FAILED',
              500
            )
          }

          // The booking could not be cancelled, so it still holds a table. Keep the claim and
          // store this answer, so a retry is told the same thing rather than booking twice. The
          // manager has been told and will contact the guest.
          const heldPayload = {
            success: false,
            error: {
              code: 'PAYMENT_LINK_FAILED_BOOKING_HELD',
              message: 'Your booking was received, but we could not set up the deposit payment. We will be in touch to take it.',
            },
            meta: { status_code: 500 },
          }
          try {
            await persistIdempotencyResponse(supabase, idempotencyKey, requestHash, heldPayload)
            claimHeld = false
          } catch (persistError) {
            logger.error('Failed to store the held-booking answer for a failed payment link', {
              error: persistError instanceof Error ? persistError : new Error(String(persistError)),
              metadata: { key: idempotencyKey, tableBookingId: bookingResult.table_booking_id },
            })
          }
          return createApiResponse(heldPayload, 500, {}, 'POST')
        }
      }

      if (
        bookingResult.state === 'confirmed' ||
        bookingResult.state === 'pending_payment'
      ) {
        let smsSendResult: Awaited<ReturnType<typeof sendTableBookingCreatedSmsIfAllowed>> | null = null

        const [smsOutcome] = await Promise.allSettled([
          // `skip_customer_sms` suppresses the TEXT, not the whole notice.
          //
          // The website sets it for a booking it is handing straight to PayPal, so the guest is
          // not texted a payment link while a payment screen is already open. Skipping this call
          // entirely suppressed the email as well, so every website booking of 15 or more and
          // every website Christmas booking was taken with no confirmation of any kind: no
          // deposit terms, no pay-by time, and nothing to come back to if the payment screen was
          // abandoned. The email now goes on its own.
          sendTableBookingCreatedSmsIfAllowed(supabase, {
            customerId: customerResolution.customerId,
            normalizedPhone,
            bookingResult,
            nextStepUrl,
            skipCustomerSms: payload.skip_customer_sms === true && bookingResult.state === 'pending_payment',
            // A confirmed booking whose confirmation did not go is told to the manager, who rings
            // the guest. Never retried: a second send could reach a guest twice.
            alertManagerIfNotDelivered: true,
          }),
        ])

        if (smsOutcome.status === 'fulfilled') {
          smsSendResult = smsOutcome.value
          smsMeta = smsSendResult.sms
          notificationChannel = smsSendResult.notificationChannel ?? null
          notificationSent = smsSendResult.notificationSent === true
        } else {
          logger.warn('Table booking created SMS task rejected unexpectedly', {
            metadata: {
              tableBookingId: bookingResult.table_booking_id || null,
              customerId: customerResolution.customerId,
              state: bookingResult.state,
              error: smsOutcome.reason instanceof Error ? smsOutcome.reason.message : String(smsOutcome.reason)
            }
          })
          smsMeta = { success: false, code: 'unexpected_exception', logFailure: false }
          // The send task itself blew up before it could say whether anything went. For a
          // confirmed booking the guest may have heard nothing, so the manager is told (once per
          // booking, reference only).
          if (bookingResult.state === 'confirmed' && bookingResult.table_booking_id) {
            await raceRequestAlert(
              alertMoneyNeedsAPerson(supabase, {
                domain: 'table_bookings',
                bookingId: bookingResult.table_booking_id,
                kind: 'confirmation_not_delivered',
                subjectTag: 'BOOKING ACTION NEEDED',
                title: 'A confirmed booking could not be told to the guest',
                summary:
                  'A guest booked online and the booking is confirmed, but the confirmation could not be sent to them. The system has not tried again. Open the booking and ring the guest to give them their booking details.',
                context: {
                  'Booking reference': bookingResult.booking_reference ?? 'unknown',
                  Reason: 'send_task_rejected',
                },
              }),
              'table-bookings confirmation',
              { tableBookingId: bookingResult.table_booking_id },
            )
          }
        }

        if (
          bookingResult.state === 'pending_payment' &&
          bookingResult.table_booking_id &&
          smsSendResult?.scheduledFor
        ) {
          try {
            holdExpiresAt =
              (await alignTablePaymentHoldToScheduledSend(supabase, {
                tableBookingId: bookingResult.table_booking_id,
                scheduledSendIso: smsSendResult.scheduledFor,
                bookingStartIso: bookingResult.start_datetime || null,
              })) || holdExpiresAt
          } catch (alignmentError) {
            logger.warn('Failed to align payment hold with scheduled SMS send', {
              metadata: {
                tableBookingId: bookingResult.table_booking_id,
                error: alignmentError instanceof Error ? alignmentError.message : String(alignmentError),
              },
            })
          }
        }

        const analyticsPromises: Promise<void>[] = [
          recordTableBookingAnalyticsSafe(supabase, {
            customerId: customerResolution.customerId,
            tableBookingId: bookingResult.table_booking_id,
            eventType: 'table_booking_created',
            metadata: {
              party_size: payload.party_size,
              booking_purpose: payload.purpose,
              sunday_lunch: false,
              status: bookingResult.status || bookingResult.state,
              table_name: bookingResult.table_name || null,
              ...pageSourceMetadata(attribution)
            }
          }, {
            tableBookingId: bookingResult.table_booking_id,
            customerId: customerResolution.customerId,
            eventType: 'table_booking_created'
          })
        ]

        // A booking made from a marketing email's link names that email in utm_content. Recorded
        // as a conversion so the campaign's results count it; it never holds up the booking.
        if (bookingResult.table_booking_id) {
          analyticsPromises.push(
            recordTableBookingMarketingConversion(supabase, {
              tableBookingId: bookingResult.table_booking_id,
              customerId: customerResolution.customerId,
              partySize: payload.party_size,
              attribution,
            }).then(() => undefined),
          )
        }

        if (bookingResult.state === 'pending_payment') {
          // Analytics records what was CHARGED, from the RPC, for the same reason the response
          // does: a recomputed figure and a hardcoded "GBP 10 a head" made every seasonal deposit
          // land in the numbers as the wrong amount at the wrong rate. Spec §3 step 9, §8.3.
          const analyticsDeposit = chargedDepositAmount(bookingResult, () =>
            computeDepositAmount(payload.party_size, {
              isChristmas: isChristmasPurpose(payload.purpose),
            }),
          )
          analyticsPromises.push(recordTableBookingAnalyticsSafe(supabase, {
            customerId: customerResolution.customerId,
            tableBookingId: bookingResult.table_booking_id,
            eventType: 'table_deposit_started',
            metadata: {
              hold_expires_at: holdExpiresAt,
              next_step_url_provided: Boolean(nextStepUrl),
              deposit_amount: analyticsDeposit,
              // The rule that actually produced the charge and its real rate, rather than an
              // assumption that every deposit is the large-group one at GBP 10 a head.
              deposit_rule: bookingResult.deposit_rule ?? null,
              deposit_basis: bookingResult.deposit_basis ?? null,
              deposit_per_person:
                bookingResult.deposit_basis === 'per_head' && typeof bookingResult.deposit_rate === 'number'
                  ? bookingResult.deposit_rate
                  : bookingResult.deposit_basis === 'per_booking'
                    ? null
                    : LARGE_GROUP_DEPOSIT_PER_PERSON_GBP,
              booking_period_code: bookingResult.booking_period_code ?? null,
            },
          }, {
            tableBookingId: bookingResult.table_booking_id,
            customerId: customerResolution.customerId,
            eventType: 'table_deposit_started',
          }))
        }

        await Promise.all(analyticsPromises)
      }

      // Audit log for successful booking creation
      if (bookingMade && bookingResult.table_booking_id) {
        try {
          await logAuditEvent({
            operation_type: 'create',
            resource_type: 'table_booking',
            resource_id: bookingResult.table_booking_id,
            operation_status: 'success',
            additional_info: {
              booking_state: bookingResult.state,
              party_size: payload.party_size,
              booking_date: payload.date,
              source: 'api',
            },
          })
        } catch (auditError) {
          logger.warn('Failed to log audit event for table booking creation', {
            metadata: {
              tableBookingId: bookingResult.table_booking_id,
              error: auditError instanceof Error ? auditError.message : String(auditError),
            },
          })
        }
      }

      const responseState: TableBookingResponseData['state'] =
        bookingResult.state === 'confirmed' || bookingResult.state === 'pending_payment'
          ? bookingResult.state
          : 'blocked'

      const responseStatus = responseState === 'blocked' ? 200 : 201

      // The figure quoted to the guest must BE the figure charged, so it comes from the RPC, which
      // resolved it inside the transaction that took the booking.
      //
      // Recomputing it here ran the old party-size rule and had never heard of seasonal periods: a
      // per-head GBP 15 Mother's Day booking for two was charged GBP 30, put into pending_payment,
      // and told the guest the deposit was GBP 0. The party-size helper survives only as a fallback
      // for a result predating the field. Spec §3 step 9, §8.3.
      const canonicalDeposit =
        responseState === 'pending_payment'
          ? chargedDepositAmount(bookingResult, () =>
              computeDepositAmount(payload.party_size, {
                isChristmas: isChristmasPurpose(payload.purpose),
              }),
            )
          : null

      // Failed-PayPal recovery surface (Spec §6): always expose the token-based
      // payment URL on `pending_payment` responses as `fallback_payment_url` so
      // the website can fall back to the management's hosted payment page when
      // its inline PayPal button fails to render. The field is intentionally
      // not overloaded onto `next_step_url` — `next_step_url` retains its
      // happy-path semantics; `fallback_payment_url` is the explicit recovery
      // surface. Both currently resolve to the same `/g/{token}/table-payment`
      // URL but the contract is independent.
      const fallbackPaymentUrl =
        responseState === 'pending_payment' ? nextStepUrl : null

      const responsePayload = {
        success: true,
        data: {
          state: responseState,
          table_booking_id: bookingResult.table_booking_id || null,
          booking_reference: bookingResult.booking_reference || null,
          reason: bookingResult.reason || null,
          blocked_reason:
            responseState === 'blocked' ? mapTableBookingBlockedReason(bookingResult.reason) : null,
          next_step_url: responseState === 'pending_payment' ? nextStepUrl : null,
          hold_expires_at: responseState === 'pending_payment' ? holdExpiresAt : null,
          table_name: bookingResult.table_name || null,
          booking_id: responseState === 'pending_payment' ? (bookingResult.table_booking_id || null) : null,
          deposit_amount: canonicalDeposit,
          fallback_payment_url: fallbackPaymentUrl,
          // Named only when a message went, so a channel is never reported for a
          // confirmation that failed. `notification_sent` is the explicit answer.
          notification_channel: notificationSent ? notificationChannel : null,
          notification_sent: notificationSent,
          requires_preorder:
            responseState === 'blocked'
              ? null
              : typeof bookingResult.booking_period_requires_preorder === 'boolean'
                ? bookingResult.booking_period_requires_preorder
                : false,
          // Granted count comes straight from the RPC jsonb (the atomic grant),
          // not the requested figure. Null when the RPC did not return one
          // (e.g. blocked results) so the website can fall back gracefully.
          high_chairs_granted:
            typeof bookingResult.high_chairs_granted === 'number'
              ? bookingResult.high_chairs_granted
              : null,
          is_outside_seating:
            typeof bookingResult.is_outside_seating === 'boolean'
              ? bookingResult.is_outside_seating
              : null,
          preorder: preorderResult,
        } satisfies TableBookingResponseData,
        meta: {
          status_code: responseStatus,
          sms: smsMeta,
        }
      }

      try {
        await persistIdempotencyResponse(supabase, idempotencyKey, requestHash, responsePayload)
        claimHeld = false
      } catch (persistError) {
        // Fail closed: a booking may already exist, and releasing the claim would allow retries
        // to create duplicates / resend confirmations under degraded idempotency persistence.
        logger.error('Failed to persist table booking idempotency response', {
          error: persistError instanceof Error ? persistError : new Error(String(persistError)),
          metadata: {
            key: idempotencyKey,
            requestHash,
            tableBookingId: bookingResult.table_booking_id || null,
            state: responseState,
          },
        })
        // Second try, on the claim itself: once the claim is stale a retry replays this answer
        // instead of booking again (BK-127).
        if (mutationCommitted) {
          try {
            await markIdempotencyClaimCommitted(supabase, idempotencyKey, requestHash, responsePayload)
          } catch (markError) {
            logger.error('Could not note the table booking answer on its idempotency claim either', {
              error: markError instanceof Error ? markError : new Error(String(markError)),
              metadata: { key: idempotencyKey, tableBookingId: bookingResult.table_booking_id || null },
            })
          }
        }
      }

      return createApiResponse(responsePayload, responseStatus, {}, 'POST')
    } finally {
      if (claimHeld && !mutationCommitted) {
        try {
          await releaseIdempotencyClaim(supabase, idempotencyKey, requestHash)
        } catch (releaseError) {
          logger.warn('Failed to release table booking idempotency claim', {
            metadata: {
              key: idempotencyKey,
              error: releaseError instanceof Error ? releaseError.message : String(releaseError)
            }
          })
        }
      }
    }
  }, ['create:bookings'], request)
}
