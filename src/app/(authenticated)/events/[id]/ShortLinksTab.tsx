'use client'

import { useMemo } from 'react'
import {
  Card,
  CardHeader,
  Stat,
  StatGrid,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  Badge,
  Empty,
} from '@/ds'
import type { EventMarketingLink } from '@/app/actions/event-marketing-links'
import { formatDateInLondon } from '@/lib/dateUtils'
import { eventLinkTypeTone } from '../_shared/status-ui'
import { CopyButton } from './event-detail-helpers'

export function ShortLinksTab({ links, totalClicks }: { links: EventMarketingLink[]; totalClicks: number }) {
  const sortedLinks = useMemo(
    () => [...links].sort((a, b) => (b.clickCount ?? 0) - (a.clickCount ?? 0)),
    [links],
  )

  return (
    <div className="space-y-6">
      <StatGrid columns={3}>
        <Stat label="Total Clicks" value={totalClicks.toLocaleString()} />
        <Stat label="Active Links" value={links.length} />
        <Stat label="Avg. Clicks/Link" value={links.length > 0 ? Math.round(totalClicks / links.length) : 0} />
      </StatGrid>

      <Card>
        <CardHeader title="Click Breakdown by Channel" />
        {sortedLinks.length === 0 ? (
          <Empty size="sm" title="No links yet" description="No marketing links have been generated for this event yet." />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Channel</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Short URL</TableHead>
                <TableHead align="right">Clicks</TableHead>
                <TableHead>Last Clicked</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedLinks.map((link) => (
                <TableRow key={link.id}>
                  <TableCell>
                    <span className="font-medium text-text-strong">{link.label}</span>
                  </TableCell>
                  <TableCell>
                    <Badge tone={eventLinkTypeTone(link.type)} size="sm">
                      {link.type === 'digital' ? 'Digital' : 'Print'}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs text-text-muted font-mono">{link.shortCode}</span>
                      <CopyButton text={link.shortUrl} label="Short URL" />
                    </div>
                  </TableCell>
                  <TableCell align="right">
                    <span className={`font-semibold ${link.clickCount > 0 ? 'text-text-strong' : 'text-text-muted'}`}>
                      {link.clickCount.toLocaleString()}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="text-xs text-text-muted">
                      {link.lastClickedAt ? formatDateInLondon(link.lastClickedAt) : '-'}
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
    </div>
  )
}
