import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The audience preview, the tag and cluster filters and the return-visit count are now counted
 * in SQL (migration 20261219180002) instead of reading whole tables into memory. These pin the
 * calls and the mapping; scripts/testing/marketing-review-rpcs-postgres.py checks the SQL.
 */

const state = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; args: unknown }>,
  results: {} as Record<string, { data: unknown; error: { message: string } | null }>,
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      throw new Error(`Unexpected table read: ${table}`)
    },
    rpc: (fn: string, args?: unknown) => {
      state.calls.push({ fn, args })
      const result = state.results[fn] ?? { data: null, error: { message: `no result for ${fn}` } }
      const promise = Promise.resolve(result)
      return Object.assign(promise, {
        single: () => Promise.resolve({ ...result, data: Array.isArray(result.data) ? result.data[0] : result.data }),
      })
    },
  }),
}))

import { listClusters, listTags, previewAudience } from '@/services/marketing-contacts'
import { countLifecycleAudience } from '@/services/marketing-campaigns'

describe('counted in SQL', () => {
  beforeEach(() => {
    state.calls = []
    state.results = {}
  })

  it('previews a business audience with one call carrying the cleaned tags', async () => {
    state.results.preview_business_marketing_audience = {
      data: [{ eligible_count: 12, not_eligible_count: 3, unsubscribed_count: 2, do_not_contact_count: 1, suppressed_count: 4 }],
      error: null,
    }

    const preview = await previewAudience({ audienceType: 'business', includeTags: [' freight ', 'freight'], excludeTags: [] })

    expect(preview).toEqual({
      eligibleCount: 12,
      excludedCounts: { notEligible: 3, unsubscribed: 2, doNotContact: 1, suppressed: 4 },
    })
    expect(state.calls).toHaveLength(1)
    expect(state.calls[0].fn).toBe('preview_business_marketing_audience')
    expect(state.calls[0].args).toMatchObject({ p_exclude_tags: [] })
  })

  it('still previews a guest audience with its own function', async () => {
    state.results.preview_customer_marketing_audience = {
      data: [{ eligible_count: 239, not_eligible_count: 0, unsubscribed_count: 5, do_not_contact_count: 0, suppressed_count: 1 }],
      error: null,
    }
    const preview = await previewAudience({ audienceType: 'customer' })
    expect(preview.eligibleCount).toBe(239)
  })

  it('lists tags and clusters from grouped counts, busiest first', async () => {
    state.results.business_contact_tag_counts = {
      data: [{ tag: 'b', contact_count: 2 }, { tag: 'a', contact_count: 2 }, { tag: 'c', contact_count: 9 }],
      error: null,
    }
    state.results.business_contact_cluster_counts = {
      data: [{ cluster: 'Stanwell', contact_count: 1 }, { cluster: 'Heathrow', contact_count: 4 }],
      error: null,
    }

    expect(await listTags()).toEqual([
      { tag: 'c', count: 9 },
      { tag: 'a', count: 2 },
      { tag: 'b', count: 2 },
    ])
    expect(await listClusters()).toEqual([
      { cluster: 'Heathrow', count: 4 },
      { cluster: 'Stanwell', count: 1 },
    ])
  })

  it('counts a return-visit audience without fetching its rows', async () => {
    state.results.count_table_return_visit_audience = { data: 1534, error: null }
    const filter = { rule: 'table_return_visit', touch: 1 } as never
    expect(await countLifecycleAudience(filter)).toBe(1534)
    expect(state.calls).toEqual([{ fn: 'count_table_return_visit_audience', args: { p_filter: filter } }])
  })

  it('reports a failed count rather than zero', async () => {
    state.results.business_contact_tag_counts = { data: null, error: { message: 'permission denied' } }
    await expect(listTags()).rejects.toThrow('permission denied')
  })
})
