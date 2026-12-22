import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The backfill cron used to count an event as processed even when some of its channels
 * failed, and checked only the always-on channels, so a missing QR placement never triggered
 * a backfill.
 */

const state = vi.hoisted(() => ({
  events: [] as Array<{ id: string; name: string; event_status: string }>,
  links: [] as Array<{ metadata: Record<string, unknown> }>,
  failedChannels: new Map<string, string[]>(),
}))

vi.mock('@/lib/cron-auth', () => ({ authorizeCronRequest: () => ({ authorized: true }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const method of ['select', 'eq', 'or', 'gte']) chain[method] = () => chain
      chain.order = async () => ({ data: state.events, error: null })
      chain.in = async () => ({ data: table === 'short_links' ? state.links : [], error: null })
      return chain
    },
  }),
}))
vi.mock('@/services/event-marketing', () => {
  class EventMarketingLinksPartialError extends Error {
    constructor(public readonly failedChannels: string[]) {
      super('partial')
    }
  }
  return {
    EventMarketingLinksPartialError,
    EventMarketingService: {
      generateLinks: vi.fn(async (eventId: string) => {
        const failed = state.failedChannels.get(eventId) ?? []
        if (failed.length > 0) throw new EventMarketingLinksPartialError(failed)
        return []
      }),
    },
  }
})

import { EVENT_MARKETING_CHANNELS, shouldAutoGenerateEventMarketingChannel } from '@/lib/event-marketing-links'
import { GET } from '@/app/api/cron/backfill-marketing-links/route'

const autoKeys = EVENT_MARKETING_CHANNELS.filter(shouldAutoGenerateEventMarketingChannel).map((c) => c.key)
const qrOnlyKey = EVENT_MARKETING_CHANNELS.find((c) => c.tier !== 'always_on' && shouldAutoGenerateEventMarketingChannel(c))?.key

function linksFor(eventId: string, keys: string[]) {
  return keys.map((channel) => ({ metadata: { event_id: eventId, channel } }))
}

describe('backfill-marketing-links cron', () => {
  beforeEach(() => {
    state.events = [
      { id: 'e1', name: 'Quiz', event_status: 'scheduled' },
      { id: 'e2', name: 'Bingo', event_status: 'scheduled' },
    ]
    state.links = []
    state.failedChannels = new Map()
  })

  it('counts an event with failed channels as failed, not processed', async () => {
    state.failedChannels.set('e2', ['poster'])

    const response = await GET(new Request('https://example.com/api/cron/backfill-marketing-links'))
    const body = await response.json()

    expect(body).toMatchObject({ processed: 1, failed: 1, success: false })
    expect(body.failures[0]).toMatchObject({ id: 'e2', error: expect.stringContaining('poster') })
  })

  it('backfills an event missing only a QR placement link', async () => {
    expect(qrOnlyKey).toBeDefined()
    state.links = [
      ...linksFor('e1', autoKeys),
      ...linksFor('e2', autoKeys.filter((key) => key !== qrOnlyKey)),
    ]

    const response = await GET(new Request('https://example.com/api/cron/backfill-marketing-links'))
    const body = await response.json()

    expect(body).toMatchObject({ needingBackfill: 1, processed: 1, skipped: 1 })
  })

  it('does not count a per-ad variant as the event link', async () => {
    state.links = [
      ...linksFor('e1', autoKeys),
      ...linksFor('e2', autoKeys.filter((key) => key !== 'meta_ads')),
      { metadata: { event_id: 'e2', channel: 'meta_ads', utm_variant: true } },
    ]

    const response = await GET(new Request('https://example.com/api/cron/backfill-marketing-links'))
    const body = await response.json()

    expect(body).toMatchObject({ needingBackfill: 1 })
  })
})
