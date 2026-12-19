'use server'

import { checkUserPermission } from '@/app/actions/rbac'
import { EventMarketingService, type EventMarketingLink } from '@/services/event-marketing'
import { EVENT_MARKETING_CHANNELS, isEventMarketingQrChannel, type EventMarketingChannelKey } from '@/lib/event-marketing-links'
import { getErrorMessage } from '@/lib/errors';

export type { EventMarketingLink }

export interface EventMarketingLinksResult {
  success: boolean
  links?: EventMarketingLink[]
  /** Channels whose link could not be created or refreshed, when some failed. */
  failedChannels?: string[]
  error?: string
}

/**
 * Creates or refreshes an event's automatic links for the event page. Server code that has
 * already checked permissions (event save, cron) calls EventMarketingService.generateLinks
 * directly instead.
 */
export async function generateEventMarketingLinks(eventId: string): Promise<EventMarketingLinksResult> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { success: false, error: 'Insufficient permissions to manage marketing links' }
    }

    const { failedChannels } = await EventMarketingService.generateLinks(eventId)
    const links = await EventMarketingService.getLinks(eventId)
    if (failedChannels.length > 0) {
      return {
        success: false,
        links,
        failedChannels,
        error: `Some marketing links could not be generated (${failedChannels.join(', ')}). Try again.`,
      }
    }
    return { success: true, links }
  } catch (error: unknown) {
    console.error('Unexpected error generating marketing links', error)
    return { success: false, error: getErrorMessage(error) }
  }
}

export async function getEventMarketingLinks(eventId: string): Promise<EventMarketingLinksResult> {
  try {
    const canViewEvents = await checkUserPermission('events', 'view')
    if (!canViewEvents) {
      return { success: false, error: 'Insufficient permissions to view marketing links' }
    }

    const links = await EventMarketingService.getLinks(eventId)
    return { success: true, links }
  } catch (error: unknown) {
    console.error('Unexpected error loading marketing links', error)
    return { success: false, error: getErrorMessage(error) }
  }
}

export async function generateSingleMarketingLink(
  eventId: string,
  channel: EventMarketingChannelKey
): Promise<{ success?: boolean; error?: string; link?: EventMarketingLink }> {
  try {
    const canManageEvents = await checkUserPermission('events', 'manage')
    if (!canManageEvents) {
      return { error: 'Insufficient permissions to manage marketing links' }
    }

    const channelConfig = EVENT_MARKETING_CHANNELS.find(c => c.key === channel)
    if (!channelConfig || (channelConfig.tier !== 'on_demand' && !isEventMarketingQrChannel(channelConfig))) {
      return { error: 'This channel is generated automatically' }
    }

    const link = await EventMarketingService.generateSingleLink(eventId, channel)
    return { success: true, link }
  } catch (error: unknown) {
    const message = error instanceof Error ? getErrorMessage(error) : 'Unexpected error generating link'
    console.error('Unexpected error generating single marketing link', error)
    return { error: message }
  }
}
