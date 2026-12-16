import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { keyOnlyAdminClient, keyState } from '../helpers/slipSupabase'

/**
 * A19 / W1: GET /api/external/voucher-terms, the website's voucher terms page. The real key guard runs
 * (the key lookup is faked) with the same `read:menu` scope the menu route needs; the three voucher
 * tables are stand-ins.
 */

const WEBSITE_KEY = { id: 'key-2', name: 'Website', permissions: ['read:menu', 'read:events'], rate_limit: 100000, is_active: true, expires_at: null }

const data = vi.hoisted(() => ({
  versions: [] as Array<Record<string, unknown>>,
  types: [] as Array<Record<string, unknown>>,
  carriedVersions: [] as string[],
  fail: null as null | 'terms_versions' | 'voucher_types' | 'vouchers',
  voucherQueries: [] as Array<Array<[string, unknown]>>,
  orders: [] as Array<[string, string]>,
}))

vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-api-key': 'secret-key' }) }))
vi.mock('@/lib/supabase/admin', async () => {
  const helpers = await import('../helpers/slipSupabase')
  return {
    createAdminClient: () =>
      helpers.keyOnlyAdminClient((table) => {
        if (!['terms_versions', 'voucher_types', 'vouchers'].includes(table)) return null
        const filters: Array<[string, unknown]> = []
        const query: Record<string, unknown> = {}
        query.select = () => query
        query.eq = (column: string, value: unknown) => {
          filters.push([column, value])
          return query
        }
        query.order = (column: string) => {
          data.orders.push([table, column])
          return query
        }
        query.limit = () => query
        query.then = (resolve: (value: unknown) => unknown) => {
          if (data.fail === table) return resolve({ data: null, error: { message: 'boom' } })
          if (table === 'terms_versions') return resolve({ data: data.versions, error: null })
          if (table === 'voucher_types') return resolve({ data: data.types, error: null })
          data.voucherQueries.push(filters)
          const version = filters.find(([column]) => column === 'terms_version')?.[1] as string
          return resolve({ data: data.carriedVersions.includes(version) ? [{ id: 'v' }] : [], error: null })
        }
        return query
      }),
  }
})

const request = () =>
  new NextRequest('https://management.example.com/api/external/voucher-terms', { method: 'GET', headers: { 'x-api-key': 'secret-key' } })

const clauses = (heading: string) => [
  { heading: 'Voucher entitlement', body: 'This voucher may only be used for the entitlement printed on it.' },
  { heading, body: 'The Anchor&rsquo;s way &amp; the rule, &pound;5.' },
]

beforeEach(() => {
  keyState.rows = [WEBSITE_KEY]
  data.versions = [
    { version: 'v2.1', effective_from: '2026-12-15', clauses: clauses('Invalid vouchers') },
    { version: 'v2.0', effective_from: '2026-07-30', clauses: clauses('Old heading') },
    { version: 'v1.0', effective_from: '2026-01-01', clauses: clauses('Older heading') },
  ]
  data.types = [
    {
      id: 'free-drink',
      cover_title: 'Free drink voucher',
      copy: { prize: 'A drink on us' },
      entitlement_html: '<p>This voucher may be exchanged for one of the following:</p><ul><li>One pint</li><li>One regular soft drink</li></ul><p>Doubles &amp; cocktails are excluded.</p>',
      sort_order: 1,
    },
    {
      id: 'return-10',
      cover_title: '10% off your food',
      copy: { prize: '10% off your food' },
      entitlement_html: '<p>This voucher gives 10% off the food bill.</p>',
      sort_order: 10,
    },
  ]
  data.carriedVersions = []
  data.fail = null
  data.voucherQueries = []
  data.orders = []
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/external/voucher-terms', () => {
  it('answers the version in force, its clauses decoded, and every active type with its entitlement as blocks', async () => {
    const { GET } = await import('@/app/api/external/voucher-terms/route')
    const response = await GET(request())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({
      success: true,
      data: {
        version: 'v2.1',
        effectiveFrom: '2026-12-15',
        clauses: [
          { heading: 'Voucher entitlement', body: 'This voucher may only be used for the entitlement printed on it.' },
          { heading: 'Invalid vouchers', body: 'The Anchor’s way & the rule, £5.' },
        ],
        types: [
          {
            id: 'free-drink',
            title: 'Free drink voucher',
            prize: 'A drink on us',
            entitlement: [
              { type: 'paragraph', text: 'This voucher may be exchanged for one of the following:' },
              { type: 'list', items: ['One pint', 'One regular soft drink'] },
              { type: 'paragraph', text: 'Doubles & cocktails are excluded.' },
            ],
          },
          { id: 'return-10', title: '10% off your food', prize: '10% off your food', entitlement: [{ type: 'paragraph', text: 'This voucher gives 10% off the food bill.' }] },
        ],
        olderVersions: [],
      },
    })
  })

  it('reads the newest version first, in the order batch generation uses', async () => {
    const { GET } = await import('@/app/api/external/voucher-terms/route')
    await GET(request())
    expect(data.orders.filter(([table]) => table === 'terms_versions')).toEqual([['terms_versions', 'effective_from'], ['terms_versions', 'created_at']])
  })

  it('lists an older version only while an issued voucher still carries it', async () => {
    data.carriedVersions = ['v2.0']
    const { GET } = await import('@/app/api/external/voucher-terms/route')
    const body = await (await GET(request())).json()
    expect(body.data.olderVersions).toEqual([
      { version: 'v2.0', effectiveFrom: '2026-07-30', clauses: [
        { heading: 'Voucher entitlement', body: 'This voucher may only be used for the entitlement printed on it.' },
        { heading: 'Old heading', body: 'The Anchor’s way & the rule, £5.' },
      ] },
    ])
    expect(data.voucherQueries).toEqual([
      [['terms_version', 'v2.0'], ['status', 'issued']],
      [['terms_version', 'v1.0'], ['status', 'issued']],
    ])
  })

  it('has no older versions when it is the only version', async () => {
    data.versions = [data.versions[0]]
    const { GET } = await import('@/app/api/external/voucher-terms/route')
    const body = await (await GET(request())).json()
    expect(body.data.olderVersions).toEqual([])
    expect(data.voucherQueries).toHaveLength(0)
  })

  it('serves with a public cache header like the menu route', async () => {
    const { GET } = await import('@/app/api/external/voucher-terms/route')
    const response = await GET(request())
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=60, stale-while-revalidate=120')
  })

  it.each(['terms_versions', 'voucher_types', 'vouchers'] as const)('fails closed with a 500 and no data when %s cannot be read', async (table) => {
    data.fail = table
    data.carriedVersions = ['v2.0']
    const { GET } = await import('@/app/api/external/voucher-terms/route')
    const response = await GET(request())
    const body = await response.json()
    expect(response.status).toBe(500)
    expect(body.success).toBe(false)
    expect(body.data).toBeUndefined()
  })

  it('answers 404 when no terms are published', async () => {
    data.versions = []
    const { GET } = await import('@/app/api/external/voucher-terms/route')
    expect((await GET(request())).status).toBe(404)
  })

  it('refuses a key without the menu read scope, and no key at all', async () => {
    const { GET } = await import('@/app/api/external/voucher-terms/route')
    keyState.rows = [{ ...WEBSITE_KEY, permissions: ['read:events'] }]
    expect((await GET(request())).status).toBe(403)
    keyState.rows = []
    expect((await GET(request())).status).toBe(401)
  })
})
