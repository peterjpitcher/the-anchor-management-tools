import { createAdminClient } from '@/lib/supabase/admin'

import {
  EMPTY_CONVERSION_REPORT,
  RECOGNISED_ANALYTICS_EVENT_TYPES,
  bookingIdsByObject,
  bookingKey,
  buildConversionReport,
  classifyConversions,
  type AnalyticsConversionRow,
  type BookingState,
  type ClassifiedConversions,
  type ConversionBookingObject,
  type ConversionReport,
  type MarketingConversionRow,
} from './conversion-ledger'

/**
 * First-party engagement and conversion reads for marketing email.
 *
 * Nothing in here asks the email provider anything, and that is the point rather than a
 * limitation. Resend reports THAT a recipient opened or clicked; these two signals report
 * WHICH call to action they clicked and whether it turned into a booking:
 *
 *   1. Clicks, from `short_link_clicks` on links we minted for the campaign. The renderer
 *      appends `utm_content=<marketing_campaign_recipients.id>` to each short URL, so a click
 *      row names one individual recipient and one specific destination.
 *   2. Conversions, from `analytics_events` (booking and enquiry events carrying the UTM
 *      parameters that were still on the URL) and `marketing_conversions` (enquiry forms and
 *      table bookings from an email), typed and deduplicated by `conversion-ledger.ts`. The
 *      same `utm_content` value survives the redirect, so a booking traces back to one person.
 *
 * The two sources will not agree exactly and should not be reconciled. The provider counts a
 * click on any link including the unsubscribe footer; we count clicks that reached a shortened
 * destination. Presented side by side and labelled, that difference is informative.
 *
 * These helpers take the admin client as an argument rather than creating their own, so the
 * services stay the only place a client is minted and this module stays easy to reason about.
 */

export type MarketingAdminClient = ReturnType<typeof createAdminClient>

/** Supabase caps a single response, so anything unbounded is read in pages. */
const FETCH_PAGE_SIZE = 1000

/** A runaway query is a bug, not a big list. Stop rather than exhaust memory. */
const FETCH_ROW_CAP = 100_000

/** PostgREST `in` filters go into the URL, so long lists are chunked. */
const IN_CHUNK_SIZE = 200

interface PagedResult<T> {
  data: T[] | null
  error: { message: string; code?: string } | null
}

async function fetchAllPages<T>(
  run: (from: number, to: number) => PromiseLike<PagedResult<T>>,
): Promise<T[]> {
  const out: T[] = []

  for (let from = 0; from < FETCH_ROW_CAP; from += FETCH_PAGE_SIZE) {
    const { data, error } = await run(from, from + FETCH_PAGE_SIZE - 1)
    // The Postgres error code is carried through rather than dropped, because one caller
    // needs to tell a missing table apart from a genuine query failure.
    if (error) throw Object.assign(new Error(error.message), { code: error.code })

    const batch = data ?? []
    out.push(...batch)
    if (batch.length < FETCH_PAGE_SIZE) return out
  }

  return out
}

function chunk<T>(values: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size))
  return out
}

// ---------------------------------------------------------------------------
// Clicks
// ---------------------------------------------------------------------------

export interface MarketingClickRow {
  short_link_id: string | null
  utm_content: string | null
  clicked_at: string | null
  device_type: string | null
}

export interface MarketingClickClassification {
  /** Clicks safe to show as human engagement. Raw rows remain untouched in the database. */
  humanRows: MarketingClickRow[]
  /** Known bots, scan bursts and clicks made before the campaign send time. */
  filteredRows: MarketingClickRow[]
}

/**
 * Mail-security tools rarely identify themselves as bots. The traffic we have observed uses
 * ordinary Chrome and Firefox user agents, then requests nearly every unrelated link in the
 * message in a burst. User-agent matching alone therefore promotes a scan into a person.
 *
 * A five-minute session is long enough to contain the slower scanners we have seen. Inside a
 * session, activity is filtered only when it covers at least 80% of a campaign's links (and at
 * least three distinct links) plus either happens in 30 seconds or repeats links. A person can
 * still click one or two links quickly, and a real isolated click after a scan burst is kept.
 */
const SCAN_SESSION_GAP_MS = 5 * 60 * 1000
const RAPID_SCAN_SPAN_MS = 30 * 1000
const MIN_SCAN_LINKS = 3
const MIN_LINK_COVERAGE = 0.8
const MIN_DUPLICATE_REQUESTS = 2

function parseClickTime(value: string | null): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function sessionsFor(rows: MarketingClickRow[]): MarketingClickRow[][] {
  const timed = rows
    .map((row) => ({ row, time: parseClickTime(row.clicked_at) }))
    .filter((entry): entry is { row: MarketingClickRow; time: number } => entry.time != null)
    .sort((a, b) => a.time - b.time)

  const sessions: MarketingClickRow[][] = []
  let current: MarketingClickRow[] = []
  let previousTime: number | null = null

  for (const entry of timed) {
    if (previousTime != null && entry.time - previousTime > SCAN_SESSION_GAP_MS) {
      if (current.length > 0) sessions.push(current)
      current = []
    }

    current.push(entry.row)
    previousTime = entry.time
  }

  if (current.length > 0) sessions.push(current)
  return sessions
}

function looksLikeScanSession(
  rows: MarketingClickRow[],
  campaignLinkIds: Set<string>,
): boolean {
  if (campaignLinkIds.size < MIN_SCAN_LINKS || rows.length < MIN_SCAN_LINKS) return false

  const distinctLinks = new Set(
    rows
      .map((row) => row.short_link_id)
      .filter((id): id is string => id != null && campaignLinkIds.has(id)),
  )

  const requiredLinks = Math.max(MIN_SCAN_LINKS, Math.ceil(campaignLinkIds.size * MIN_LINK_COVERAGE))
  if (distinctLinks.size < requiredLinks) return false

  const times = rows
    .map((row) => parseClickTime(row.clicked_at))
    .filter((time): time is number => time != null)
    .sort((a, b) => a - b)
  if (times.length === 0) return false

  const span = times[times.length - 1] - times[0]
  const duplicateRequests = rows.length - distinctLinks.size
  return span <= RAPID_SCAN_SPAN_MS || duplicateRequests >= MIN_DUPLICATE_REQUESTS
}

export function classifyMarketingClicks(
  rows: MarketingClickRow[],
  linkIds: Iterable<string>,
  options: { notBefore?: string | null } = {},
): MarketingClickClassification {
  const campaignLinkIds = new Set(linkIds)
  const filtered = new Set<MarketingClickRow>()
  const notBefore = parseClickTime(options.notBefore ?? null)

  for (const row of rows) {
    const time = parseClickTime(row.clicked_at)
    if (row.device_type === 'bot' || (notBefore != null && time != null && time < notBefore)) {
      filtered.add(row)
    }
  }

  const rowsByRecipient = new Map<string, MarketingClickRow[]>()
  for (const row of rows) {
    if (filtered.has(row) || !row.utm_content) continue
    const current = rowsByRecipient.get(row.utm_content) ?? []
    current.push(row)
    rowsByRecipient.set(row.utm_content, current)
  }

  for (const recipientRows of rowsByRecipient.values()) {
    for (const session of sessionsFor(recipientRows)) {
      if (!looksLikeScanSession(session, campaignLinkIds)) continue
      for (const row of session) filtered.add(row)
    }
  }

  return {
    humanRows: rows.filter((row) => !filtered.has(row)),
    filteredRows: rows.filter((row) => filtered.has(row)),
  }
}

/** Explicit bot check used outside campaign-level reporting, where no scan session exists. */
export function isHumanClick(deviceType: string | null | undefined): boolean {
  return deviceType !== 'bot'
}

/**
 * Every short link this campaign points at.
 *
 * Matched on `metadata` rather than on `link_type`, because the metadata carries the campaign
 * id and is what makes a link this campaign's rather than another campaign's. `contains` maps
 * to the jsonb `@>` operator, which a GIN index can serve.
 */
export async function fetchCampaignLinks(
  supabase: MarketingAdminClient,
  campaignId: string,
): Promise<MarketingCampaignLinkRow[]> {
  const { data, error } = await supabase
    .from('short_links')
    .select('id, short_code, destination_url, metadata')
    .contains('metadata', { channel: 'marketing_email', campaign_id: campaignId })

  if (error) throw new Error(error.message)
  return (data ?? []) as MarketingCampaignLinkRow[]
}

export interface MarketingCampaignLinkRow {
  id: string
  short_code: string
  destination_url: string | null
  metadata: Record<string, unknown> | null
}

/** Clicks on the given short links, bots included. Callers filter, so counts stay explicit. */
export async function fetchClicksForLinks(
  supabase: MarketingAdminClient,
  linkIds: string[],
): Promise<MarketingClickRow[]> {
  if (linkIds.length === 0) return []

  const out: MarketingClickRow[] = []
  for (const part of chunk(linkIds, IN_CHUNK_SIZE)) {
    const rows = await fetchAllPages<MarketingClickRow>((from, to) =>
      supabase
        .from('short_link_clicks')
        .select('short_link_id, utm_content, clicked_at, device_type')
        .in('short_link_id', part)
        // Paging without an order is undefined, and a repeated or skipped row would silently
        // change a count. Ordering by the primary key is stable and free.
        .order('id', { ascending: true })
        .range(from, to),
    )
    out.push(...rows)
  }

  return out
}

/**
 * Clicks belonging to specific recipients, wherever they landed.
 *
 * Keyed on `utm_content` alone rather than also on the campaign's links, because a recipient
 * id is unique across the whole system. That also means a forwarded email still credits the
 * person we sent it to, which is the honest answer: they are the reason the click happened.
 */
export async function fetchClicksByRecipientIds(
  supabase: MarketingAdminClient,
  recipientIds: string[],
): Promise<MarketingClickRow[]> {
  if (recipientIds.length === 0) return []

  const out: MarketingClickRow[] = []
  for (const part of chunk(recipientIds, IN_CHUNK_SIZE)) {
    const rows = await fetchAllPages<MarketingClickRow>((from, to) =>
      supabase
        .from('short_link_clicks')
        .select('short_link_id, utm_content, clicked_at, device_type')
        .in('utm_content', part)
        .order('id', { ascending: true })
        .range(from, to),
    )
    out.push(...rows)
  }

  return out
}

export interface RecipientClickSummary {
  clickCount: number
  lastClickedAt: string | null
}

/** Human clicks per recipient id, with the most recent one. */
export function summariseClicksByRecipient(
  rows: MarketingClickRow[],
): Map<string, RecipientClickSummary> {
  const byRecipient = new Map<string, RecipientClickSummary>()

  for (const row of rows) {
    if (!row.utm_content || !isHumanClick(row.device_type)) continue

    const current = byRecipient.get(row.utm_content) ?? { clickCount: 0, lastClickedAt: null }
    current.clickCount += 1
    if (row.clicked_at && (!current.lastClickedAt || row.clicked_at > current.lastClickedAt)) {
      current.lastClickedAt = row.clicked_at
    }
    byRecipient.set(row.utm_content, current)
  }

  return byRecipient
}


// ---------------------------------------------------------------------------
// Conversions
// ---------------------------------------------------------------------------

/**
 * Bookings and enquiries a campaign (or a set of recipients) produced.
 *
 * Both stores are read and every row goes through the typed ledger in `conversion-ledger.ts`:
 * a booking counts once per (booking type, booking id) however many stores or writes carry it,
 * an enquiry counts only with a recognised enquiry type, and a deposit or payment row carrying
 * the campaign tag is not a booking. Before this (Email 2027 brief, A05) the enquiry reader
 * counted every `marketing_conversions` row, so a table booking from an email appeared as an
 * enquiry, and the booking reader counted every tagged `analytics_events` row whatever it was.
 *
 * A store that cannot be read is reported as unavailable (`report.unavailable`) and its figure
 * is null, never a fabricated zero.
 */

/** Postgres `undefined_table`. */
const UNDEFINED_TABLE = '42P01'

const ANALYTICS_COLUMNS = 'id, event_type, table_booking_id, event_booking_id, private_booking_id, created_at, metadata'
const CONVERSION_COLUMNS = 'id, conversion_type, occurred_at, party_size, metadata'

type AnalyticsRowWithId = AnalyticsConversionRow & { id: string | number }

function uniqueBy<T>(rows: T[], key: (row: T) => string): T[] {
  return [...new Map(rows.map((row) => [key(row), row])).values()]
}

/**
 * Reads `marketing_conversions` through one or more filters, merged by row id. The table is
 * newer than the code that reads it, so where it is missing the enquiry figure is unavailable
 * (null) rather than zero; every other error is real and is thrown.
 */
async function readConversionRows(
  reads: Array<() => Promise<MarketingConversionRow[]>>,
): Promise<{ rows: MarketingConversionRow[]; unavailable: boolean }> {
  const rows: MarketingConversionRow[] = []
  try {
    for (const read of reads) rows.push(...(await read()))
  } catch (error) {
    if ((error as { code?: string } | null)?.code === UNDEFINED_TABLE) return { rows: [], unavailable: true }
    throw error
  }
  return { rows: uniqueBy(rows, (row) => row.id), unavailable: false }
}

/** Current status and covers of every credited booking, keyed by `bookingKey`. Null on failure. */
async function fetchBookingStates(
  supabase: MarketingAdminClient,
  classified: ClassifiedConversions,
): Promise<Map<string, BookingState> | null> {
  const ids = bookingIdsByObject(classified)
  const states = new Map<string, BookingState>()

  const put = (object: ConversionBookingObject, id: unknown, status: unknown, covers: unknown): void => {
    states.set(bookingKey(object, String(id)), {
      status: typeof status === 'string' ? status : null,
      covers: typeof covers === 'number' && Number.isFinite(covers) ? covers : null,
    })
  }

  // Three literal queries rather than one loop over table names: the typed client cannot
  // infer rows from a union of tables without a very expensive type.
  try {
    for (const part of chunk(ids.table_booking, IN_CHUNK_SIZE)) {
      const { data, error } = await supabase.from('table_bookings').select('id, status, party_size').in('id', part)
      if (error) throw new Error(error.message)
      for (const row of data ?? []) put('table_booking', row.id, row.status, row.party_size)
    }
    for (const part of chunk(ids.event_booking, IN_CHUNK_SIZE)) {
      const { data, error } = await supabase.from('bookings').select('id, status, seats').in('id', part)
      if (error) throw new Error(error.message)
      for (const row of data ?? []) put('event_booking', row.id, row.status, row.seats)
    }
    for (const part of chunk(ids.private_booking, IN_CHUNK_SIZE)) {
      const { data, error } = await supabase.from('private_bookings').select('id, status, guest_count').in('id', part)
      if (error) throw new Error(error.message)
      for (const row of data ?? []) put('private_booking', row.id, row.status, row.guest_count)
    }
  } catch {
    // A missing state costs the active count, not the page: the report says it is unavailable.
    return null
  }

  return states
}

async function buildReport(
  supabase: MarketingAdminClient,
  analyticsRows: AnalyticsRowWithId[],
  conversions: { rows: MarketingConversionRow[]; unavailable: boolean },
): Promise<ConversionReport> {
  const classified = classifyConversions(
    uniqueBy(analyticsRows, (row) => String(row.id)),
    conversions.rows,
  )
  const states = classified.bookings.size > 0 ? await fetchBookingStates(supabase, classified) : new Map()
  return buildConversionReport(classified, { states, enquiriesUnavailable: conversions.unavailable })
}

/**
 * Conversions credited to a campaign.
 *
 * Analytics rows are matched on the UTM campaign value the renderer stamped on every link (the
 * campaign's `utm_campaign`, or its id when nobody typed one). Conversion rows are matched on
 * that label and on the resolved `campaign_id`, because the label is only a label.
 */
export async function fetchCampaignConversionReport(
  supabase: MarketingAdminClient,
  campaign: { id: string; utmCampaign: string },
): Promise<ConversionReport> {
  const analyticsRows = await fetchAllPages<AnalyticsRowWithId>((from, to) =>
    supabase
      .from('analytics_events')
      .select(ANALYTICS_COLUMNS)
      .eq('metadata->>utm_campaign', campaign.utmCampaign)
      .in('event_type', [...RECOGNISED_ANALYTICS_EVENT_TYPES])
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<PagedResult<AnalyticsRowWithId>>,
  )

  const conversions = await readConversionRows([
    () =>
      fetchAllPages<MarketingConversionRow>((from, to) =>
        supabase
          .from('marketing_conversions')
          .select(CONVERSION_COLUMNS)
          .eq('utm_campaign', campaign.utmCampaign)
          .order('id', { ascending: true })
          .range(from, to) as unknown as PromiseLike<PagedResult<MarketingConversionRow>>,
      ),
    () =>
      fetchAllPages<MarketingConversionRow>((from, to) =>
        supabase
          .from('marketing_conversions')
          .select(CONVERSION_COLUMNS)
          .eq('campaign_id', campaign.id)
          .order('id', { ascending: true })
          .range(from, to) as unknown as PromiseLike<PagedResult<MarketingConversionRow>>,
      ),
  ])

  return buildReport(supabase, analyticsRows, conversions)
}

/**
 * Conversions credited to specific recipients: analytics rows through the `utm_content` they
 * carried, conversion rows through the `recipient_id` resolved when they were written.
 */
export async function fetchRecipientConversionReport(
  supabase: MarketingAdminClient,
  recipientIds: string[],
): Promise<ConversionReport> {
  if (recipientIds.length === 0) return { ...EMPTY_CONVERSION_REPORT, unavailable: [] }

  const analyticsRows: AnalyticsRowWithId[] = []
  for (const part of chunk(recipientIds, IN_CHUNK_SIZE)) {
    const batch = await fetchAllPages<AnalyticsRowWithId>((from, to) =>
      supabase
        .from('analytics_events')
        .select(ANALYTICS_COLUMNS)
        .in('metadata->>utm_content', part)
        .in('event_type', [...RECOGNISED_ANALYTICS_EVENT_TYPES])
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<PagedResult<AnalyticsRowWithId>>,
    )
    analyticsRows.push(...batch)
  }

  const conversions = await readConversionRows(
    chunk(recipientIds, IN_CHUNK_SIZE).map((part) => () =>
      fetchAllPages<MarketingConversionRow>((from, to) =>
        supabase
          .from('marketing_conversions')
          .select(CONVERSION_COLUMNS)
          .in('recipient_id', part)
          .order('id', { ascending: true })
          .range(from, to) as unknown as PromiseLike<PagedResult<MarketingConversionRow>>,
      ),
    ),
  )

  return buildReport(supabase, analyticsRows, conversions)
}
