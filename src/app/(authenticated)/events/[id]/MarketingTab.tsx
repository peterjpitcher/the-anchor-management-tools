'use client'

import { useMemo } from 'react'
import {
  Card,
  CardHeader,
  CardBody,
  Badge,
  Empty,
} from '@/ds'
import type { Event } from '@/types/database'
import type { EventMarketingLink } from '@/app/actions/event-marketing-links'
import type { EventMarketingMessage } from '@/app/actions/event-marketing-messages'
import { EventMarketingLinksCard } from '@/components/features/events/EventMarketingLinksCard'
import { EventPromotionContentCard } from '@/components/features/events/EventPromotionContentCard'
import { EventArtworkDownloadsCard } from '@/components/features/events/EventArtworkDownloadsCard'
import { formatDateInLondon } from '@/lib/dateUtils'
import { messageDeliveryStatusLabel, messageDeliveryStatusTone } from '@/lib/messages/status-ui'
import { formatStatusLabel } from './event-detail-helpers'

function formatMarketingTemplateLabel(templateKey: string): string {
  const labels: Record<string, string> = {
    bulk_sms_campaign: 'Bulk campaign',
    event_cross_promo_14d: 'Cross-promo 14d',
    event_cross_promo_14d_paid: 'Cross-promo 14d paid',
    event_general_promo_14d: 'General promo 14d',
    event_general_promo_14d_paid: 'General promo 14d paid',
    event_reminder_promo_7d: 'Promo reminder 7d',
    event_reminder_promo_7d_paid: 'Promo reminder 7d paid',
    event_reminder_promo_3d: 'Promo reminder 3d',
    event_reminder_promo_3d_paid: 'Promo reminder 3d paid',
    event_last_push: 'Last push',
    event_last_push_paid: 'Last push paid',
  }

  return labels[templateKey] ?? formatStatusLabel(templateKey)
}

export function MarketingMessagesCard({ messages }: { messages: EventMarketingMessage[] }) {
  const sortedMessages = useMemo(
    () => [...messages].sort((a, b) => new Date(b.sentAt).getTime() - new Date(a.sentAt).getTime()),
    [messages],
  )

  return (
    <Card>
      <CardHeader
        title="Sent Marketing Messages"
        action={messages.length > 0 ? (
          <Badge tone="info" size="sm">{messages.length}</Badge>
        ) : null}
      />
      <CardBody>
        {sortedMessages.length === 0 ? (
          <Empty
            size="sm"
            title="No marketing messages yet"
            description="No event marketing SMS messages have been logged for this event yet."
          />
        ) : (
          <ul className="divide-y divide-border">
            {sortedMessages.map((message) => {
              const recipient = message.customerName || message.recipientPhone || 'Unknown recipient'
              const hasBody = Boolean(message.body?.trim())

              return (
                <li key={message.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="info" size="sm">
                      {formatMarketingTemplateLabel(message.templateKey)}
                    </Badge>
                    <Badge tone={messageDeliveryStatusTone(message.status)} size="sm">
                      {messageDeliveryStatusLabel(message.status)}
                    </Badge>
                    <span className="text-xs text-text-muted">
                      Sent {formatDateInLondon(message.sentAt, {
                        day: 'numeric',
                        month: 'short',
                        year: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    <span className="text-xs text-text-muted">to {recipient}</span>
                  </div>
                  <p className={`mt-2 whitespace-pre-wrap break-words text-sm ${hasBody ? 'text-text' : 'text-text-muted italic'}`}>
                    {hasBody ? message.body : 'Message body was not logged, but the marketing send was recorded.'}
                  </p>
                </li>
              )
            })}
          </ul>
        )}
      </CardBody>
    </Card>
  )
}

export function MarketingTab({
  event,
  links,
  onRegenerate,
  onLinkGenerated,
}: {
  event: Event
  links: EventMarketingLink[]
  onRegenerate: () => Promise<void>
  onLinkGenerated: (link: EventMarketingLink) => void
}) {
  return (
    <div className="space-y-6">
      <EventArtworkDownloadsCard event={event} />

      <EventMarketingLinksCard
        links={links}
        eventId={event.id}
        onRegenerate={onRegenerate}
        onLinkGenerated={onLinkGenerated}
      />

      <EventPromotionContentCard
        eventId={event.id}
        eventName={event.name}
        brief={event.brief}
        marketingLinks={links}
        facebookName={event.facebook_event_name}
        facebookDescription={event.facebook_event_description}
        googleTitle={event.gbp_event_title}
        googleDescription={event.gbp_event_description}
      />
    </div>
  )
}
