import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MarketingCampaign } from '@/types/marketing'

/**
 * Switching on a return-visit campaign checks the copy and rule, then freezes them. An edit
 * saved while the checks ran must make the switch-on refuse, not freeze unchecked copy.
 */

const READ_AT = '2026-11-01T09:00:00.000001+00:00'
const CAMPAIGN_ID = '22222222-2222-4222-8222-222222222222'

const state = vi.hoisted(() => ({
  live: null as Record<string, unknown> | null,
  updateFilters: [] as Array<[string, unknown]>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      let isUpdate = false
      const chain = {
        select: () => chain,
        eq: (column: string, value: unknown) => {
          if (isUpdate) state.updateFilters.push([column, value])
          return chain
        },
        update: () => {
          isUpdate = true
          return chain
        },
        maybeSingle: async () => {
          if (table === 'voucher_types') {
            return {
              data: { id: 'return-10', active: true, discount_kind: 'percent', percent_off: 10, digital_only: true },
              error: null,
            }
          }
          const live = state.live ?? {}
          if (!isUpdate) return { data: live, error: null }
          const matches = state.updateFilters.every(([column, value]) => live[column] === value)
          return { data: matches ? live : null, error: null }
        },
      }
      return chain
    },
  }),
}))

vi.mock('@/lib/email/marketing/lifecycle', () => ({
  returnVisitFilterSchema: {
    safeParse: (value: unknown) => ({ success: true, data: value }),
  },
  lifecycleContentProblems: () => [],
}))
vi.mock('@/lib/email/marketing/merge', () => ({
  SAMPLE_MERGE_FIELDS: {},
  mergeCampaignContent: (content: unknown) => content,
}))
vi.mock('@/lib/email/marketing/render', () => ({
  renderCampaignText: () => 'Come back soon',
  renderMarketingEmail: () => ({ html: '', text: '' }),
}))
vi.mock('@/lib/copy/house-style', () => ({ houseStyleErrors: () => [] }))
vi.mock('@/types/marketing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/types/marketing')>()),
  mapMarketingCampaign: (row: unknown) => row,
}))
vi.mock('@/services/marketing-campaigns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/marketing-campaigns')>()
  return {
    ...actual,
    requireCampaign: vi.fn(async () => ({
      id: CAMPAIGN_ID,
      kind: 'lifecycle',
      status: 'draft',
      content: {},
      utmCampaign: 'return-visit-1',
      sendDays: [4],
      promoteAtLocal: '16:00',
      cooldownDays: 30,
      updatedAt: READ_AT,
      audience: {
        includeTags: [],
        excludeTags: [],
        customerFilter: { rule: 'table_return_visit', touch: 1, voucher_type_id: 'return-10' },
      },
    }) as unknown as MarketingCampaign),
    parseCampaignContent: (content: unknown) => content,
    assertNoMisleadingClosureCopy: vi.fn(async () => undefined),
    countLifecycleAudience: vi.fn(async () => 40),
    provisionLinkMap: vi.fn(async () => ({})),
  }
})

import { activateLifecycleCampaign } from '@/services/marketing-lifecycle'

describe('activateLifecycleCampaign refuses a campaign edited mid-check', () => {
  beforeEach(() => {
    state.updateFilters = []
    state.live = { id: CAMPAIGN_ID, kind: 'lifecycle', status: 'draft', updated_at: READ_AT }
  })

  it('guards the switch-on on the updated_at it read', async () => {
    const result = await activateLifecycleCampaign(CAMPAIGN_ID, 'user-1')
    expect(result.audienceToday).toBe(40)
    expect(state.updateFilters).toEqual(expect.arrayContaining([['updated_at', READ_AT]]))
  })

  it('refuses with a clear message when an edit landed in between', async () => {
    state.live = { ...state.live, updated_at: '2026-11-01T09:00:03.000000+00:00' }
    await expect(activateLifecycleCampaign(CAMPAIGN_ID, 'user-1')).rejects.toThrow(
      /changed while it was being checked, so it was not switched on/,
    )
  })
})
