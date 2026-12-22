import { notFound, redirect } from 'next/navigation'
import { Suspense } from 'react'

import { checkUserPermission } from '@/app/actions/rbac'
import {
  getMarketingCampaign,
  getMarketingCampaignAudienceDrift,
  getMarketingCampaignLinkPerformance,
  getMarketingCampaignStats,
  getMarketingLifecycleStats,
  listMarketingCampaignRecipients,
} from '@/app/actions/marketing-campaigns'
import { Alert, PageLayout } from '@/ds'

import { MARKETING_BACK } from '../../_shared/nav'
import { CampaignHeaderActions, CampaignLifecyclePanel } from './CampaignActions'
import {
  CampaignPreview,
  CampaignRecipients,
  CampaignResults,
  CampaignSummaryCard,
  CardFallback,
} from './CampaignSections'

export const dynamic = 'force-dynamic'

const RECIPIENTS_PAGE_SIZE = 50

/** Campaign ids are UUIDs. Anything else cannot be a campaign, so it is a 404 without a query. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type SearchParams = Record<string, string | string[] | undefined>

function firstValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? ''
  return value ?? ''
}

export default async function MarketingCampaignDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<SearchParams>
}) {
  const [{ id }, query] = await Promise.all([params, searchParams])
  const pageNumber = Number.parseInt(firstValue(query.page), 10)
  const page = Number.isFinite(pageNumber) && pageNumber > 0 ? pageNumber : 1
  const validId = UUID_PATTERN.test(id)

  // The slow reads start now and stream into their own Suspense boundaries below. Each action
  // authorises itself (marketing view), so starting them before the page's own check exposes
  // nothing: their results only render once the check has passed.
  const statsPromise = validId ? getMarketingCampaignStats(id) : null
  const linksPromise = validId ? getMarketingCampaignLinkPerformance(id) : null
  const recipientsPromise = validId
    ? listMarketingCampaignRecipients(id, { page, pageSize: RECIPIENTS_PAGE_SIZE })
    : null

  const [canView, canSend, campaignResult] = await Promise.all([
    checkUserPermission('marketing', 'view'),
    checkUserPermission('marketing', 'send'),
    validId ? getMarketingCampaign(id) : Promise.resolve(null),
  ])
  if (!canView) redirect('/unauthorized')
  if (!campaignResult || !statsPromise || !linksPromise || !recipientsPromise) notFound()
  // `getMarketingCampaign` reports a missing row with this exact message.
  if (campaignResult.error === 'Campaign not found') notFound()

  if (campaignResult.error || !campaignResult.data) {
    return (
      <PageLayout title="Campaign" backButton={MARKETING_BACK}>
        <Alert tone="danger" title="Could not load this campaign">
          {campaignResult.error ?? 'Something went wrong. Refresh to try again.'}
        </Alert>
      </PageLayout>
    )
  }

  const campaign = campaignResult.data
  const isLifecycle = campaign.kind === 'lifecycle'

  // Both depend on the campaign (its status and kind), so they follow it, together.
  // Drift only while scheduled: a draft has nothing approved to compare against, and once
  // sending starts the recipient rows are fixed, so the stats are the honest source from then.
  const [driftResult, lifecycleStats] = await Promise.all([
    campaign.status === 'scheduled' ? getMarketingCampaignAudienceDrift(id) : null,
    isLifecycle ? getMarketingLifecycleStats(id) : null,
  ])

  return (
    <PageLayout
      title={campaign.name}
      subtitle={campaign.subject}
      backButton={MARKETING_BACK}
      headerActions={
        canSend ? (
          <CampaignHeaderActions
            campaign={{
              id: campaign.id,
              status: campaign.status,
              kind: campaign.kind,
              scheduledFor: campaign.scheduledFor,
            }}
          />
        ) : undefined
      }
    >
      <CampaignSummaryCard campaign={campaign} audienceDrift={driftResult?.data ?? null} />

      {isLifecycle && (
        <CampaignLifecyclePanel
          campaign={campaign}
          stats={lifecycleStats?.data ?? null}
          statsError={lifecycleStats?.error ?? null}
          canSend={canSend}
        />
      )}

      {!canSend && (
        <Alert tone="info" title="You can view this campaign but not send it">
          Scheduling, pausing and cancelling need the marketing send permission.
        </Alert>
      )}

      <Suspense fallback={<CardFallback title="Results" label="Loading the results" />}>
        <CampaignResults statsPromise={statsPromise} linksPromise={linksPromise} />
      </Suspense>

      <Suspense fallback={<CardFallback title="Email Preview" label="Rendering the preview" />}>
        <CampaignPreview campaign={campaign} />
      </Suspense>

      <Suspense fallback={<CardFallback title="Recipients" label="Loading the recipients" />}>
        <CampaignRecipients
          campaignId={campaign.id}
          recipientsPromise={recipientsPromise}
          page={page}
          pageSize={RECIPIENTS_PAGE_SIZE}
        />
      </Suspense>
    </PageLayout>
  )
}
