import { beforeEach, describe, expect, it, vi } from 'vitest'

import october from '@/lib/email/marketing/campaigns/october-2026-whats-on-guests.json'

/**
 * Scheduling (and switching on a return-visit campaign) checks the copy, then freezes it. An
 * edit saved while those checks ran used to be frozen unchecked, because the final update was
 * guarded only by status = 'draft'. It is now also guarded by the updated_at read at the start,
 * which the touch trigger bumps on every save.
 */

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  /** What the database row looks like when the guarded update runs. */
  liveRow: null as Record<string, unknown> | null,
  updates: [] as Array<{ payload: Record<string, unknown>; filters: Array<[string, unknown]> }>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      let pending: { payload: Record<string, unknown>; filters: Array<[string, unknown]> } | null = null
      const chain = {
        select: () => chain,
        limit: () => chain,
        eq: (column: string, value: unknown) => {
          pending?.filters.push([column, value])
          return chain
        },
        update: (payload: Record<string, unknown>) => {
          pending = { payload, filters: [] }
          state.updates.push(pending)
          return chain
        },
        maybeSingle: async () => {
          if (!pending) {
            // Reads: the first read returns the row as it was; later reads return the live row.
            const data = state.updates.length === 0 ? state.row : state.liveRow
            return { data, error: null }
          }
          const live = state.liveRow ?? {}
          const matches = pending.filters.every(([column, value]) => live[column] === value)
          return { data: matches ? { ...live, ...pending.payload } : null, error: null }
        },
      }
      return chain
    },
    rpc: async () => ({ data: [{}, {}, {}], error: null }),
  }),
}))

vi.mock('@/services/marketing-contacts', () => ({
  previewAudience: vi.fn().mockResolvedValue({ eligibleCount: 12 }),
}))
vi.mock('@/lib/email/marketing/links', () => ({
  provisionCampaignLinks: vi.fn().mockResolvedValue({ linkMap: {}, failures: [] }),
}))
vi.mock('@/lib/email/marketing/venueClosureClaims', () => ({
  findVenueClosureClaims: vi.fn().mockReturnValue([]),
}))
vi.mock('@/lib/business-hours/effective', () => ({
  getBusinessHoursForDates: vi.fn().mockResolvedValue(new Map()),
}))
vi.mock('@/lib/email/marketing/promoted-event', () => ({
  resolvePromotedEventId: vi.fn(async () => null),
}))

import { CAMPAIGN_CHANGED_WHILE_SCHEDULING, scheduleCampaign } from '@/services/marketing-campaigns'

const CAMPAIGN_ID = '11111111-1111-1111-1111-111111111111'
const NEXT_MONTH = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
const READ_AT = '2026-09-09T08:00:00.123456+00:00'

function draftRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CAMPAIGN_ID,
    name: 'Welcome to October - guests - 2026',
    subject: 'Welcome to October at The Anchor',
    preheader: 'Three nights out this month',
    content: october,
    content_schema_version: 1,
    renderer_version: '1',
    content_hash: null,
    audience_type: 'customer',
    audience: {},
    audience_version: 1,
    approved_recipient_count: null,
    link_map: {},
    utm_campaign: 'october-2026-roundup-guests',
    ignores_frequency_cap: true,
    kind: 'one_off',
    status: 'draft',
    scheduled_for: null,
    locked_at: null,
    created_at: '2026-09-09T08:00:00Z',
    updated_at: READ_AT,
    ...overrides,
  }
}

describe('scheduleCampaign refuses copy changed while it was being checked', () => {
  beforeEach(() => {
    state.row = draftRow()
    state.liveRow = draftRow()
    state.updates = []
  })

  it('guards the final update on the updated_at it read', async () => {
    await scheduleCampaign(CAMPAIGN_ID, NEXT_MONTH, 'user-1')

    expect(state.updates).toHaveLength(1)
    expect(state.updates[0].filters).toEqual(
      expect.arrayContaining([
        ['id', CAMPAIGN_ID],
        ['status', 'draft'],
        ['updated_at', READ_AT],
      ]),
    )
  })

  it('says the campaign changed when an edit landed mid-check', async () => {
    state.liveRow = draftRow({ updated_at: '2026-09-09T08:00:05.000000+00:00' })

    await expect(scheduleCampaign(CAMPAIGN_ID, NEXT_MONTH, 'user-1')).rejects.toThrow(
      CAMPAIGN_CHANGED_WHILE_SCHEDULING,
    )
  })

  it('still says it is no longer a draft when that is the reason', async () => {
    state.liveRow = draftRow({ status: 'cancelled', updated_at: '2026-09-09T08:00:05.000000+00:00' })

    await expect(scheduleCampaign(CAMPAIGN_ID, NEXT_MONTH, 'user-1')).rejects.toThrow(
      'Campaign was no longer a draft when it was scheduled',
    )
  })
})
