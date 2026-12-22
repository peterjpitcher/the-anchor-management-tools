import { Suspense } from 'react'

import {
  Alert,
  Badge,
  Card,
  CardBody,
  CardHeader,
  DescriptionList,
  type DescriptionListItem,
  Empty,
  PageLoading,
  Section,
  Stat,
  StatGrid,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/ds'
import type {
  getMarketingCampaignLinkPerformance,
  getMarketingCampaignStats,
  listMarketingCampaignRecipients,
} from '@/app/actions/marketing-campaigns'
import { contentHasMergeTokens, mergeCampaignContent } from '@/lib/email/marketing/merge'
import { marketingContentSchema } from '@/lib/email/marketing/registry'
import { renderCampaignHtml } from '@/lib/email/marketing/render'
import { formatBookingCount, formatEnquiryCount } from '@/lib/email/marketing/conversion-ledger'
import type { CampaignAudienceDrift } from '@/services/marketing-campaigns'
import { sampleMergeFieldsFor } from '@/services/marketing-lifecycle'
import type { MarketingCampaign } from '@/types/marketing'

import {
  CampaignStatusBadge,
  EngagedBadge,
  LifecycleBadge,
  RecipientStatusBadge,
  SKIP_REASON_LABELS,
  formatDateTimeInLondon,
  formatGbp,
  formatPercent,
  skipReasonLabel,
} from '../../_shared/marketing-ui'
import { ListTransition, ListTransitionRegion } from '../../_components/ListTransition'
import { UrlTablePagination } from '../../_components/UrlTablePagination'

/**
 * The server-rendered parts of a campaign page. None of them needs the browser: they are
 * figures, tables and the preview. Each slow block streams in behind its own Suspense
 * boundary, so the header and its actions are usable as soon as the campaign has loaded.
 */

type StatsPromise = ReturnType<typeof getMarketingCampaignStats>
type LinksPromise = ReturnType<typeof getMarketingCampaignLinkPerformance>
type RecipientsPromise = ReturnType<typeof listMarketingCampaignRecipients>

/**
 * `skippedByReason` is keyed by whatever string the database held, including the literal
 * 'unknown' the stats query substitutes for a null reason, so it is looked up by string
 * rather than cast to the union.
 */
function skipReasonText(reason: string): string {
  return SKIP_REASON_LABELS[reason as keyof typeof SKIP_REASON_LABELS] ?? reason.replace(/_/g, ' ')
}

/** A share of a total, or nothing at all when there is no total to divide by. */
function shareOf(count: number, total: number): string | undefined {
  if (total <= 0) return undefined
  return formatPercent(count / total)
}

/** A titled card holding the loading indicator, the fallback for a block still streaming. */
export function CardFallback({ title, label }: { title: string; label: string }) {
  return (
    <Card>
      <CardHeader title={title} />
      <CardBody>
        <PageLoading inline label={label} className="py-6" />
      </CardBody>
    </Card>
  )
}

export function CampaignSummaryCard({
  campaign,
  audienceDrift,
}: {
  campaign: MarketingCampaign
  audienceDrift: CampaignAudienceDrift | null
}) {
  const isLifecycle = campaign.kind === 'lifecycle'
  const items: DescriptionListItem[] = [
    {
      key: 'scheduled',
      label: isLifecycle ? 'Switched on' : 'Scheduled',
      value: campaign.scheduledFor
        ? formatDateTimeInLondon(campaign.scheduledFor)
        : isLifecycle
          ? 'Not yet'
          : 'Not scheduled',
    },
  ]
  if (campaign.startedAt) {
    items.push({ key: 'started', label: 'Started', value: formatDateTimeInLondon(campaign.startedAt) })
  }
  if (campaign.completedAt) {
    items.push({ key: 'finished', label: 'Finished', value: formatDateTimeInLondon(campaign.completedAt) })
  }
  if (campaign.approvedRecipientCount !== null) {
    items.push({ key: 'approved', label: 'Approved for', value: `${campaign.approvedRecipientCount} contacts` })
  }
  if (audienceDrift && audienceDrift.delta !== 0) {
    items.push({
      key: 'drift',
      label: 'Will actually send to',
      value: (
        <span className="font-medium text-warning-fg">
          {audienceDrift.live} contacts
          <span className="font-normal text-text-muted">
            {' '}
            ({audienceDrift.delta > 0 ? '+' : ''}
            {audienceDrift.delta} since approval)
          </span>
        </span>
      ),
    })
  }

  return (
    <Card>
      <CardBody>
        <div className="space-y-4">
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <CampaignStatusBadge status={campaign.status} />
              {isLifecycle && <LifecycleBadge />}
              {campaign.audience.includeTags.map((tag) => (
                <Badge key={`in-${tag}`} tone="info">
                  {tag}
                </Badge>
              ))}
              {campaign.audience.excludeTags.map((tag) => (
                <Badge key={`out-${tag}`} tone="neutral">
                  not {tag}
                </Badge>
              ))}
            </div>
            <p className="text-sm text-text-muted break-words">{campaign.preheader}</p>
          </div>
          <DescriptionList columns={3} items={items} />
        </div>
      </CardBody>
    </Card>
  )
}

/** The delivery figures, engagement and skipped contacts, once the stats have loaded. */
export async function CampaignResults({
  statsPromise,
  linksPromise,
}: {
  statsPromise: StatsPromise
  linksPromise: LinksPromise
}) {
  const statsResult = await statsPromise
  if (statsResult.error) {
    return (
      <Alert tone="warning" title="Could not load the results">
        {statsResult.error}
      </Alert>
    )
  }
  const stats = statsResult.data
  if (!stats) return null

  return (
    <>
      {/* The explicit outcome with its counts, so a campaign that sent nobody can never read
          as a quiet success (Email 2027 brief, A04). */}
      <Alert
        tone={stats.outcome.tone}
        role={stats.outcome.alert ? 'alert' : 'status'}
        title={`Outcome: ${stats.outcome.label}`}
      >
        <p>{stats.outcome.summary}</p>
        {stats.outcome.alert && (
          <p className="mt-1">Needs attention: {stats.outcome.alertReasons.join('; ')}.</p>
        )}
      </Alert>

      <StatGrid columns={4}>
        <Stat label="Recipients" value={stats.recipients} />
        <Stat label="Sent" value={stats.sent} />
        <Stat label="Delivered" value={stats.delivered} hint={formatPercent(stats.rates.deliveredRate)} />
        <Stat
          label="Opened"
          value={stats.opened}
          hint={`${formatPercent(stats.rates.openRate)} approximate, mail apps can prefetch images`}
        />
        <Stat
          label="Clicked"
          value={stats.clicked}
          hint={`${formatPercent(stats.rates.clickRate)} after automated scans are removed`}
        />
        <Stat label="Unsubscribed" value={stats.unsubscribed} hint={formatPercent(stats.rates.unsubscribeRate)} />
        <Stat label="Failed" value={stats.failed} tone={stats.failed > 0 ? 'danger' : 'default'} />
        <Stat label="Needs review" value={stats.needsReview} tone={stats.needsReview > 0 ? 'warning' : 'default'} />
      </StatGrid>

      <Section
        title="Engagement"
        description="Counted through our own short links and our own booking records, so these say which call to action worked and whether it turned into business"
      >
        <div className="space-y-4">
          <StatGrid columns={6}>
            <Stat label="Link visits" value={stats.engagement.clicks} hint="Cleaned visits across every campaign link" />
            <Stat
              label="People who clicked"
              value={stats.engagement.uniqueClickers}
              hint={shareOf(stats.engagement.uniqueClickers, stats.sent) ?? 'Nothing sent yet'}
            />
            <Stat
              label="Filtered activity"
              value={stats.engagement.filteredClicks}
              hint="Automated scans and pre-send tests hidden from results"
            />
            <Stat
              label="Bookings"
              value={formatBookingCount(stats.engagement.conversions)}
              hint={
                stats.engagement.conversions.bookedCovers === null
                  ? 'Each booking counted once, however it was recorded'
                  : `${stats.engagement.conversions.bookedCovers} covers on active bookings`
              }
            />
            {/* Shown separately from bookings: a question is not a filled table, and the
                Christmas call to action produces questions rather than bookings. */}
            <Stat
              label="Enquiries"
              value={formatEnquiryCount(stats.engagement.conversions.enquiries)}
              hint={
                stats.engagement.conversions.enquiries === null
                  ? 'The enquiry records could not be read'
                  : "Enquiry forms completed carrying this campaign's tag"
              }
            />
            <Stat
              label="Booking value"
              value={formatGbp(stats.engagement.conversionValue)}
              hint={
                stats.engagement.conversionValue === null
                  ? 'Bookings do not record an amount yet'
                  : 'Total across the bookings above'
              }
            />
          </StatGrid>

          {stats.engagement.conversions.unavailable.length > 0 ||
          stats.engagement.conversions.unclassified > 0 ? (
            <Alert tone="warning" title="Some results could not be counted">
              {stats.engagement.conversions.unavailable.includes('marketing_conversions')
                ? 'The enquiry records could not be read, so enquiries show as unavailable. '
                : ''}
              {stats.engagement.conversions.unavailable.includes('booking_states')
                ? 'The current state of the bookings could not be read, so the active count is unknown. '
                : ''}
              {stats.engagement.conversions.unclassified > 0
                ? `${stats.engagement.conversions.unclassified} tagged record(s) were neither a recognised booking nor a recognised enquiry and are not counted.`
                : ''}
            </Alert>
          ) : null}

          <p className="text-sm text-text-muted">
            Opens come from the email provider. Clicks come from our own redirector and exclude
            bots plus rapid sweeps across most links. Raw activity is retained for auditing, and a
            later isolated click from the same person still counts.
          </p>

          <Suspense fallback={<CardFallback title="Links" label="Loading the link figures" />}>
            <CampaignLinksCard linksPromise={linksPromise} />
          </Suspense>
        </div>
      </Section>

      {stats.skipped > 0 && (
        <Card>
          <CardHeader
            title="Skipped Contacts"
            subtitle={`${stats.skipped} never reached an inbox, so they are left out of every percentage above`}
          />
          <CardBody>
            <div className="flex flex-wrap gap-2">
              {Object.entries(stats.skippedByReason).map(([reason, count]) => (
                <Badge key={reason} tone="neutral">
                  {skipReasonText(reason)}: {count}
                </Badge>
              ))}
            </div>
          </CardBody>
        </Card>
      )}
    </>
  )
}

async function CampaignLinksCard({
  linksPromise,
}: {
  linksPromise: LinksPromise
}) {
  const linksResult = await linksPromise
  const links = linksResult.data ?? []

  return (
    <Card>
      <CardHeader title="Links" subtitle="Clicks and people for each tracked link in the email" />
      {linksResult.error ? (
        <CardBody>
          <Alert tone="warning" title="Could not load the link figures">
            {linksResult.error}
          </Alert>
        </CardBody>
      ) : links.length === 0 ? (
        <CardBody>
          <Empty
            size="sm"
            icon="document"
            title="No tracked links yet"
            description="Short links are created when the campaign is scheduled. Until then there is nothing to count."
          />
        </CardBody>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Where it points</TableHead>
              <TableHead align="right">Clicks</TableHead>
              <TableHead align="right">People</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {links.map((link) => (
              <TableRow key={link.shortCode}>
                <TableCell>
                  <div className="min-w-0">
                    <span className="break-all text-text">{link.originalUrl}</span>
                    <div className="text-xs text-text-muted break-all">{link.shortUrl}</div>
                  </div>
                </TableCell>
                <TableCell align="right">{link.clicks}</TableCell>
                <TableCell align="right">{link.uniqueClickers}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  )
}

/**
 * Rendered on the server so the renderer, which is server-only, never reaches the browser,
 * and the email HTML goes straight into the iframe rather than through a client component's
 * props. The schema is parsed rather than trusted: content that predates a renderer change
 * can be stored and still fail to render, and a blank preview is better than a crashed page.
 */
export async function CampaignPreview({ campaign }: { campaign: MarketingCampaign }) {
  let previewHtml: string | null = null
  let previewError: string | null = null
  const parsedContent = marketingContentSchema.safeParse(campaign.content)
  if (parsedContent.success) {
    try {
      // A return-visit email is shown filled in with the sample guest, as the test send is.
      previewHtml = renderCampaignHtml(
        contentHasMergeTokens(parsedContent.data)
          ? mergeCampaignContent(parsedContent.data, await sampleMergeFieldsFor(campaign))
          : parsedContent.data,
      )
    } catch (error) {
      previewError = error instanceof Error ? error.message : 'The content could not be rendered'
    }
  } else {
    previewError =
      'The stored content no longer matches what the renderer accepts, so there is nothing to preview.'
  }

  return (
    <Card>
      <CardHeader title="Email Preview" subtitle="How the email looks when it arrives" />
      <CardBody>
        {previewError ? (
          <Alert tone="warning" title="Nothing to preview">
            {previewError}
          </Alert>
        ) : previewHtml ? (
          <iframe
            sandbox=""
            srcDoc={previewHtml}
            title="Email preview"
            className="h-[600px] w-full border border-border"
          />
        ) : (
          <Empty
            size="sm"
            icon="document"
            title="No preview yet"
            description="The email preview shows here once the campaign has content."
          />
        )}
      </CardBody>
    </Card>
  )
}

export async function CampaignRecipients({
  campaignId,
  recipientsPromise,
  page,
  pageSize,
}: {
  campaignId: string
  recipientsPromise: RecipientsPromise
  page: number
  pageSize: number
}) {
  const result = await recipientsPromise
  const recipients = result.data?.recipients ?? []
  const total = result.data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const dash = <span className="text-text-muted">-</span>

  return (
    <Card>
      <CardHeader title="Recipients" subtitle={`${total} in total`} />
      {result.error ? (
        <CardBody>
          <Alert tone="warning" title="Could not load the recipients">
            {result.error}
          </Alert>
        </CardBody>
      ) : recipients.length === 0 ? (
        <CardBody>
          <Empty
            size="sm"
            icon="users"
            title="No recipients yet"
            description="The audience is frozen when the campaign is scheduled. Until then this list is empty."
          />
        </CardBody>
      ) : (
        // While the next page loads, the rows on screen dim in place rather than a spinner
        // appearing below a long table where nobody sees it.
        <ListTransition>
          <ListTransitionRegion>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Email</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Why skipped</TableHead>
                  <TableHead>Sent</TableHead>
                  <TableHead>Delivered</TableHead>
                  <TableHead>Opened</TableHead>
                  <TableHead>Clicked</TableHead>
                  <TableHead align="right">Clicks</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {recipients.map((recipient) => (
                  <TableRow key={recipient.id}>
                    <TableCell>
                      <span className="break-all">{recipient.email}</span>
                      {recipient.error && (
                        <div className="text-xs text-danger-fg break-words">{recipient.error}</div>
                      )}
                    </TableCell>
                    <TableCell>
                      <RecipientStatusBadge status={recipient.status} />
                    </TableCell>
                    <TableCell>{recipient.skipReason ? skipReasonLabel(recipient.skipReason) : dash}</TableCell>
                    <TableCell>{recipient.sentAt ? formatDateTimeInLondon(recipient.sentAt) : dash}</TableCell>
                    <TableCell>{recipient.engagement?.deliveredAt ? <EngagedBadge /> : dash}</TableCell>
                    <TableCell>{recipient.engagement?.openedAt ? <EngagedBadge /> : dash}</TableCell>
                    <TableCell>{recipient.engagement?.clickedAt ? <EngagedBadge /> : dash}</TableCell>
                    <TableCell align="right">
                      {recipient.clickCount > 0 ? (
                        <div className="min-w-0">
                          <span className="text-text">{recipient.clickCount}</span>
                          {recipient.lastClickedAt && (
                            <div className="text-xs text-text-muted">
                              {formatDateTimeInLondon(recipient.lastClickedAt)}
                            </div>
                          )}
                        </div>
                      ) : (
                        dash
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </ListTransitionRegion>

          {totalPages > 1 && (
            <UrlTablePagination
              page={page}
              totalPages={totalPages}
              pageSize={pageSize}
              totalItems={total}
              path={`/marketing/campaigns/${campaignId}`}
              query={{}}
            />
          )}
        </ListTransition>
      )}
    </Card>
  )
}
