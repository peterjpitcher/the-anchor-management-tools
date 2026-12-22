import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bulk eligibility used to read and write each contact one at a time (up to 200 round trips
 * each way). It now reads all rows at once and writes in parallel batches, keeping the per-row
 * evidence rule and reporting each failure with its reason.
 */

const state = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  reads: 0,
  updates: [] as Array<{ id: unknown; payload: Record<string, unknown> }>,
  failUpdateFor: null as string | null,
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      let payload: Record<string, unknown> | null = null
      let id: unknown = null
      const chain = {
        select: () => chain,
        in: async (_column: string, ids: string[]) => {
          state.reads++
          return { data: state.rows.filter((row) => ids.includes(row.id as string)), error: null }
        },
        update: (value: Record<string, unknown>) => {
          payload = value
          return chain
        },
        eq: (_column: string, value: unknown) => {
          id = value
          return chain
        },
        maybeSingle: async () => {
          if (id === state.failUpdateFor) return { data: null, error: { message: 'boom' } }
          state.updates.push({ id, payload: payload ?? {} })
          return { data: { id }, error: null }
        },
      }
      return chain
    },
  }),
}))

import { setEligibilityBulk } from '@/services/marketing-contacts'

function contact(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    email: `${id}@example.com`,
    source: 'import',
    tags: [],
    subscriber_type: 'corporate',
    marketing_basis: null,
    basis_evidence: null,
    eligibility_status: 'pending_review',
    marketing_status: 'subscribed',
    ...overrides,
  }
}

describe('setEligibilityBulk', () => {
  beforeEach(() => {
    state.rows = []
    state.reads = 0
    state.updates = []
    state.failUpdateFor = null
  })

  it('reads every row in one query and writes each one', async () => {
    state.rows = ['a', 'b', 'c'].map((id) => contact(id))

    const result = await setEligibilityBulk(['a', 'b', 'c'], { eligibilityStatus: 'excluded' }, 'user-1')

    expect(result).toEqual({ updated: 3, failures: [] })
    expect(state.reads).toBe(1)
    expect(state.updates.map((u) => u.id).sort()).toEqual(['a', 'b', 'c'])
    expect(state.updates[0].payload).toMatchObject({
      eligibility_status: 'excluded',
      eligibility_reviewed_by: 'user-1',
    })
  })

  it('keeps the evidence rule per row and reports each failure with its reason', async () => {
    state.rows = [
      contact('with-basis', { marketing_basis: 'legitimate_interest', basis_evidence: 'Met at fair' }),
      contact('no-basis'),
    ]

    const result = await setEligibilityBulk(
      ['with-basis', 'no-basis', 'missing'],
      { eligibilityStatus: 'eligible' },
      'user-1',
    )

    expect(result.updated).toBe(1)
    expect(result.failures).toEqual(
      expect.arrayContaining([
        { id: 'no-basis', error: 'Marking a contact eligible needs a lawful basis' },
        { id: 'missing', error: 'Contact not found' },
      ]),
    )
    expect(state.updates.map((u) => u.id)).toEqual(['with-basis'])
  })

  it('reports a failed write without dropping the rest', async () => {
    state.rows = ['a', 'b'].map((id) => contact(id))
    state.failUpdateFor = 'a'

    const result = await setEligibilityBulk(['a', 'b'], { eligibilityStatus: 'excluded' }, 'user-1')

    expect(result).toEqual({ updated: 1, failures: [{ id: 'a', error: 'boom' }] })
  })
})
