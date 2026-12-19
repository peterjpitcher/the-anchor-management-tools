import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { findOldestCustomerByPhone } from '@/lib/customers/phone-match'

type Call = { column: string; values: string[]; orders: Array<[string, unknown]>; neq?: string }

function fakeClient(answers: Record<string, unknown[]>) {
  const calls: Call[] = []
  const client = {
    from: vi.fn(() => ({
      select: () => ({
        in: (column: string, values: string[]) => {
          const call: Call = { column, values, orders: [] }
          calls.push(call)
          const chain = {
            order: (orderColumn: string, options: unknown) => {
              call.orders.push([orderColumn, options])
              return chain
            },
            limit: () => chain,
            neq: (_column: string, value: string) => {
              call.neq = value
              return chain
            },
            then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
              Promise.resolve({ data: answers[column] ?? [], error: null }).then(resolve),
          }
          return chain
        },
      }),
    })),
  }
  return { client: client as unknown as SupabaseClient, calls }
}

describe('findOldestCustomerByPhone', () => {
  it('asks for the oldest record first, with id breaking a tie', async () => {
    const { client, calls } = fakeClient({ mobile_e164: [{ id: 'oldest' }] })

    const row = await findOldestCustomerByPhone<{ id: string }>(client, {
      select: 'id',
      e164Values: ['+447700900123'],
      legacyValues: ['07700900123'],
    })

    expect(row).toEqual({ id: 'oldest' })
    expect(calls).toHaveLength(1)
    expect(calls[0].orders).toEqual([
      ['created_at', { ascending: true }],
      ['id', { ascending: true }],
    ])
  })

  it('falls back to the legacy column and leaves out the excluded customer', async () => {
    const { client, calls } = fakeClient({ mobile_number: [{ id: 'legacy' }] })

    const row = await findOldestCustomerByPhone<{ id: string }>(client, {
      select: 'id',
      e164Values: ['+447700900123'],
      legacyValues: ['07700900123', '07700900123', ''],
      excludeCustomerId: 'self',
    })

    expect(row).toEqual({ id: 'legacy' })
    expect(calls.map((call) => call.column)).toEqual(['mobile_e164', 'mobile_number'])
    expect(calls[1].values).toEqual(['07700900123'])
    expect(calls.every((call) => call.neq === 'self')).toBe(true)
  })
})
