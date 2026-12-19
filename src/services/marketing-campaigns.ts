import { createHash } from 'crypto'

import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import {
  classifyMarketingClicks,
  fetchCampaignLinks,
  fetchClicksForLinks,
  fetchConversionsByUtmCampaign,
  fetchEnquiryConversionsByUtmCampaign,
  summariseClicksByRecipient,
  type MarketingCampaignLinkRow,
  type MarketingClickRow,
} from '@/lib/email/marketing/attribution'
import { provisionCampaignLinks } from '@/lib/email/marketing/links'
import { collectDestinationUrls, renderCampaignText } from '@/lib/email/marketing/render'
import { resolvePromotedEventId } from '@/lib/email/marketing/promoted-event'
import { houseStyleErrors } from '@/lib/copy/house-style'
import { findVenueClosureClaims } from '@/lib/email/marketing/venueClosureClaims'
import { getBusinessHoursForDates } from '@/lib/business-hours/effective'
import { toLocalIsoDate } from '@/lib/dateUtils'
import { buildShortLinkUrl } from '@/lib/short-links/base-url'
import {
  marketingContentSchema,
  validateMarketingContent,
  type MarketingContent,
} from '@/lib/email/marketing/registry'
import {
  audienceToDb,
  MARKETING_CAMPAIGN_LIST_COLUMNS,
  mapMarketingCampaign,
  mapMarketingCampaignListItem,
  mapMarketingCampaignRecipient,
  mapMarketingRecipientEngagement,
  mapMarketingSettings,
  type MarketingAudience,
  type MarketingAudienceType,
  type MarketingCampaign,
  type MarketingCampaignEngagement,
  type MarketingCampaignLinkPerformance,
  type MarketingCampaignRecipientWithEngagement,
  type MarketingCampaignStats,
  type MarketingCampaignStatus,
  type MarketingCampaignListItem,
  type MarketingCampaignSummary,
  type MarketingRecipientStatus,
  type MarketingSettings,
} from '@/types/marketing'

import { parseLifecycleSettings, type LifecycleSettings } from '@/lib/email/marketing/lifecycle'
import { contentHasMergeTokens } from '@/lib/email/marketing/merge'

import type { Json } from '@/types/database.generated'

import { previewAudience } from './marketing-contacts'

/**
 * Marketing campaigns: draft, schedule, monitor.
 *
 * Sending itself is not here. The cron claims and sends through the RPCs in
 * `20260813120100_marketing_email_rpcs.sql`, which is what keeps campaign state and recipient
 * state moving in one transaction. This file is the human-facing half.
 *
 * Functions throw on failure. The action layer turns a throw into `{ error }`.
 */

const FETCH_PAGE_SIZE = 1000
const FETCH_ROW_CAP = 100_000
const IN_CHUNK_SIZE = 200
const DEFAULT_PAGE_SIZE = 25
const MAX_PAGE_SIZE = 200

/** A schedule time a minute or two in the past is a clock skew, not an intent to backdate. */
const SCHEDULE_PAST_GRACE_MS = 60_000

type AdminClient = ReturnType<typeof createAdminClient>

interface PagedResult<T> {
  data: T[] | null
  error: { message: string } | null
}

async function fetchAllPages<T>(
  run: (from: number, to: number) => PromiseLike<PagedResult<T>>,
): Promise<T[]> {
  const out: T[] = []

  for (let from = 0; from < FETCH_ROW_CAP; from += FETCH_PAGE_SIZE) {
    const { data, error } = await run(from, from + FETCH_PAGE_SIZE - 1)
    if (error) throw new Error(error.message)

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

function emptyToNull(value: string | null | undefined): string | null {
  if (value == null) return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

function cleanTags(tags: string[] | null | undefined): string[] {
  if (!tags) return []
  const seen = new Set<string>()
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase()
    if (tag.length > 0) seen.add(tag)
  }
  return [...seen]
}

/** Rates are meaningless without a denominator, and NaN is worse than zero on a dashboard. */
function rate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0
  return Math.round((numerator / denominator) * 10_000) / 10_000
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalise)

  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) out[key] = canonicalise(source[key])
    return out
  }

  return value
}

/**
 * Fingerprint of what was approved.
 *
 * Taken over the PARSED content with keys sorted, so re-saving the same email with its JSON
 * keys in a different order does not read as a different campaign. The hash is what proves,
 * after the fact, that the bytes which went out are the bytes a human signed off.
 */
export function computeContentHash(content: MarketingContent): string {
  return createHash('sha256').update(JSON.stringify(canonicalise(content))).digest('hex')
}

/**
 * Parses and validates campaign content against the renderer's registry.
 *
 * Both stages matter: the outer schema proves the shape, and `validateMarketingContent`
 * proves every block type exists and its data fits that block's own schema. A code deploy can
 * change what is valid between saving and sending, which is why this runs on every write and
 * again at schedule time.
 */
export function parseCampaignContent(raw: unknown): MarketingContent {
  const parsed = marketingContentSchema.safeParse(raw)
  if (!parsed.success) {
    const first = parsed.error.errors[0]
    const path = first?.path?.length ? `${first.path.join('.')}: ` : ''
    throw new Error(`Campaign content is invalid. ${path}${first?.message ?? 'Unrecognised shape'}`)
  }

  const issues = validateMarketingContent(parsed.data)
  if (issues.length > 0) {
    const summary = issues
      .slice(0, 5)
      .map((issue) => `block ${issue.index ?? '?'} (${issue.type ?? 'unknown'}): ${issue.message}`)
      .join('; ')
    throw new Error(`Campaign content is invalid. ${summary}`)
  }

  return parsed.data
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const EMPTY_SUMMARY: MarketingCampaignSummary = {
  recipients: 0,
  pending: 0,
  sending: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  needsReview: 0,
}

/**
 * Per-campaign recipient counts for a page of campaigns.
 *
 * PostgREST has no group-by, and adding an aggregate RPC is outside this changeset, so the
 * status column is read and counted here. It is bounded by the page of campaigns on screen
 * rather than the whole table, which keeps it proportionate to a venue-sized list.
 */
async function fetchSummaries(
  supabase: AdminClient,
  campaignIds: string[],
): Promise<Map<string, MarketingCampaignSummary>> {
  const summaries = new Map<string, MarketingCampaignSummary>()
  if (campaignIds.length === 0) return summaries

  for (const part of chunk(campaignIds, IN_CHUNK_SIZE)) {
    const rows = await fetchAllPages<{ campaign_id: string; status: MarketingRecipientStatus }>(
      (from, to) =>
        supabase
          .from('marketing_campaign_recipients')
          .select('campaign_id, status')
          .in('campaign_id', part)
          // Offset paging with no order lets consecutive pages overlap or skip rows, so the
          // counts wobbled while the five-minute send cron moved statuses underneath the read.
          .order('id')
          .range(from, to),
    )

    for (const row of rows) {
      const current = summaries.get(row.campaign_id) ?? { ...EMPTY_SUMMARY }
      current.recipients += 1

      if (row.status === 'pending') current.pending += 1
      else if (row.status === 'sending') current.sending += 1
      else if (row.status === 'sent') current.sent += 1
      else if (row.status === 'failed') current.failed += 1
      else if (row.status === 'skipped') current.skipped += 1
      else if (row.status === 'needs_review') current.needsReview += 1

      summaries.set(row.campaign_id, current)
    }
  }

  return summaries
}

export type MarketingCampaignSort = 'newest' | 'oldest' | 'scheduled_asc' | 'scheduled_desc' | 'name_asc' | 'name_desc'

export interface ListCampaignsOptions {
  status?: MarketingCampaignStatus
  statuses?: MarketingCampaignStatus[]
  search?: string
  audienceType?: MarketingAudienceType
  sort?: MarketingCampaignSort
  page?: number
  pageSize?: number
}

export interface ListCampaignsResult {
  campaigns: MarketingCampaignListItem[]
  total: number
}

export async function listCampaigns(
  options: ListCampaignsOptions = {},
): Promise<ListCampaignsResult> {
  const supabase = createAdminClient()

  const page = Math.max(1, options.page ?? 1)
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE))
  const from = (page - 1) * pageSize

  // Only the columns the list shows: `*` carried every campaign's content, link map and
  // audience JSON for a table of eight fields.
  let query = supabase.from('marketing_campaigns').select(MARKETING_CAMPAIGN_LIST_COLUMNS, { count: 'exact' })
  if (options.status) query = query.eq('status', options.status)
  if (options.statuses?.length) query = query.in('status', options.statuses)
  if (options.audienceType) query = query.eq('audience_type', options.audienceType)
  const search = options.search?.trim()
  if (search) {
    // Quote the PostgREST value so punctuation cannot add another filter; escape LIKE wildcards.
    const pattern = JSON.stringify(`%${search.replace(/[\\%_]/g, '\\$&')}%`)
    query = query.or(`name.ilike.${pattern},subject.ilike.${pattern}`)
  }

  switch (options.sort) {
    case 'oldest': query = query.order('created_at', { ascending: true }); break
    case 'scheduled_asc': query = query.order('scheduled_for', { ascending: true, nullsFirst: false }); break
    case 'scheduled_desc': query = query.order('scheduled_for', { ascending: false, nullsFirst: false }); break
    case 'name_asc': query = query.order('name', { ascending: true }); break
    case 'name_desc': query = query.order('name', { ascending: false }); break
    default: query = query.order('created_at', { ascending: false })
  }

  const { data, error, count } = await query
    .order('id', { ascending: true })
    .range(from, from + pageSize - 1)

  if (error) throw new Error(error.message)

  const rows = data ?? []
  const summaries = await fetchSummaries(
    supabase,
    rows.map((row) => row.id),
  )

  return {
    campaigns: rows.map((row) => mapMarketingCampaignListItem(row, summaries.get(row.id) ?? { ...EMPTY_SUMMARY })),
    total: count ?? 0,
  }
}

export async function getCampaign(id: string): Promise<MarketingCampaign | null> {
  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('marketing_campaigns')
    .select('*')
    .eq('id', id)
    .maybeSingle()

  if (error) throw new Error(error.message)
  return data ? mapMarketingCampaign(data) : null
}

export async function requireCampaign(id: string): Promise<MarketingCampaign> {
  const campaign = await getCampaign(id)
  if (!campaign) throw new Error('Campaign not found')
  return campaign
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface CampaignInput {
  name: string
  subject: string
  preheader: string
  content: unknown
  /** Which list this goes to. Defaults to business, which is what the column has always done. */
  audienceType?: MarketingAudienceType
  audience?: MarketingAudience
  utmCampaign?: string | null
  /**
   * Only the monthly round-up sets this. See `MarketingCampaign.ignoresFrequencyCap`: it is
   * a standing editorial decision about one recurring email, not a way to get a late
   * campaign out of the door.
   */
  ignoresFrequencyCap?: boolean
  /**
   * Makes this a lifecycle campaign (the table-booking return-visit emails): a customer
   * campaign that runs on its send days until paused or cancelled, choosing guests by
   * `customerFilter` instead of tags. Set at creation; a one-off never becomes one.
   */
  lifecycle?: LifecycleSettings
}

export async function createCampaign(
  input: CampaignInput,
  userId: string,
): Promise<MarketingCampaign> {
  const supabase = createAdminClient()
  const content = parseCampaignContent(input.content)

  const lifecycle = input.lifecycle ? parseLifecycleSettings(input.lifecycle) : null

  const audience: MarketingAudience = {
    includeTags: lifecycle ? [] : cleanTags(input.audience?.includeTags),
    excludeTags: lifecycle ? [] : cleanTags(input.audience?.excludeTags),
    customerFilter: lifecycle?.customerFilter ?? null,
  }

  const { data, error } = await supabase
    .from('marketing_campaigns')
    .insert({
      name: input.name.trim(),
      subject: input.subject.trim(),
      preheader: input.preheader.trim(),
      content,
      audience_type: lifecycle ? 'customer' : input.audienceType ?? 'business',
      audience: audienceToDb(audience),
      ...(lifecycle
        ? {
            kind: 'lifecycle',
            cooldown_days: lifecycle.cooldownDays,
            send_days: lifecycle.sendDays,
            promote_at_local: lifecycle.promoteAtLocal,
            holdout_percent: lifecycle.holdoutPercent,
          }
        : {}),
      utm_campaign: emptyToNull(input.utmCampaign),
      // Only sent when the caller actually asks for it. The column defaults to false, so
      // omitting it is identical in effect and lets this code run against a database that
      // has not had the exemption migration applied yet. Writing it unconditionally coupled
      // every campaign creation to that migration, and creating a draft failed outright.
      ...(input.ignoresFrequencyCap === undefined
        ? {}
        : { ignores_frequency_cap: input.ignoresFrequencyCap === true }),
      status: 'draft',
      created_by: userId,
    })
    .select('*')
    .single()

  if (error) throw new Error(error.message)
  return mapMarketingCampaign(data)
}

/**
 * Edits a campaign.
 *
 * Only drafts are editable. Once a campaign is scheduled its content is frozen and hashed,
 * and the audience snapshot is taken from it, so an edit after that point would change what
 * goes out from what a human approved without leaving a trace.
 */
export async function updateCampaign(
  id: string,
  input: Partial<CampaignInput>,
  userId: string,
): Promise<MarketingCampaign> {
  const supabase = createAdminClient()
  const existing = await requireCampaign(id)

  if (existing.status !== 'draft') {
    throw new Error(`Only draft campaigns can be edited. This one is ${existing.status}.`)
  }

  const payload: Record<string, unknown> = {}
  if (input.name !== undefined) payload.name = input.name.trim()
  if (input.subject !== undefined) payload.subject = input.subject.trim()
  if (input.preheader !== undefined) payload.preheader = input.preheader.trim()
  if (input.content !== undefined) payload.content = parseCampaignContent(input.content)
  if (input.utmCampaign !== undefined) payload.utm_campaign = emptyToNull(input.utmCampaign)
  if (input.ignoresFrequencyCap !== undefined) payload.ignores_frequency_cap = input.ignoresFrequencyCap === true

  if (existing.kind === 'lifecycle') {
    // A lifecycle campaign picks guests by its rule, not by tags; the rule and timings change
    // only through `lifecycle`, and stay intact through any edit to the copy.
    if (input.lifecycle !== undefined) {
      const lifecycle = parseLifecycleSettings(input.lifecycle)
      payload.audience = audienceToDb({ includeTags: [], excludeTags: [], customerFilter: lifecycle.customerFilter })
      payload.cooldown_days = lifecycle.cooldownDays
      payload.send_days = lifecycle.sendDays
      payload.promote_at_local = lifecycle.promoteAtLocal
      payload.holdout_percent = lifecycle.holdoutPercent
    }
  } else {
    if (input.lifecycle !== undefined) {
      throw new Error('A one-off campaign cannot become a lifecycle campaign. Create a new one.')
    }
    if (input.audience !== undefined) {
      payload.audience = audienceToDb({
        includeTags: cleanTags(input.audience.includeTags),
        excludeTags: cleanTags(input.audience.excludeTags),
      })
    }
  }

  if (Object.keys(payload).length === 0) return existing

  // Not a column on the row; recorded by the caller's audit entry.
  void userId

  const { data, error } = await supabase
    .from('marketing_campaigns')
    .update(payload)
    .eq('id', id)
    .eq('status', 'draft')
    .select('*')
    .maybeSingle()

  if (error) throw new Error(error.message)
  if (!data) throw new Error('Campaign was no longer a draft when the edit was applied')
  return mapMarketingCampaign(data)
}

export interface ScheduleCampaignResult {
  campaign: MarketingCampaign
  approvedRecipientCount: number
}

/**
 * Short links for everything this campaign points at, or an empty map.
 *
 * Never throws. Click tracking is a reporting nicety and scheduling a send is not: an empty
 * or partial map renders the original URLs with plain UTM tagging, which still lands the
 * visitor on the right page and still shows up in site analytics, just without per-recipient
 * click attribution. Refusing to schedule over a redirector problem would trade a real send
 * for a report.
 */
export async function provisionLinkMap(
  campaignId: string,
  utmCampaign: string,
  content: MarketingContent,
): Promise<Record<string, string>> {
  try {
    const { linkMap, failures } = await provisionCampaignLinks({
      campaignId,
      utmCampaign,
      destinations: collectDestinationUrls(content),
    })

    if (failures.length > 0) {
      logger.error('Some campaign links could not be shortened, so they send untracked', {
        metadata: { campaignId, failures },
      })
    }

    return linkMap
  } catch (error) {
    logger.error('Campaign short link provisioning failed, scheduling with plain UTM tagging', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { campaignId },
    })
    return {}
  }
}

/**
 * Freezes a draft and books it in.
 *
 * Four things are locked at this moment and none of them can be re-derived later: the content
 * hash, the recipient count a human approved, the send time, and the short links every
 * click will be counted through.
 */
/**
 * Refuses a send time that the frequency cap would quietly eat.
 *
 * The cap lives on the contact row, not the recipient row, so it works ACROSS campaigns: if
 * the same list was emailed inside the cap window, every recipient of the second campaign is
 * skipped with `frequency_cap` and that campaign finishes as `completed` having reached
 * nobody. There is no error, no failure, and the only clue is a skip count you have to go
 * looking for.
 *
 * This nearly happened for real. A guest campaign was scheduled, then a second guest campaign
 * was scheduled six days earlier, which would have silently emptied the first. Catching it at
 * schedule time costs one query; catching it afterwards is not possible, because by then the
 * send has been marked complete and the moment has passed.
 *
 * Only same-audience campaigns collide, because the two lists keep their own timestamps.
 *
 * A neighbour flagged `ignoresFrequencyCap` (the monthly round-up) never collides either.
 * `finalise_marketing_send` does not advance the recipient's last-email timestamp for an
 * exempt campaign, so the round-up cannot empty an ordinary send beside it, and refusing the
 * slot here would make the guard stricter than the send it is meant to describe.
 */
export interface NeighbouringCampaign {
  name: string
  scheduledFor: string
  ignoresFrequencyCap?: boolean
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The judgement half, kept pure so it can be tested without a database.
 *
 * Returns the message to refuse with, or null if the slot is safe. `hourCycle` rather than
 * `hour12`, because en-GB with `hour12` renders noon as "0pm" on Node 20.
 */
export function describeFrequencyCapCollision(
  capDays: number,
  when: Date,
  neighbours: NeighbouringCampaign[],
): string | null {
  if (capDays <= 0 || neighbours.length === 0) return null

  const capMs = capDays * DAY_MS
  const inWindow = neighbours
    .filter((n) => !n.ignoresFrequencyCap)
    .map((n) => ({ ...n, at: new Date(n.scheduledFor) }))
    .filter((n) => !Number.isNaN(n.at.getTime()))
    .filter((n) => Math.abs(when.getTime() - n.at.getTime()) < capMs)
    .sort((a, b) => a.at.getTime() - b.at.getTime())

  const clash = inWindow[0]
  if (!clash) return null

  const fmt = (date: Date) =>
    date.toLocaleString('en-GB', {
      timeZone: 'Europe/London',
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h12',
    })

  const gapDays = Math.abs(when.getTime() - clash.at.getTime()) / DAY_MS

  return (
    `That send would be swallowed by the ${capDays}-day frequency cap. ` +
    `"${clash.name}" goes to the same list at ${fmt(clash.at)}, which is ${gapDays.toFixed(1)} days away, ` +
    `so whichever lands second would skip every recipient and finish having reached nobody. ` +
    `Schedule this from ${fmt(new Date(clash.at.getTime() + capMs))} onwards, or move the other campaign.`
  )
}

async function assertNoFrequencyCapCollision(
  supabase: AdminClient,
  campaign: MarketingCampaign,
  when: Date,
): Promise<void> {
  const { data: settingsRow, error: settingsError } = await supabase
    .from('marketing_settings')
    .select('frequency_cap_days')
    .limit(1)
    .maybeSingle()

  if (settingsError) throw new Error(settingsError.message)

  const capDays = settingsRow?.frequency_cap_days ?? 0
  if (capDays <= 0) return

  const capMs = capDays * DAY_MS

  const { data: neighbours, error } = await supabase
    .from('marketing_campaigns')
    .select('id, name, scheduled_for, ignores_frequency_cap')
    .eq('audience_type', campaign.audienceType)
    .neq('id', campaign.id)
    .in('status', ['scheduled', 'sending', 'completed'])
    .not('scheduled_for', 'is', null)
    .gte('scheduled_for', new Date(when.getTime() - capMs).toISOString())
    .lte('scheduled_for', new Date(when.getTime() + capMs).toISOString())
    .order('scheduled_for')

  if (error) throw new Error(error.message)

  const message = describeFrequencyCapCollision(
    capDays,
    when,
    (neighbours ?? []).map((row) => ({
      name: String((row as { name: string }).name),
      scheduledFor: String((row as { scheduled_for: string }).scheduled_for),
      ignoresFrequencyCap: row.ignores_frequency_cap === true,
    })),
  )

  if (message) throw new Error(message)
}

/**
 * Refuses to schedule copy that tells a reader the pub is shut when it is open.
 *
 * Sits beside the frequency-cap guard for the same reason: scheduling is the moment a human
 * is present and the content is about to be frozen, so it is the last place a mistake can be
 * caught cheaply. Refusing here also means an already-scheduled campaign can never be killed
 * at send time by a rule added after it was approved.
 *
 * The open days come from the published `business_hours` version in force on the send date,
 * not from today's, because a campaign scheduled for December must be judged against
 * December's hours.
 *
 * A failure to read the hours does NOT block the send. The phrasing half of the check needs
 * no records and still runs, and refusing to schedule an otherwise good campaign because a
 * lookup failed would turn this guard into an outage.
 */
export async function assertNoMisleadingClosureCopy(
  content: MarketingContent,
  when: Date,
): Promise<void> {
  let openWeekdays: Set<number> | undefined

  try {
    const isoDate = toLocalIsoDate(when)
    const rows = await getBusinessHoursForDates([isoDate])
    const row = rows.get(isoDate)
    if (row) {
      // One date resolves one weekday, so anything not that weekday stays unknown and the
      // factual half simply does not fire for it. Better silent than guessing.
      openWeekdays = row.is_closed ? new Set() : new Set([row.day_of_week])
    }
  } catch {
    // Deliberately swallowed. See the note above: the phrasing rule still runs.
  }

  const claims = findVenueClosureClaims(renderCampaignText(content), openWeekdays)
  if (claims.length === 0) return

  throw new Error(
    `This copy would tell people we are shut when we are not. ${claims[0].message}` +
      (claims.length > 1 ? ` (${claims.length - 1} more like it.)` : ''),
  )
}

/** Thrown when the guarded draft-to-locked update matched no row. */
export const CAMPAIGN_CHANGED_WHILE_SCHEDULING =
  'This campaign was changed while it was being checked, so nothing was scheduled. Review the latest version and try again.'

/**
 * Works out why a draft-to-locked update matched no row: either it is no longer a draft, or
 * somebody saved new copy while the checks ran. Both leave the campaign as it was.
 */
export async function campaignChangedWhileLockingError(
  id: string,
  verb: 'scheduled' | 'switched on',
): Promise<Error> {
  const { data } = await createAdminClient()
    .from('marketing_campaigns')
    .select('status')
    .eq('id', id)
    .maybeSingle()
  if (data && data.status !== 'draft') {
    return new Error(`Campaign was no longer a draft when it was ${verb}`)
  }
  return new Error(
    verb === 'scheduled'
      ? CAMPAIGN_CHANGED_WHILE_SCHEDULING
      : 'This campaign was changed while it was being checked, so it was not switched on. Review the latest version and try again.',
  )
}

export async function scheduleCampaign(
  id: string,
  scheduledFor: string,
  userId: string,
): Promise<ScheduleCampaignResult> {
  const supabase = createAdminClient()
  const existing = await requireCampaign(id)

  if (existing.status !== 'draft') {
    throw new Error(`Only draft campaigns can be scheduled. This one is ${existing.status}.`)
  }
  if (existing.kind === 'lifecycle') {
    throw new Error('A return-visit campaign is switched on, not scheduled. Use Switch On.')
  }

  const when = new Date(scheduledFor)
  if (Number.isNaN(when.getTime())) {
    throw new Error('The scheduled time is not a valid date')
  }
  if (when.getTime() < Date.now() - SCHEDULE_PAST_GRACE_MS) {
    throw new Error('The scheduled time is in the past')
  }

  const content = parseCampaignContent(existing.content)
  // Only a return-visit campaign fills per-guest values. A one-off would send "{{first_name}}"
  // to every recipient as written.
  if (contentHasMergeTokens(content)) {
    throw new Error('This copy has {{...}} placeholders, which only a return-visit campaign fills. Remove them first.')
  }

  const preview = await previewAudience({
    audienceType: existing.audienceType,
    includeTags: existing.audience.includeTags,
    excludeTags: existing.audience.excludeTags,
  })

  if (preview.eligibleCount === 0) {
    throw new Error('This audience matches nobody, so there is nothing to schedule')
  }

  // A claim the SSOT bans outright, in copy about to be frozen and sent. Voice warnings are
  // surfaced by the content lint instead: those are worth fixing and never worth refusing a
  // send over, and a checker that blocks on "premium" gets switched off. Every campaign, the
  // cap-exempt monthly round-ups included: until 11 September 2026 this sat inside the
  // exemption below by mistake, so a round-up could be scheduled carrying a banned claim.
  const bannedClaims = houseStyleErrors(renderCampaignText(content))
  if (bannedClaims.length > 0) {
    throw new Error(
      `This copy carries a claim the brand rules ban. "${bannedClaims[0].matched}": ` +
        `${bannedClaims[0].message}` +
        (bannedClaims.length > 1 ? ` (${bannedClaims.length - 1} more like it.)` : ''),
    )
  }

  // The monthly round-up is exempt in SQL, so the schedule-time courtesy check would only
  // refuse a collision the send itself will handle. Checking it anyway would make the guard
  // and the enforcement disagree, and the guard is the one people believe.
  if (!existing.ignoresFrequencyCap) {
    await assertNoFrequencyCapCollision(supabase, existing, when)
  }
  await assertNoMisleadingClosureCopy(content, when)

  const now = new Date().toISOString()
  const linkMap = await provisionLinkMap(id, existing.utmCampaign ?? id, content)
  // Read from the content, not the link map: the map is empty when shortening fails, and a
  // redirector problem must not switch off the already-booked skip.
  const promotedEventId = await resolvePromotedEventId(supabase, collectDestinationUrls(content))

  const { data, error } = await supabase
    .from('marketing_campaigns')
    .update({
      status: 'scheduled',
      scheduled_for: when.toISOString(),
      locked_at: now,
      scheduled_by: userId,
      approved_recipient_count: preview.eligibleCount,
      content_hash: computeContentHash(content),
      link_map: linkMap,
      event_id: promotedEventId,
    })
    .eq('id', id)
    .eq('status', 'draft')
    // The checks above ran against the copy read at the top. An edit saved while they ran
    // bumps updated_at (trigger marketing_campaigns_touch_updated_at), so this refuses to
    // freeze copy nobody checked.
    .eq('updated_at', existing.updatedAt)
    .select('*')
    .maybeSingle()

  if (error) throw new Error(error.message)
  if (!data) throw await campaignChangedWhileLockingError(id, 'scheduled')

  return { campaign: mapMarketingCampaign(data), approvedRecipientCount: preview.eligibleCount }
}

export interface CampaignAudienceDrift {
  /** What a human signed off when the campaign was scheduled. */
  approved: number | null
  /** What the same rules select right now, which is what the send will actually use. */
  live: number
  /** live minus approved, so positive means more people than were approved. */
  delta: number
}

/**
 * How far the audience has moved since somebody approved it.
 *
 * `approved_recipient_count` reads like a control but is only a record: recipients are chosen
 * by `promote_due_marketing_campaigns()` at the moment the campaign falls due, against live
 * eligibility, so anybody added or unsubscribed in between changes who actually receives it.
 * A contact added the night before a send goes out without passing back through approval, and
 * nothing on screen says so.
 *
 * Freezing the audience instead would be the wrong fix here: a contact added on Saturday
 * getting Monday's email is the behaviour the owner wants. What was missing was being able to
 * see it, so this reports the gap rather than closing it.
 */
export async function getCampaignAudienceDrift(id: string): Promise<CampaignAudienceDrift> {
  const campaign = await requireCampaign(id)

  if (campaign.kind === 'lifecycle') {
    // Who the rule picks today, before the holdout and the send-day guards. A lifecycle
    // campaign has no frozen approval to drift from beyond the count taken at switch-on.
    const live = await countLifecycleAudience(campaign.audience.customerFilter ?? null)
    const approved = campaign.approvedRecipientCount
    return { approved, live, delta: approved === null ? 0 : live - approved }
  }

  const preview = await previewAudience({
    audienceType: campaign.audienceType,
    includeTags: campaign.audience.includeTags,
    excludeTags: campaign.audience.excludeTags,
  })

  const approved = campaign.approvedRecipientCount
  return {
    approved,
    live: preview.eligibleCount,
    delta: approved === null ? 0 : preview.eligibleCount - approved,
  }
}

/** How many guests a return-visit rule selects today. Throws when the rule cannot run. */
export async function countLifecycleAudience(filter: MarketingAudience['customerFilter']): Promise<number> {
  if (!filter) throw new Error('This return-visit campaign has no rule to select guests by')
  const { data, error } = await createAdminClient().rpc('get_table_return_visit_audience', {
    p_filter: filter as unknown as Json,
  })
  if (error) throw new Error(`Could not count the return-visit audience: ${error.message}`)
  return (data ?? []).length
}

export async function pauseCampaign(id: string, userId: string): Promise<MarketingCampaign> {
  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('marketing_campaigns')
    .update({ status: 'paused', paused_at: new Date().toISOString(), paused_by: userId })
    .eq('id', id)
    .eq('status', 'sending')
    .select('*')
    .maybeSingle()

  if (error) throw new Error(error.message)
  if (!data) {
    const existing = await requireCampaign(id)
    throw new Error(`Only a sending campaign can be paused. This one is ${existing.status}.`)
  }

  return mapMarketingCampaign(data)
}

/**
 * Puts a paused campaign back into the queue.
 *
 * The pause stamps are cleared because they describe the current state, and a campaign that
 * is sending is not paused. The history of who paused it lives in the audit log.
 */
export async function resumeCampaign(id: string, userId: string): Promise<MarketingCampaign> {
  const supabase = createAdminClient()

  // Not a column on the row; recorded by the caller's audit entry.
  void userId

  const { data, error } = await supabase
    .from('marketing_campaigns')
    .update({ status: 'sending', paused_at: null, paused_by: null })
    .eq('id', id)
    .eq('status', 'paused')
    .select('*')
    .maybeSingle()

  if (error) throw new Error(error.message)
  if (!data) {
    const existing = await requireCampaign(id)
    throw new Error(`Only a paused campaign can be resumed. This one is ${existing.status}.`)
  }

  return mapMarketingCampaign(data)
}

export interface CancelCampaignResult {
  campaign: MarketingCampaign
  cancelledRecipients: number
}

/**
 * Cancels a campaign and its unstarted queue in one transaction.
 *
 * The RPC does both together. Doing it here in two statements is what would leave a cancelled
 * campaign with live pending rows if the process died between them.
 */
export async function cancelCampaign(id: string, userId: string): Promise<CancelCampaignResult> {
  const supabase = createAdminClient()

  const { data, error } = await supabase.rpc('cancel_marketing_campaign', {
    p_campaign_id: id,
    p_user_id: userId,
  })

  if (error) throw new Error(error.message)

  const campaign = await requireCampaign(id)
  return { campaign, cancelledRecipients: typeof data === 'number' ? data : 0 }
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

interface EngagementRow {
  id: string
  delivered_at: string | null
  opened_at: string | null
  clicked_at: string | null
  bounced_at: string | null
  complained_at: string | null
  failed_at: string | null
}

/**
 * Engagement rows for the given message ids.
 *
 * Fetched separately rather than embedded. `email_messages` now carries its own foreign key
 * back to `marketing_campaign_recipients`, so there are two relationships between the tables
 * and a PostgREST embed would be ambiguous. Two queries and a join in memory cannot be
 * broken by a future column.
 */
async function fetchEngagement(
  supabase: AdminClient,
  messageIds: string[],
): Promise<Map<string, EngagementRow>> {
  const byId = new Map<string, EngagementRow>()
  if (messageIds.length === 0) return byId

  for (const part of chunk(messageIds, IN_CHUNK_SIZE)) {
    const { data, error } = await supabase
      .from('email_messages')
      .select('id, delivered_at, opened_at, clicked_at, bounced_at, complained_at, failed_at')
      .in('id', part)

    if (error) throw new Error(error.message)
    for (const row of (data ?? []) as EngagementRow[]) byId.set(row.id, row)
  }

  return byId
}

/**
 * The UTM campaign value that actually lands on every link in this email.
 *
 * `provisionLinkMap` is called with `existing.utmCampaign ?? id`, so a campaign nobody gave a
 * UTM name to is tagged with its own id. Reporting has to read the same fallback, otherwise
 * those campaigns would report zero conversions while producing them.
 */
export function campaignUtmValue(campaign: Pick<MarketingCampaign, 'id' | 'utmCampaign'>): string {
  return campaign.utmCampaign ?? campaign.id
}

/**
 * Engagement rows for every message the given recipients point at, read per campaign.
 *
 * One indexed read by `marketing_campaign_id` rather than one request per 200 message ids. It
 * also returns failed send attempts that no recipient points at; those are dropped, because
 * counting goes through `marketing_campaign_recipients.email_message_id` only. A message a
 * recipient points at that does not carry the campaign id is still read, by id, so the counted
 * set is exactly the one `fetchEngagement` would return.
 */
async function fetchEngagementForCampaigns(
  supabase: AdminClient,
  campaignIds: string[],
  messageIds: string[],
): Promise<Map<string, EngagementRow>> {
  const wanted = new Set(messageIds)
  const byId = new Map<string, EngagementRow>()
  if (wanted.size === 0) return byId

  for (const part of chunk(campaignIds, IN_CHUNK_SIZE)) {
    const rows = await fetchAllPages<EngagementRow>((from, to) =>
      supabase
        .from('email_messages')
        .select('id, delivered_at, opened_at, clicked_at, bounced_at, complained_at, failed_at')
        .in('marketing_campaign_id', part)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const row of rows) if (wanted.has(row.id)) byId.set(row.id, row)
  }

  const missing = [...wanted].filter((id) => !byId.has(id))
  if (missing.length > 0) {
    for (const [id, row] of await fetchEngagement(supabase, missing)) byId.set(id, row)
  }

  return byId
}

/**
 * Opt-outs per campaign, counted from whichever list each campaign went to. Reading only
 * business_contacts, as this once did, pinned every guest campaign's unsubscribe rate to 0.0%
 * however many people actually opted out, which reads as evidence that nobody minded.
 */
async function fetchUnsubscribeCounts(
  supabase: AdminClient,
  campaigns: CampaignStatsSubject[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  const add = (campaignId: string | null): void => {
    if (campaignId) counts.set(campaignId, (counts.get(campaignId) ?? 0) + 1)
  }

  const customerIds = [...new Set(campaigns.filter((c) => c.audienceType === 'customer').map((c) => c.id))]
  for (const part of chunk(customerIds, IN_CHUNK_SIZE)) {
    const rows = await fetchAllPages<{ id: string; marketing_unsubscribe_campaign_id: string | null }>((from, to) =>
      supabase
        .from('customers')
        .select('id, marketing_unsubscribe_campaign_id')
        .in('marketing_unsubscribe_campaign_id', part)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const row of rows) add(row.marketing_unsubscribe_campaign_id)
  }

  const businessIds = [...new Set(campaigns.filter((c) => c.audienceType !== 'customer').map((c) => c.id))]
  for (const part of chunk(businessIds, IN_CHUNK_SIZE)) {
    const rows = await fetchAllPages<{ id: string; unsubscribe_campaign_id: string | null }>((from, to) =>
      supabase
        .from('business_contacts')
        .select('id, unsubscribe_campaign_id')
        .in('unsubscribe_campaign_id', part)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const row of rows) add(row.unsubscribe_campaign_id)
  }

  return counts
}

/**
 * The short links each campaign points at.
 *
 * Owned by metadata, exactly as `fetchCampaignLinks` matches them (channel and campaign id), but
 * read for every campaign in one request rather than one request per campaign.
 */
async function fetchLinksForCampaigns(
  supabase: AdminClient,
  campaignIds: string[],
): Promise<Map<string, MarketingCampaignLinkRow[]>> {
  const wanted = new Set(campaignIds)
  const byCampaign = new Map<string, MarketingCampaignLinkRow[]>()

  for (const part of chunk([...wanted], IN_CHUNK_SIZE)) {
    const rows = await fetchAllPages<MarketingCampaignLinkRow>((from, to) =>
      supabase
        .from('short_links')
        .select('id, short_code, destination_url, metadata')
        .in('metadata->>campaign_id', part)
        .order('id', { ascending: true })
        .range(from, to),
    )

    for (const row of rows) {
      const campaignId = row.metadata?.campaign_id
      if (row.metadata?.channel !== 'marketing_email' || typeof campaignId !== 'string' || !wanted.has(campaignId)) continue
      const current = byCampaign.get(campaignId) ?? []
      current.push(row)
      byCampaign.set(campaignId, current)
    }
  }

  return byCampaign
}

type ClickEngagement = Pick<MarketingCampaignEngagement, 'clicks' | 'uniqueClickers' | 'filteredClicks'>

/**
 * Human clicks per campaign, measured through our own redirector.
 *
 * Denominators, stated once:
 *   - `clicks` counts CLICK ROWS, not people. Known bots, pre-send tests and scan bursts are
 *     excluded. One person clicking three genuine links produces three.
 *   - `uniqueClickers` counts DISTINCT RECIPIENTS OF THIS CAMPAIGN. A click is only counted if
 *     its `utm_content` matches a recipient row on this campaign, so a stray click on a shared
 *     link cannot inflate it. Compare it against `sent`, not against `recipients`.
 */
async function fetchClickEngagement(
  supabase: AdminClient,
  campaigns: CampaignStatsSubject[],
  recipientIdsByCampaign: Map<string, Set<string>>,
): Promise<Map<string, ClickEngagement>> {
  const linksByCampaign = await fetchLinksForCampaigns(
    supabase,
    campaigns.map((campaign) => campaign.id),
  )
  const campaignByLink = new Map<string, string>()
  for (const [campaignId, links] of linksByCampaign) {
    for (const link of links) campaignByLink.set(link.id, campaignId)
  }

  const clickRows = await fetchClicksForLinks(supabase, [...campaignByLink.keys()])
  const rowsByCampaign = new Map<string, MarketingClickRow[]>()
  for (const row of clickRows) {
    const campaignId = row.short_link_id ? campaignByLink.get(row.short_link_id) : undefined
    if (!campaignId) continue
    const current = rowsByCampaign.get(campaignId) ?? []
    current.push(row)
    rowsByCampaign.set(campaignId, current)
  }

  const out = new Map<string, ClickEngagement>()
  for (const campaign of campaigns) {
    const recipientIds = recipientIdsByCampaign.get(campaign.id) ?? new Set<string>()
    const classified = classifyMarketingClicks(
      rowsByCampaign.get(campaign.id) ?? [],
      (linksByCampaign.get(campaign.id) ?? []).map((link) => link.id),
      { notBefore: campaign.scheduledFor },
    )

    let clicks = 0
    const clickers = new Set<string>()
    for (const row of classified.humanRows) {
      clicks += 1
      if (row.utm_content && recipientIds.has(row.utm_content)) clickers.add(row.utm_content)
    }

    out.set(campaign.id, { clicks, uniqueClickers: clickers.size, filteredClicks: classified.filteredRows.length })
  }

  return out
}

/**
 * Conversions for a campaign, from our own analytics.
 *
 *   - `conversions.bookings` counts ANALYTICS EVENTS, which is bookings rather than people,
 *     matched on the campaign's UTM value. Attribution is last-touch and as generous as the
 *     website's own: any booking still carrying our campaign tag counts, whenever it happened.
 *   - `conversions.enquiries` counts MARKETING CONVERSION ROWS on the same UTM value, which is
 *     the enquiry forms the website cannot turn into a booking. Kept separate from bookings
 *     because a campaign that produced twenty questions did not fill twenty tables, and the
 *     first B2B campaign's main call to action is an enquiry form rather than a booking one.
 */
async function fetchCampaignConversions(
  supabase: AdminClient,
  campaign: MarketingCampaign,
): Promise<Pick<MarketingCampaignEngagement, 'conversions' | 'conversionValue'>> {
  const utmCampaign = campaignUtmValue(campaign)
  const [bookings, enquiries] = await Promise.all([
    fetchConversionsByUtmCampaign(supabase, utmCampaign),
    fetchEnquiryConversionsByUtmCampaign(supabase, utmCampaign),
  ])

  return {
    conversions: {
      bookings: bookings.count,
      enquiries: enquiries.count,
      total: bookings.count + enquiries.count,
    },
    // Only bookings carry an amount, so the enquiry side never feeds this.
    conversionValue: bookings.value,
  }
}

/** The campaign fields a statistics read needs. A full `MarketingCampaign` satisfies it. */
export type CampaignStatsSubject = Pick<MarketingCampaign, 'id' | 'audienceType' | 'scheduledFor'>

/**
 * Everything `getCampaignStats` returns except conversions, which cost two further reads per
 * campaign and are not needed by the weekly insights report.
 */
export type CampaignDeliveryStats = Omit<MarketingCampaignStats, 'engagement'> & {
  engagement: ClickEngagement
}

interface RecipientStatsRow {
  id: string
  campaign_id: string
  status: MarketingRecipientStatus
  skip_reason: string | null
  email_message_id: string | null
}

/**
 * Campaign results for one or more campaigns, read through the caller's client.
 *
 * `getCampaignStats` is a thin wrapper over this, so the campaign page and the weekly insights
 * report count the same way. The report passes its own per-section client, whose requests carry
 * the report's deadline; this function never creates a client and never writes.
 *
 * Delivery and open metrics are counted from TIMESTAMP columns, never from `email_messages
 * .status`. The webhook promotes that status forwards, so counting statuses would report a
 * campaign where everyone opened as having zero deliveries. Messages are counted through
 * `marketing_campaign_recipients.email_message_id`, so test sends and failed attempts that no
 * recipient points at are never counted.
 *
 * Rates use `sent` as the denominator throughout: a skipped or failed row never reached an
 * inbox, so including it would depress every figure and make a clean send look like a poor
 * one. Every requested campaign gets an entry, with zeros when nothing was sent.
 */
export async function readCampaignDeliveryStats(
  supabase: AdminClient,
  campaigns: CampaignStatsSubject[],
): Promise<Map<string, CampaignDeliveryStats>> {
  const out = new Map<string, CampaignDeliveryStats>()
  const unique = [...new Map(campaigns.map((campaign) => [campaign.id, campaign])).values()]
  if (unique.length === 0) return out
  const campaignIds = unique.map((campaign) => campaign.id)

  const recipients: RecipientStatsRow[] = []
  for (const part of chunk(campaignIds, IN_CHUNK_SIZE)) {
    const rows = await fetchAllPages<RecipientStatsRow>((from, to) =>
      supabase
        .from('marketing_campaign_recipients')
        .select('id, campaign_id, status, skip_reason, email_message_id')
        .in('campaign_id', part)
        .order('id', { ascending: true })
        .range(from, to),
    )
    recipients.push(...rows)
  }

  const recipientsByCampaign = new Map<string, RecipientStatsRow[]>()
  for (const row of recipients) {
    const current = recipientsByCampaign.get(row.campaign_id) ?? []
    current.push(row)
    recipientsByCampaign.set(row.campaign_id, current)
  }

  const messageEngagement = await fetchEngagementForCampaigns(
    supabase,
    campaignIds,
    recipients.map((row) => row.email_message_id).filter((id): id is string => Boolean(id)),
  )
  const unsubscribes = await fetchUnsubscribeCounts(supabase, unique)
  const clickEngagement = await fetchClickEngagement(
    supabase,
    unique,
    new Map(campaignIds.map((id) => [id, new Set((recipientsByCampaign.get(id) ?? []).map((row) => row.id))])),
  )

  for (const campaign of unique) {
    const rows = recipientsByCampaign.get(campaign.id) ?? []
    let sent = 0
    let failed = 0
    let needsReview = 0
    let pending = 0
    let sendingNow = 0
    let skipped = 0
    const skippedByReason: Record<string, number> = {}
    const messageIds = new Set<string>()

    for (const row of rows) {
      if (row.status === 'sent') sent += 1
      else if (row.status === 'failed') failed += 1
      else if (row.status === 'needs_review') needsReview += 1
      else if (row.status === 'pending') pending += 1
      else if (row.status === 'sending') sendingNow += 1
      else if (row.status === 'skipped') {
        skipped += 1
        const reason = row.skip_reason ?? 'unknown'
        skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1
      }

      if (row.email_message_id) messageIds.add(row.email_message_id)
    }

    let delivered = 0
    let opened = 0
    let bounced = 0
    let complained = 0

    for (const messageId of messageIds) {
      const message = messageEngagement.get(messageId)
      if (!message) continue
      if (message.delivered_at) delivered += 1
      if (message.opened_at) opened += 1
      if (message.bounced_at) bounced += 1
      if (message.complained_at) complained += 1
    }

    const unsubscribed = unsubscribes.get(campaign.id) ?? 0
    const engagement = clickEngagement.get(campaign.id) ?? { clicks: 0, uniqueClickers: 0, filteredClicks: 0 }
    // Provider clicks include enterprise mail scanners. The headline click number is therefore
    // the distinct recipients left after our own redirector removes scan bursts.
    const clicked = engagement.uniqueClickers

    out.set(campaign.id, {
      campaignId: campaign.id,
      recipients: rows.length,
      sent,
      failed,
      needsReview,
      pending,
      sendingNow,
      skipped,
      skippedByReason,

      delivered,
      opened,
      clicked,
      bounced,
      complained,
      unsubscribed,

      rates: {
        deliveredRate: rate(delivered, sent),
        openRate: rate(opened, sent),
        clickRate: rate(clicked, sent),
        bounceRate: rate(bounced, sent),
        complaintRate: rate(complained, sent),
        unsubscribeRate: rate(unsubscribed, sent),
      },

      engagement,
    })
  }

  return out
}

/**
 * Campaign results, including conversions. See `readCampaignDeliveryStats` for how each
 * figure is counted; conversions are documented on `fetchCampaignConversions`.
 */
export async function getCampaignStats(id: string): Promise<MarketingCampaignStats> {
  const supabase = createAdminClient()
  const campaign = await requireCampaign(id)

  const stats = (await readCampaignDeliveryStats(supabase, [campaign])).get(id)
  if (!stats) throw new Error('Campaign statistics could not be read')
  const conversions = await fetchCampaignConversions(supabase, campaign)

  return { ...stats, engagement: { ...stats.engagement, ...conversions } }
}

/**
 * Delivery results for a page of campaigns, for the campaign list.
 *
 * The list used to call `getCampaignStats` once per sent campaign: up to 50 campaign reads, 50
 * runs of the delivery reads and 50 conversion reads the list never shows. This is one read of
 * the campaigns (only the two fields the statistics depend on) and one `readCampaignDeliveryStats`
 * run for all of them, so every figure is counted exactly as the campaign page counts it.
 * Conversions are left out. Ids that match no campaign get no entry.
 */
export async function getCampaignListStats(
  ids: string[],
): Promise<Record<string, CampaignDeliveryStats>> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return {}
  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('marketing_campaigns')
    .select('id, audience_type, scheduled_for')
    .in('id', unique)
  if (error) throw new Error(error.message)

  // Coalesced exactly as mapMarketingCampaign does: the unsubscribe count reads the list the
  // audience type names, and clicks before scheduled_for are treated as tests.
  const subjects: CampaignStatsSubject[] = (data ?? []).map((row) => ({
    id: row.id,
    audienceType: row.audience_type === 'customer' ? 'customer' : 'business',
    scheduledFor: row.scheduled_for ?? null,
  }))

  const stats = await readCampaignDeliveryStats(supabase, subjects)
  return Object.fromEntries(stats)
}

/**
 * Which call to action actually worked.
 *
 * One row per destination the campaign points at. `clicks` counts cleaned rows on that link;
 * `uniqueClickers` counts distinct recipients of this campaign who clicked that particular link,
 * so the two columns answer "how much traffic" and "how many people" without promoting a
 * security scanner into a customer.
 *
 * `originalUrl` is what the person writing the email typed, taken from the link's metadata.
 * The stored destination has the UTM parameters baked in, which is noise on a results table.
 */
export async function getCampaignLinkPerformance(
  campaignId: string,
): Promise<MarketingCampaignLinkPerformance[]> {
  const supabase = createAdminClient()
  const campaign = await requireCampaign(campaignId)

  const links = await fetchCampaignLinks(supabase, campaignId)
  if (links.length === 0) return []

  const recipientIds = new Set(
    (
      await fetchAllPages<{ id: string }>((from, to) =>
        supabase
          .from('marketing_campaign_recipients')
          .select('id')
          .eq('campaign_id', campaignId)
          .order('id', { ascending: true })
          .range(from, to),
      )
    ).map((row) => row.id),
  )

  const clickRows = await fetchClicksForLinks(
    supabase,
    links.map((link) => link.id),
  )
  const classified = classifyMarketingClicks(
    clickRows,
    links.map((link) => link.id),
    { notBefore: campaign.scheduledFor },
  )

  const clicksByLink = new Map<string, { clicks: number; clickers: Set<string> }>()
  for (const row of classified.humanRows) {
    if (!row.short_link_id) continue

    const current = clicksByLink.get(row.short_link_id) ?? { clicks: 0, clickers: new Set<string>() }
    current.clicks += 1
    if (row.utm_content && recipientIds.has(row.utm_content)) current.clickers.add(row.utm_content)
    clicksByLink.set(row.short_link_id, current)
  }

  return links
    .map((link) => {
      const counts = clicksByLink.get(link.id)
      const originalUrl =
        typeof link.metadata?.original_url === 'string'
          ? link.metadata.original_url
          : link.destination_url ?? ''

      return {
        originalUrl,
        shortCode: link.short_code,
        shortUrl: buildShortLinkUrl(link.short_code),
        clicks: counts?.clicks ?? 0,
        uniqueClickers: counts?.clickers.size ?? 0,
      }
    })
    .sort((a, b) => b.clicks - a.clicks || a.originalUrl.localeCompare(b.originalUrl))
}

export interface ListRecipientsOptions {
  status?: MarketingRecipientStatus
  page?: number
  pageSize?: number
}

export interface ListRecipientsResult {
  recipients: MarketingCampaignRecipientWithEngagement[]
  total: number
}

export async function listRecipients(
  campaignId: string,
  options: ListRecipientsOptions = {},
): Promise<ListRecipientsResult> {
  const supabase = createAdminClient()
  const campaign = await requireCampaign(campaignId)

  const page = Math.max(1, options.page ?? 1)
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE))
  const from = (page - 1) * pageSize

  let query = supabase
    .from('marketing_campaign_recipients')
    .select('*', { count: 'exact' })
    .eq('campaign_id', campaignId)

  if (options.status) query = query.eq('status', options.status)

  // `id` is the tiebreak, not decoration. Recipients are written by one `insert ... select`, so
  // every recipient of a campaign shares a single `created_at`. Ordering by that alone leaves the
  // database free to return tied rows in a different order per request, which on an offset-paged
  // list shows staff some people twice and never shows them others.
  const { data, error, count } = await query
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .range(from, from + pageSize - 1)

  if (error) throw new Error(error.message)

  const recipients = (data ?? []).map(mapMarketingCampaignRecipient)
  const engagement = await fetchEngagement(
    supabase,
    recipients
      .map((recipient) => recipient.emailMessageId)
      .filter((messageId): messageId is string => messageId != null),
  )

  // Classification needs the whole campaign, not one page: a scanner reveals itself by
  // sweeping unrelated links. The cleaned rows are then reduced to the recipients on screen.
  const links = await fetchCampaignLinks(supabase, campaignId)
  const clickRows = await fetchClicksForLinks(
    supabase,
    links.map((link) => link.id),
  )
  const classified = classifyMarketingClicks(
    clickRows,
    links.map((link) => link.id),
    { notBefore: campaign.scheduledFor },
  )
  const clicksByRecipient = summariseClicksByRecipient(classified.humanRows)

  return {
    recipients: recipients.map((recipient) => {
      const row = recipient.emailMessageId ? engagement.get(recipient.emailMessageId) : undefined
      const clicks = clicksByRecipient.get(recipient.id)

      return {
        ...recipient,
        engagement: row ? mapMarketingRecipientEngagement(row) : null,
        clickCount: clicks?.clickCount ?? 0,
        lastClickedAt: clicks?.lastClickedAt ?? null,
      }
    }),
    total: count ?? 0,
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getSettings(): Promise<MarketingSettings> {
  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('marketing_settings')
    .select('*')
    .eq('id', true)
    .maybeSingle()

  if (error) throw new Error(error.message)
  if (!data) throw new Error('Marketing settings row is missing')
  return mapMarketingSettings(data)
}

export interface MarketingSettingsPatch {
  sendsEnabled?: boolean
  sendWindowStartHour?: number
  sendWindowEndHour?: number
  sendDays?: number[]
  frequencyCapDays?: number
  batchSize?: number
}

/**
 * Applies a settings patch. Returns the settings as they were too, read once here, so the
 * caller can audit old and new values without a second read.
 */
export async function updateSettings(
  patch: MarketingSettingsPatch,
  userId: string,
): Promise<{ previous: MarketingSettings; settings: MarketingSettings }> {
  const supabase = createAdminClient()
  const existing = await getSettings()

  const startHour = patch.sendWindowStartHour ?? existing.sendWindowStartHour
  const endHour = patch.sendWindowEndHour ?? existing.sendWindowEndHour

  // Checked here as well as by the constraint so the person gets a sentence rather than a
  // raw constraint violation.
  if (endHour <= startHour) {
    throw new Error('The send window must end after it starts')
  }

  const payload: Record<string, unknown> = {
    updated_by: userId,
    updated_at: new Date().toISOString(),
  }

  if (patch.sendsEnabled !== undefined) payload.sends_enabled = patch.sendsEnabled
  if (patch.sendWindowStartHour !== undefined) payload.send_window_start_hour = startHour
  if (patch.sendWindowEndHour !== undefined) payload.send_window_end_hour = endHour
  if (patch.frequencyCapDays !== undefined) payload.frequency_cap_days = patch.frequencyCapDays
  if (patch.batchSize !== undefined) payload.batch_size = patch.batchSize

  if (patch.sendDays !== undefined) {
    const days = [...new Set(patch.sendDays)].sort((a, b) => a - b)
    if (days.length === 0) {
      throw new Error('At least one send day is needed, otherwise nothing will ever send')
    }
    if (days.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
      throw new Error('Send days must be ISO day numbers from 1 (Monday) to 7 (Sunday)')
    }
    payload.send_days = days
  }

  const { data, error } = await supabase
    .from('marketing_settings')
    .update(payload)
    .eq('id', true)
    .select('*')
    .maybeSingle()

  if (error) throw new Error(error.message)
  if (!data) throw new Error('Marketing settings row is missing')
  return { previous: existing, settings: mapMarketingSettings(data) }
}
