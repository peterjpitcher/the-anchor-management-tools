/**
 * The B2B marketing sender.
 *
 * This is the only place in the app that puts marketing email on the wire, and it has three
 * jobs it must never get wrong: never send twice, never send to someone who has opted out,
 * and never send while the kill switch is off.
 *
 * Almost none of that safety lives here. The database owns it, because the checks and the
 * state change have to happen in one transaction under a lock:
 *
 *   * `claim_marketing_recipients` checks the kill switch, the send window, eligibility,
 *     unsubscribes, do-not-contact and the frequency cap under a CONTACT-row lock, marks
 *     its own skips, and hands back only rows it has already moved to 'sending' with a
 *     lease. A row this route never sees is a row it can never send to.
 *   * `finalise_marketing_send` and `release_marketing_claim` move the recipient, the
 *     contact and the reservation together, so a crash cannot leave a half-finished send.
 *
 * What this route adds is the provider call and the honest reporting of what came back.
 * Every decision below is biased the same way: when we cannot prove an email was NOT sent,
 * we do not send it again, we park it for a human.
 */

import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'

import { authorizeCronRequest } from '@/lib/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { sendEmail } from '@/lib/email/emailService'
import { isProviderCredentialFailure } from '@/lib/email/provider-credential-failure'
import { currentEmailSuspensionReason, EMAIL_SUSPENSION_SWITCHES } from '@/lib/email/suspension'
import {
  getOrCreateContactUnsubscribeUrl,
  getOrCreateUnsubscribeUrl,
} from '@/lib/email/unsubscribe'
import type { EmailSuppressionStatus } from '@/lib/email/logging'
import {
  getMarketingConfig,
  isMarketingHardDisabled,
  MARKETING_UTM_MEDIUM,
  MARKETING_UTM_SOURCE,
} from '@/lib/email/marketing/config'
import { marketingContentSchema, type MarketingContent } from '@/lib/email/marketing/registry'
import { prepareCampaign, renderMarketingEmail, type PreparedCampaign } from '@/lib/email/marketing/render'
import {
  readSuppressionStatuses,
  readUnsubscribeUrls,
  unsubscribeUrlKey,
} from '@/lib/email/marketing/batch-lookups'
import { bookingPartySize, mergeCampaignContent, MergeError } from '@/lib/email/marketing/merge'
import { voucherQrUrl, withVoucherExtras } from '@/lib/email/marketing/voucher-extras'
import { getAppUrl } from '@/lib/env'
import {
  cancelVoucherIfRecipientFailed,
  evaluateLifecycleGate,
  isLifecycleCampaignDue,
  prepareLifecycleRecipient,
  type LifecycleGate,
  type LifecycleScheduleRow,
} from '@/lib/email/marketing/lifecycle-send'
import { reportCronFailure, reportCronFailureThrottled } from '@/lib/cron/alerting'
// Lives outside this file because a Next.js route may only export its route handlers and
// config; exporting the classifier from here fails the production build.
import { classifySendFailure, type FailureClass } from '@/lib/email/marketing/send-failures'

export const runtime = 'nodejs'
export const maxDuration = 60
export const dynamic = 'force-dynamic'

/**
 * Stop starting new work at 45 seconds against a 60 second function limit.
 *
 * The gap is not padding for its own sake. A send that is in flight when the platform kills
 * the function is the single worst outcome this route can produce: the provider may well
 * have accepted it while nothing local recorded that it did, which leaves a row that only a
 * human can safely resolve. Fifteen seconds is enough for the slowest realistic provider
 * call plus the release calls for whatever is still claimed.
 */
const RUN_DEADLINE_MS = 45_000

/** Standard backoff for a failure we expect to clear on its own. */
const RETRY_BACKOFF_SECONDS = 300

const DEFAULT_BATCH_SIZE = 25
const MIN_BATCH_SIZE = 1
/**
 * The claim RPC accepts up to 200, but a batch is claimed (leased) as a whole and anything not
 * reached by the deadline has to be handed back, so a smaller batch keeps that hand-back short.
 */
const MAX_BATCH_SIZE = 50

/**
 * Sends in flight at once. Resend allows 10 requests a second across the whole account, which
 * other apps share, so concurrency is capped here and send starts are spaced below.
 */
const SEND_CONCURRENCY = 4
/** At most five send starts a second from this run: half the account's shared limit. */
const MIN_SEND_INTERVAL_MS = 200


interface ClaimedRecipient {
  id: string
  campaign_id: string
  contact_id: string | null
  customer_id: string | null
  email: string
  merge_fields?: unknown
}

interface LoadedCampaign {
  id: string
  subject: string
  content: MarketingContent
  linkMap: Record<string, string>
  utmCampaign: string
  kind: 'one_off' | 'lifecycle'
  /** The recipient-independent render of a one-off campaign, built on first use and reused. */
  prepared?: PreparedCampaign
}

type CampaignLoad =
  | { ok: true; campaign: LoadedCampaign }
  | { ok: false; failureClass: FailureClass; error: string }


function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'Unknown error'
}

async function readBatchSize(supabase: SupabaseClient<any, 'public', any>): Promise<number> {
  const { data, error } = await supabase
    .from('marketing_settings')
    .select('batch_size')
    .limit(1)
    .maybeSingle()

  if (error) {
    logger.error('Marketing cron could not read batch size, using the default', {
      error: new Error(error.message),
    })
    return DEFAULT_BATCH_SIZE
  }

  const configured = Number((data as { batch_size?: number } | null)?.batch_size)
  if (!Number.isFinite(configured)) return DEFAULT_BATCH_SIZE
  return Math.min(MAX_BATCH_SIZE, Math.max(MIN_BATCH_SIZE, Math.trunc(configured)))
}

async function loadCampaign(
  supabase: SupabaseClient<any, 'public', any>,
  campaignId: string
): Promise<CampaignLoad> {
  const { data, error } = await supabase
    .from('marketing_campaigns')
    .select('id, subject, content, link_map, utm_campaign, kind')
    .eq('id', campaignId)
    .maybeSingle()

  if (error) {
    return { ok: false, failureClass: 'retryable', error: `Campaign lookup failed: ${error.message}` }
  }
  if (!data) {
    return { ok: false, failureClass: 'terminal', error: 'Campaign no longer exists' }
  }

  const row = data as {
    id: string
    subject: string
    content: unknown
    link_map: unknown
    utm_campaign: string | null
    kind: string | null
  }

  // Re-validated here even though it was validated when the campaign was written. A deploy
  // between those two moments can change what the renderer accepts, and finding that out
  // mid-send is exactly what this catches.
  const parsed = marketingContentSchema.safeParse(row.content)
  if (!parsed.success) {
    const issue = parsed.error.errors[0]
    const path = issue?.path?.length ? `${issue.path.join('.')}: ` : ''
    return {
      ok: false,
      failureClass: 'terminal',
      error: `Campaign content is invalid: ${path}${issue?.message ?? 'unknown problem'}`,
    }
  }

  return {
    ok: true,
    campaign: {
      id: row.id,
      subject: row.subject,
      content: parsed.data,
      linkMap: (row.link_map as Record<string, string> | null) ?? {},
      utmCampaign: row.utm_campaign ?? row.id,
      kind: row.kind === 'lifecycle' ? 'lifecycle' : 'one_off',
    },
  }
}

/**
 * Tag the recipient's durable unsubscribe URL with this campaign's recipient row.
 *
 * The token itself identifies the person and never changes, so the extra parameter is the
 * only way the unsubscribe route can tell WHICH email drove the opt-out. Built with URL so
 * it composes with the existing `?t=` parameter instead of guessing at separators.
 */
function withRecipientAttribution(unsubscribeUrl: string, recipientId: string): string {
  try {
    const url = new URL(unsubscribeUrl)
    url.searchParams.set('c', recipientId)
    return url.toString()
  } catch {
    // A URL we cannot parse is still a working link, so send it as it is rather than lose
    // the opt-out over an attribution nicety.
    return unsubscribeUrl
  }
}

async function releaseClaim(
  supabase: SupabaseClient<any, 'public', any>,
  recipientId: string,
  failureClass: FailureClass,
  error: string,
  backoffSeconds: number,
  /** Whether the row may hold a return-visit voucher: true unless its campaign is known to be one-off. */
  mayHoldVoucher: boolean = true
): Promise<void> {
  const { error: rpcError } = await supabase.rpc('release_marketing_claim', {
    p_recipient_id: recipientId,
    p_failure_class: failureClass,
    p_error: error.slice(0, 2000),
    p_backoff_seconds: backoffSeconds,
  })

  if (rpcError) {
    // The lease expiry in `recover_stale_marketing_claims` is the backstop for this, so the
    // row is not lost; it just takes ten minutes longer to come back.
    logger.error('Marketing cron could not release a claimed recipient', {
      error: new Error(rpcError.message),
      metadata: { recipientId, failureClass },
    })
    return
  }

  // A return-visit row that has now failed for good gives its voucher back. A one-off campaign
  // never issues one, so its rows skip the read.
  if (mayHoldVoucher) {
    await cancelVoucherIfRecipientFailed(supabase, recipientId)
  }
}

/**
 * Hand claimed recipients back without spending the attempt the claim counted.
 *
 * For recipients nothing was sent to through no fault of theirs: the provider is refusing our
 * key, or the run ran out of time before reaching them. Released the ordinary way, each run
 * would use up one of a recipient's three attempts, and a recipient out of attempts is failed
 * for good: that is how the whole Tinsel & Tipples reminder was lost on 13 November 2026 while
 * the key was invalid.
 *
 * One `hold_marketing_claims` call gives every row its attempt back and releases it in a
 * single statement. Until that migration is applied the call fails, and the rows go back one
 * at a time the old way (read, guarded write, release), so the attempt is never spent.
 */
async function holdClaims(
  supabase: SupabaseClient<any, 'public', any>,
  recipientIds: string[],
  error: string,
  backoffSeconds: number,
  mayHoldVoucher: (recipientId: string) => boolean
): Promise<void> {
  if (recipientIds.length === 0) return

  const { data, error: rpcError } = await supabase.rpc('hold_marketing_claims', {
    p_recipient_ids: recipientIds,
    p_error: error.slice(0, 2000),
    p_backoff_seconds: backoffSeconds,
  })

  if (!rpcError) {
    // Only a row that was already past its attempts can end up failed; give its voucher back.
    for (const row of (data ?? []) as Array<{ recipient_id: string; status: string }>) {
      if (row.status === 'failed' && mayHoldVoucher(row.recipient_id)) {
        await cancelVoucherIfRecipientFailed(supabase, row.recipient_id)
      }
    }
    return
  }

  logger.error('Marketing cron could not hold claimed recipients in one call, holding them one at a time', {
    error: new Error(rpcError.message),
    metadata: { count: recipientIds.length },
  })
  for (const recipientId of recipientIds) {
    await holdClaimOneByOne(supabase, recipientId, error, backoffSeconds, mayHoldVoucher(recipientId))
  }
}

/** The per-row fallback for `holdClaims`. The count is written back guarded on the value read. */
async function holdClaimOneByOne(
  supabase: SupabaseClient<any, 'public', any>,
  recipientId: string,
  error: string,
  backoffSeconds: number,
  mayHoldVoucher: boolean
): Promise<void> {
  const { data, error: readError } = await supabase
    .from('marketing_campaign_recipients')
    .select('attempt_count')
    .eq('id', recipientId)
    .maybeSingle()
  const attempts = Number((data as { attempt_count?: number } | null)?.attempt_count ?? 0)
  if (!readError && attempts > 0) {
    const { error: writeError } = await supabase
      .from('marketing_campaign_recipients')
      .update({ attempt_count: attempts - 1 })
      .eq('id', recipientId)
      .eq('attempt_count', attempts)
    if (writeError) {
      logger.error('Marketing cron could not give a held recipient its attempt back', {
        error: new Error(writeError.message),
        metadata: { recipientId },
      })
    }
  }
  await releaseClaim(supabase, recipientId, 'retryable', error, backoffSeconds, mayHoldVoucher)
}

async function finaliseSend(
  supabase: SupabaseClient<any, 'public', any>,
  recipientId: string,
  emailMessageId: string | null,
  providerMessageId: string | null,
  needsReview: boolean
): Promise<void> {
  const { error } = await supabase.rpc('finalise_marketing_send', {
    p_recipient_id: recipientId,
    p_email_message_id: emailMessageId,
    p_provider_message_id: providerMessageId,
    p_needs_review: needsReview,
  })

  if (error) {
    // Serious: the email is gone but the row still says 'sending'. Logged loudly because the
    // lease recovery will see a row with an email_messages link and close it as sent, which
    // is right, but only if that link was written.
    logger.error('Marketing cron sent an email but could not finalise the recipient row', {
      error: new Error(error.message),
      metadata: { recipientId, emailMessageId, providerMessageId, needsReview },
    })
  }
}

async function handle(request: NextRequest) {
  const startedAt = Date.now()
  const runStartedIso = new Date(startedAt).toISOString()
  const elapsed = () => Date.now() - startedAt

  const auth = authorizeCronRequest(request)
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 })
  }

  // 1. Configuration guard.
  //
  // Answered 200, not 500, on purpose. An environment where marketing was never configured
  // is not a failure, and returning 500 every five minutes would bury real cron alerts under
  // noise until somebody muted the lot.
  if (isMarketingHardDisabled()) {
    console.warn('[marketing-campaigns] MARKETING_SEND_ENABLED=false, sending is hard disabled')
    return NextResponse.json({ skipped: 'not_configured', missing: ['MARKETING_SEND_ENABLED=false'] })
  }

  // An emergency email kill switch holds the whole queue. Claiming recipients only for
  // sendEmail to refuse them would spend their attempts, and a recipient whose attempts run
  // out is marked failed, so a suspension of more than a few runs would drop them for good.
  const emailSuspension = currentEmailSuspensionReason()
  if (emailSuspension) {
    const suspensionSwitch = EMAIL_SUSPENSION_SWITCHES[emailSuspension]
    console.warn(`[marketing-campaigns] ${suspensionSwitch} is on, the queue is held until it is cleared`)
    return NextResponse.json({ skipped: 'email_suspended', switch: suspensionSwitch })
  }

  const config = getMarketingConfig()
  if (!config.ok) {
    // console.warn rather than logger.warn: the project logger drops warnings outside
    // development, and this needs to be visible in the production cron log.
    console.warn(`[marketing-campaigns] not configured, missing: ${config.missing.join(', ')}`)
    return NextResponse.json({ skipped: 'not_configured', missing: config.missing })
  }

  const supabase = createAdminClient()

  const result = {
    recovered: 0,
    quarantined: 0,
    promoted: 0,
    claimed: 0,
    sent: 0,
    needsReview: 0,
    skipped: 0,
    failed: 0,
    deferred: 0,
    completed: 0,
    vouchersIssued: 0,
    closureSkipped: 0,
    held: 0,
  }

  // 2. Recover leases left behind by a run that died mid-batch.
  const { data: recovery, error: recoveryError } = await supabase.rpc('recover_stale_marketing_claims')
  if (recoveryError) {
    logger.error('Marketing cron could not recover stale claims', {
      error: new Error(recoveryError.message),
    })
  } else {
    const row = Array.isArray(recovery) ? recovery[0] : recovery
    result.recovered = Number((row as { recovered?: number } | null)?.recovered ?? 0)
    result.quarantined = Number((row as { quarantined?: number } | null)?.quarantined ?? 0)
  }

  // 3. Promote anything due. The RPC checks the send window and snapshots the audience in
  // one transaction, so there is nothing to check here first, except the venue closure gate
  // for return-visit campaigns: a voucher for food is no use while the kitchen is shut, so
  // a long closure (or hours we cannot read) holds them for the day.
  //
  // The gate reads 30 days of hours, so it is only worked out when this run can use it: a
  // return-visit campaign is due for promotion now, or a return-visit row is claimed below.
  /** The gate once worked out; a holder because it is set inside a closure. */
  const gateState: { gate: LifecycleGate | null } = { gate: null }
  let lifecycleGatePromise: Promise<LifecycleGate> | null = null
  const getLifecycleGate = (): Promise<LifecycleGate> => {
    lifecycleGatePromise ??= (async () => {
      const gate = await evaluateLifecycleGate(supabase)
      if (gate.error) {
        logger.error('Marketing cron could not read the venue hours, return-visit emails are held', {
          error: new Error(gate.error),
        })
        // Throttled: this run happens every five minutes, and one email an hour is plenty to
        // tell somebody the hours cannot be read.
        await reportCronFailureThrottled(supabase, 'marketing-campaigns', new Error(gate.error), {
          stage: 'return_visit_closure_gate',
          everyHours: 1,
          context: { effect: 'Return-visit emails are held until the hours can be read' },
        })
      } else if (!gate.open) {
        console.warn(
          `[marketing-campaigns] kitchen closed or hours unknown on ${gate.closedDays} of the next 30 days, return-visit emails are held`,
        )
      }
      gateState.gate = gate
      return gate
    })()
    return lifecycleGatePromise
  }

  let includeLifecycle = false
  const { data: lifecycleCampaigns, error: lifecycleLookupError } = await supabase
    .from('marketing_campaigns')
    .select('send_days, promote_at_local, last_promoted_on')
    .eq('kind', 'lifecycle')
    .eq('status', 'sending')
  if (lifecycleLookupError) {
    // Cannot tell, so behave as before: work out the gate and let the RPC decide.
    includeLifecycle = (await getLifecycleGate()).open
  } else if (
    Array.isArray(lifecycleCampaigns) &&
    (lifecycleCampaigns as LifecycleScheduleRow[]).some((row) => isLifecycleCampaignDue(row))
  ) {
    includeLifecycle = (await getLifecycleGate()).open
  }

  const { data: promoted, error: promoteError } = await supabase.rpc('promote_due_marketing_campaigns', {
    p_include_lifecycle: includeLifecycle,
  })
  if (promoteError) {
    logger.error('Marketing cron could not promote due campaigns', {
      error: new Error(promoteError.message),
    })
  } else {
    result.promoted = Array.isArray(promoted) ? promoted.length : 0
  }

  // 4. Claim and send.
  const batchSize = await readBatchSize(supabase)
  /** Promises, so two workers reaching the same campaign share one lookup. */
  const campaignCache = new Map<string, Promise<CampaignLoad>>()
  let claimError: string | null = null
  let deadlineReached = false
  /** Set when the provider refused our credentials: the reason, and the run stops. */
  let providerHold: string | null = null
  /** When the next send may start, spacing starts to stay under the provider's rate limit. */
  let nextSendAt = 0

  const loadCampaignCached = (campaignId: string): Promise<CampaignLoad> => {
    let pending = campaignCache.get(campaignId)
    if (!pending) {
      pending = loadCampaign(supabase, campaignId).then((load) => {
        // Only settled outcomes are cached. A transient lookup failure must not poison the
        // rest of the run.
        if (!load.ok && load.failureClass !== 'terminal') campaignCache.delete(campaignId)
        return load
      })
      campaignCache.set(campaignId, pending)
    }
    return pending
  }

  /** Whether a claimed row may carry a return-visit voucher, judged from its campaign. */
  const campaignKinds = new Map<string, LoadedCampaign['kind']>()
  const rowCampaign = new Map<string, string>()
  const mayHoldVoucher = (recipientId: string): boolean => {
    const campaignId = rowCampaign.get(recipientId)
    const kind = campaignId ? campaignKinds.get(campaignId) : undefined
    return kind !== 'one_off'
  }

  const waitForSendSlot = async (): Promise<void> => {
    const now = Date.now()
    const startAt = Math.max(now, nextSendAt)
    nextSendAt = startAt + MIN_SEND_INTERVAL_MS
    if (startAt > now) await new Promise((resolve) => setTimeout(resolve, startAt - now))
  }

  interface BatchLookups {
    unsubscribeUrls: Map<string, string>
    suppression: (email: string) => EmailSuppressionStatus
  }

  /**
   * One claimed recipient, start to finish. Returns 'held' when the provider refused our
   * credentials: that recipient is handed back by the caller with the rest of the batch.
   */
  const processRecipient = async (row: ClaimedRecipient, lookups: BatchLookups): Promise<'done' | 'held'> => {
    try {
      // 4b. Campaign, cached because a batch is usually all one campaign.
      const load = await loadCampaignCached(row.campaign_id)

      if (!load.ok) {
        await releaseClaim(
          supabase,
          row.id,
          load.failureClass,
          load.error,
          load.failureClass === 'retryable' ? RETRY_BACKOFF_SECONDS : 0
        )
        result.failed++
        return 'done'
      }

      const campaign = load.campaign
      campaignKinds.set(campaign.id, campaign.kind)
      const isLifecycle = campaign.kind === 'lifecycle'

      // 4c. No working opt-out, no send. The soft opt-in basis the whole programme stands
      // on holds only while every message carries one, so this is a hard stop rather than
      // a degraded send.
      // A recipient is one population or the other, enforced by a CHECK constraint. Each
      // has its own durable unsubscribe token, so the guest path uses the customer token
      // that already existed for booking confirmations rather than minting a second one.
      const subjectId = row.customer_id ?? row.contact_id
      if (!subjectId) {
        await releaseClaim(supabase, row.id, 'terminal', 'Recipient has neither a contact nor a customer', 0, isLifecycle)
        result.failed++
        return 'done'
      }

      // Read for the whole batch up front; only a recipient with no token yet mints one here.
      const urlKey = unsubscribeUrlKey(row)
      const baseUnsubscribeUrl =
        (urlKey ? lookups.unsubscribeUrls.get(urlKey) : undefined) ??
        (row.customer_id
          ? await getOrCreateUnsubscribeUrl(supabase, row.customer_id)
          : await getOrCreateContactUnsubscribeUrl(supabase, row.contact_id as string))
      if (!baseUnsubscribeUrl) {
        await releaseClaim(
          supabase,
          row.id,
          'retryable',
          'No unsubscribe URL could be issued for this contact',
          RETRY_BACKOFF_SECONDS,
          isLifecycle
        )
        result.failed++
        return 'done'
      }

      // 4d. Attribute a resulting opt-out to this exact send.
      const unsubscribeUrl = withRecipientAttribution(baseUnsubscribeUrl, row.id)

      // 4e. A return-visit row gets its voucher now, after every check that could refuse the
      // send (kill switches, opt-out link), so a voucher is only issued for an email that is
      // about to go. A retry finds the voucher the first attempt issued.
      let content = campaign.content
      let partySize: number | null = null
      if (isLifecycle) {
        const prepared = await prepareLifecycleRecipient(supabase, row, await getLifecycleGate())
        if (prepared.kind === 'skipped') {
          result.closureSkipped++
          return 'done'
        }
        if (prepared.kind === 'release') {
          await releaseClaim(
            supabase,
            row.id,
            prepared.failureClass,
            prepared.error,
            prepared.failureClass === 'retryable' ? RETRY_BACKOFF_SECONDS : 0
          )
          result.failed++
          return 'done'
        }
        result.vouchersIssued++

        try {
          content = withVoucherExtras(mergeCampaignContent(campaign.content, prepared.fields), {
            qrUrl: voucherQrUrl(getAppUrl(), prepared.qrCode),
            rulesText: prepared.rulesText,
          })
        } catch (mergeError) {
          // A missing or broken value is a fault in the row, not the moment.
          const message = mergeError instanceof MergeError ? mergeError.message : errorMessage(mergeError)
          await releaseClaim(supabase, row.id, 'terminal', `Merge failed: ${message}`, 0)
          result.failed++
          return 'done'
        }
        partySize = bookingPartySize(prepared.fields)
      }

      // 4f. Render. A throw here is a fault in the stored content or an oversized email,
      // and neither fixes itself on a retry. A one-off campaign is the same document for
      // everyone, so its blocks are rendered once and only the per-recipient parts change.
      let rendered
      try {
        const prepared = isLifecycle ? undefined : (campaign.prepared ??= prepareCampaign(campaign.content))
        rendered = renderMarketingEmail(
          content,
          {
            unsubscribeUrl,
            linkMap: campaign.linkMap,
            // One short link serves the whole audience, so this parameter is the only thing
            // that tells a click apart from every other recipient's.
            recipientRef: row.id,
            bookingPartySize: partySize,
            utm: {
              source: MARKETING_UTM_SOURCE,
              medium: MARKETING_UTM_MEDIUM,
              campaign: campaign.utmCampaign,
            },
          },
          prepared
        )
      } catch (renderError) {
        await releaseClaim(supabase, row.id, 'terminal', `Render failed: ${errorMessage(renderError)}`, 0, isLifecycle)
        result.failed++
        return 'done'
      }

      // The provider refused our key on another worker while this one was getting ready.
      if (providerHold) return 'held'

      // 4g. The provider call. Resend only: the idempotency key is what makes a retry safe,
      // and Graph has no equivalent.
      await waitForSendSlot()
      const sendResult = await sendEmail({
        to: row.email,
        subject: campaign.subject,
        html: rendered.html,
        text: rendered.text,
        provider: 'resend',
        from: config.from,
        replyTo: config.replyTo,
        suppressionMode: 'fail_closed',
        // Read for the whole batch in one query. 'unavailable' still refuses the send.
        suppressionStatus: lookups.suppression(row.email),
        // A return-visit guest can be picked by the same campaign again a year later, so
        // their key carries the row; a retry of the same row reuses it.
        idempotencyKey: isLifecycle
          ? `marketing:${row.campaign_id}:${subjectId}:${row.id}`
          : `marketing:${row.campaign_id}:${subjectId}`,
        commType: 'marketing_campaign',
        businessContactId: row.contact_id,
        customerId: row.customer_id,
        marketingCampaignId: row.campaign_id,
        marketingRecipientId: row.id,
        unsubscribeUrl,
        metadata: { campaign_id: row.campaign_id, recipient_id: row.id },
      })

      const providerMessageId = sendResult.messageId ?? null

      // 4h. Outcomes.
      if (sendResult.success) {
        if (typeof sendResult.emailMessageId === 'string') {
          await finaliseSend(supabase, row.id, sendResult.emailMessageId, providerMessageId, false)
          result.sent++
          return 'done'
        }

        // THE EMAIL WENT OUT. Only the local log row failed to write.
        //
        // This must never be retried. The recipient has the email in their inbox; a second
        // attempt outside the provider's idempotency retention would put a second copy
        // there, and a duplicate marketing email is precisely the complaint that costs the
        // venue its sending reputation. Parked as needs_review so a human reconciles it
        // against the provider dashboard instead.
        await finaliseSend(supabase, row.id, null, providerMessageId, true)
        result.needsReview++
        logger.error('Marketing email sent but the local log row was not written', {
          metadata: { recipientId: row.id, campaignId: row.campaign_id, providerMessageId },
        })
        return 'done'
      }

      // The suppression list could not be read, so nothing was attempted. Mailing an
      // address that has bounced or complained is worse than mailing it late, which is why
      // marketing fails closed here where transactional mail would send anyway.
      if (sendResult.suppressionCheckUnavailable) {
        await releaseClaim(
          supabase,
          row.id,
          'retryable',
          sendResult.error || 'Suppression list could not be checked',
          RETRY_BACKOFF_SECONDS,
          isLifecycle
        )
        result.skipped++
        return 'done'
      }

      // The same sent-but-unlogged hazard as above, reached by a different branch inside
      // sendEmail: the provider handed back an id, then the logging write threw. The email
      // exists, so this is parked rather than retried for exactly the same reason.
      if (providerMessageId) {
        await finaliseSend(supabase, row.id, null, providerMessageId, true)
        result.needsReview++
        logger.error('Marketing email accepted by the provider but reported as failed', {
          metadata: {
            recipientId: row.id,
            campaignId: row.campaign_id,
            providerMessageId,
            error: sendResult.error,
          },
        })
        return 'done'
      }

      // The provider is refusing our own credentials, so every send in the queue would fail
      // the same way. This recipient and the rest of the batch go back with their attempt
      // returned, and the run stops: the queue is held, as it is for a kill switch, until
      // the key works again.
      if (isProviderCredentialFailure(sendResult)) {
        providerHold ??= sendResult.error || 'The email provider refused our credentials'
        return 'held'
      }

      const message = sendResult.error || 'Unknown send failure'
      const failureClass = classifySendFailure(message, sendResult.code)
      await releaseClaim(
        supabase,
        row.id,
        failureClass,
        message,
        failureClass === 'retryable' ? RETRY_BACKOFF_SECONDS : 0,
        isLifecycle
      )
      result.failed++
      return 'done'
    } catch (unexpected) {
      // One malformed row must not abort the batch. Released as retryable because an
      // unexpected throw is, by definition, not proof that anything was sent, and the
      // attempt counter caps how often this can repeat.
      const message = errorMessage(unexpected)
      logger.error('Marketing cron failed while processing a recipient', {
        error: unexpected instanceof Error ? unexpected : new Error(message),
        metadata: { recipientId: row.id, campaignId: row.campaign_id },
      })
      await releaseClaim(supabase, row.id, 'retryable', message, RETRY_BACKOFF_SECONDS, mayHoldVoucher(row.id))
      result.failed++
      return 'done'
    }
  }

  while (!deadlineReached && !providerHold) {
    if (elapsed() > RUN_DEADLINE_MS) {
      deadlineReached = true
      break
    }

    const { data: claimedRows, error: claimRpcError } = await supabase.rpc('claim_marketing_recipients', {
      p_batch: batchSize,
    })

    if (claimRpcError) {
      claimError = claimRpcError.message
      logger.error('Marketing cron could not claim recipients', {
        error: new Error(claimRpcError.message),
      })
      break
    }

    // A short batch is NOT an empty queue: the claim looks at a limited window of candidates
    // and silently passes over contacts another run holds, so only an empty claim means there
    // is nothing more to send right now.
    const batch = (claimedRows ?? []) as ClaimedRecipient[]
    if (batch.length === 0) break
    result.claimed += batch.length
    for (const row of batch) rowCampaign.set(row.id, row.campaign_id)

    // Per-batch reads, rather than two round trips per recipient.
    const [unsubscribeUrls, suppression] = await Promise.all([
      readUnsubscribeUrls(supabase, batch),
      readSuppressionStatuses(supabase, batch.map((row) => row.email)),
    ])
    const lookups: BatchLookups = { unsubscribeUrls, suppression }

    const queue = [...batch]
    const deadlineHeld: string[] = []
    const providerHeld: string[] = []

    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        // 4a. Deadline budget, and a provider hold. Everything not yet started is handed back
        // with its attempt returned: fourteen recipients were failed for good on 13 November
        // 2026 by running out of attempts here. Deadline rows get a zero backoff so the next
        // run picks them up immediately rather than waiting out the lease.
        if (providerHold) {
          providerHeld.push(...queue.splice(0).map((row) => row.id))
          return
        }
        if (elapsed() > RUN_DEADLINE_MS) {
          deadlineReached = true
          deadlineHeld.push(...queue.splice(0).map((row) => row.id))
          return
        }

        const row = queue.shift() as ClaimedRecipient
        const outcome = await processRecipient(row, lookups)
        if (outcome === 'held') providerHeld.push(row.id)
      }
    }

    await Promise.all(Array.from({ length: Math.min(SEND_CONCURRENCY, batch.length) }, () => worker()))

    if (deadlineHeld.length > 0) {
      await holdClaims(supabase, deadlineHeld, 'Run deadline reached', 0, mayHoldVoucher)
      result.deferred += deadlineHeld.length
    }
    if (providerHeld.length > 0) {
      await holdClaims(supabase, providerHeld, providerHold ?? 'The email provider refused our credentials', RETRY_BACKOFF_SECONDS, mayHoldVoucher)
      result.held += providerHeld.length
    }
  }

  // Skips are marked inside the claim RPC and never surface in its result, so they are
  // counted afterwards. Observability only, and approximate: it compares against this
  // process's clock rather than the database's.
  const { count: skippedCount, error: skippedError } = await supabase
    .from('marketing_campaign_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'skipped')
    .gte('updated_at', runStartedIso)

  if (!skippedError && typeof skippedCount === 'number') {
    result.skipped += skippedCount
  }

  // 5. Close out campaigns with nothing left in flight.
  const { data: completed, error: completeError } = await supabase.rpc(
    'complete_finished_marketing_campaigns'
  )
  if (completeError) {
    logger.error('Marketing cron could not complete finished campaigns', {
      error: new Error(completeError.message),
    })
  } else {
    result.completed = Number(completed ?? 0)
  }

  const body = {
    ...result,
    // Null when no return-visit work came up this run, so the hours were never read.
    lifecycleGate: gateState.gate ? { open: gateState.gate.open, closedDays: gateState.gate.closedDays } : null,
    elapsedMs: elapsed(),
  }

  // The queue is held and nobody has been emailed. The alert email will fail for the same
  // reason, and that failure is what texts the operations mobile (see raiseEmailFault).
  if (providerHold) {
    await reportCronFailure('marketing-campaigns', new Error(providerHold), {
      stage: 'send',
      effect: 'The marketing queue is held until the email provider accepts our key. No recipient has lost an attempt.',
      held: result.held,
    })
    return NextResponse.json({ ...body, held: 'provider_credentials', error: providerHold }, { status: 503 })
  }

  // A failing claim RPC means the queue itself is broken, which is worth a cron alert. The
  // counters still go out so a partially successful run is not lost in the noise.
  if (claimError) {
    return NextResponse.json({ ...body, error: `Claim failed: ${claimError}` }, { status: 500 })
  }

  return NextResponse.json(body)
}

export async function GET(request: NextRequest) {
  return handle(request)
}

export async function POST(request: NextRequest) {
  return handle(request)
}
