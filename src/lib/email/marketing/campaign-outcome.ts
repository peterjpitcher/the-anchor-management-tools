import { MARKETING_SKIP_REASONS } from '@/types/marketing'

/**
 * The explicit outcome of a campaign (Email 2027 brief, A04).
 *
 * A closed campaign used to show its status, `completed`, whatever happened: the Tinsel &
 * Tipples reminder of 13 November 2026 addressed 274 people, sent nobody (266 failed during the
 * 33-hour credential outage, six were capped, two had booked) and still read as completed. Every
 * campaign now gets one of these outcomes, with the counts behind it, and never an empty success:
 *
 *   - Completed as planned: everyone addressed was sent or skipped for a recorded reason.
 *   - All excluded: nobody was sent anything, and every row has a recorded skip reason (or
 *     nobody was eligible at all). Not a failure, but said plainly.
 *   - Held: rows are waiting on a person (needs review), the campaign is paused, or rows are
 *     still queued on a campaign that has closed.
 *   - Partial: some were sent, and some failed or need review.
 *   - Failed: nothing was sent and at least one row failed.
 *
 * It also reconciles the counts: addressed must equal sent + skipped + failed + needs review +
 * pending + sending, and every skip must carry a known reason. Anything left over is reported
 * as unassigned and raises the alert, rather than being absorbed into a total.
 *
 * Pure: it reads counts the statistics already hold, so it is unit-tested without a database.
 */

export type CampaignOutcomeKind =
  | 'not_started'
  | 'in_progress'
  | 'ongoing'
  | 'completed_as_planned'
  | 'all_excluded'
  | 'held'
  | 'partial'
  | 'failed'
  | 'cancelled'

export interface CampaignOutcomeInput {
  campaignStatus: 'draft' | 'scheduled' | 'sending' | 'paused' | 'completed' | 'cancelled'
  kind?: 'one_off' | 'lifecycle'
  recipients: number
  sent: number
  failed: number
  needsReview: number
  pending: number
  sendingNow: number
  skipped: number
  skippedByReason: Record<string, number>
  /**
   * The reach approved at scheduling, when one was recorded. An addressed count more than 20%
   * below it is flagged for review (a legitimate drop in availability or new objections is
   * still a drop someone should see).
   */
  approvedForecast?: number | null
}

export interface CampaignReconciliation {
  addressed: number
  /** sent + skipped + failed + needs review + pending + sending. */
  accounted: number
  /** addressed minus accounted. Non-zero means a row is in a state this report does not know. */
  unassigned: number
  /** Skips with no reason, or a reason this code does not recognise, by the raw key. */
  unknownSkipReasons: Record<string, number>
}

export interface CampaignOutcome {
  kind: CampaignOutcomeKind
  label: string
  /** One plain sentence with the counts, for staff. */
  summary: string
  tone: 'success' | 'info' | 'warning' | 'danger'
  alert: boolean
  alertReasons: string[]
  reconciliation: CampaignReconciliation
}

const LABELS: Record<CampaignOutcomeKind, string> = {
  not_started: 'Not sent yet',
  in_progress: 'Sending',
  ongoing: 'Running',
  completed_as_planned: 'Completed as planned',
  all_excluded: 'All excluded',
  held: 'Held',
  partial: 'Partial',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

const KNOWN_REASONS: ReadonlySet<string> = new Set(MARKETING_SKIP_REASONS)

/** A drop below the approved forecast larger than this is flagged for review. */
export const FORECAST_DROP_REVIEW_SHARE = 0.2

export function reconcileCampaignCounts(input: CampaignOutcomeInput): CampaignReconciliation {
  const accounted = input.sent + input.skipped + input.failed + input.needsReview + input.pending + input.sendingNow
  const unknownSkipReasons: Record<string, number> = {}
  let reasoned = 0
  for (const [reason, count] of Object.entries(input.skippedByReason)) {
    reasoned += count
    if (!KNOWN_REASONS.has(reason) && count > 0) unknownSkipReasons[reason] = count
  }
  // Skips the per-reason breakdown does not cover at all.
  if (input.skipped > reasoned) {
    unknownSkipReasons.unrecorded = (unknownSkipReasons.unrecorded ?? 0) + (input.skipped - reasoned)
  }
  return { addressed: input.recipients, accounted, unassigned: input.recipients - accounted, unknownSkipReasons }
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

function describeSkips(skippedByReason: Record<string, number>): string {
  const parts = Object.entries(skippedByReason)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, count]) => `${count} ${reason.replace(/_/g, ' ')}`)
  return parts.length ? ` (${parts.join(', ')})` : ''
}

export function deriveCampaignOutcome(input: CampaignOutcomeInput): CampaignOutcome {
  const reconciliation = reconcileCampaignCounts(input)
  const open = input.pending + input.sendingNow
  const alertReasons: string[] = []

  if (reconciliation.unassigned !== 0) {
    alertReasons.push(`${plural(Math.abs(reconciliation.unassigned), 'recipient row')} not accounted for by any status`)
  }
  const unknownSkips = Object.values(reconciliation.unknownSkipReasons).reduce((sum, count) => sum + count, 0)
  if (unknownSkips > 0) alertReasons.push(`${plural(unknownSkips, 'skip')} with no recognised reason`)

  let kind: CampaignOutcomeKind
  if (input.campaignStatus === 'draft' || input.campaignStatus === 'scheduled') {
    kind = 'not_started'
  } else if (input.campaignStatus === 'cancelled') {
    kind = 'cancelled'
  } else if (input.campaignStatus === 'paused') {
    kind = 'held'
  } else if (input.campaignStatus === 'sending' && open > 0) {
    kind = 'in_progress'
  } else if (input.campaignStatus === 'sending' && input.kind === 'lifecycle') {
    kind = 'ongoing'
  } else if (open > 0) {
    // Closed, but rows are still queued: a stale queue must be seen, never flushed later.
    kind = 'held'
    alertReasons.push(`${plural(open, 'recipient')} still queued on a closed campaign`)
  } else if (input.sent === 0 && input.failed > 0) {
    kind = 'failed'
  } else if (input.sent === 0 && input.needsReview > 0) {
    kind = 'held'
  } else if (input.sent === 0) {
    kind = 'all_excluded'
  } else if (input.failed > 0 || input.needsReview > 0) {
    kind = 'partial'
  } else {
    kind = 'completed_as_planned'
  }

  const settled = kind !== 'not_started' && kind !== 'in_progress'
  if (settled && input.failed > 0) alertReasons.push(`${plural(input.failed, 'send')} failed`)
  if (settled && kind !== 'cancelled' && input.sent === 0 && input.failed + input.needsReview + open > 0) {
    alertReasons.push('nothing was sent although people were expected to receive it')
  }
  if (
    settled &&
    typeof input.approvedForecast === 'number' &&
    input.approvedForecast > 0 &&
    input.recipients < input.approvedForecast * (1 - FORECAST_DROP_REVIEW_SHARE)
  ) {
    alertReasons.push(`addressed ${input.recipients} against an approved forecast of ${input.approvedForecast}`)
  }

  const tone: CampaignOutcome['tone'] =
    kind === 'failed' ? 'danger'
      : kind === 'completed_as_planned' && alertReasons.length === 0 ? 'success'
        : kind === 'not_started' || kind === 'in_progress' || kind === 'ongoing' || kind === 'cancelled'
          ? alertReasons.length ? 'warning' : 'info'
          : 'warning'

  const summary =
    `Addressed ${input.recipients}: ${input.sent} sent, ${input.skipped} skipped${describeSkips(input.skippedByReason)}, ` +
    `${input.failed} failed, ${input.needsReview} need review, ${open} still queued` +
    (reconciliation.unassigned !== 0 ? `, ${reconciliation.unassigned} unassigned` : '') +
    '.'

  return {
    kind,
    label: LABELS[kind],
    summary,
    tone,
    alert: alertReasons.length > 0,
    alertReasons,
    reconciliation,
  }
}
