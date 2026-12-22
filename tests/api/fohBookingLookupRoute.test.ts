import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Each chain records its calls and answers with the rows set for its table.
const calls: Array<{ table: string; method: string; args: unknown[] }> = []
let rowsByTable: Record<string, unknown[]> = {}

function makeChain(table: string): unknown {
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop) {
      if (prop === 'then') {
        const result = { data: rowsByTable[table] ?? [], error: null }
        return (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve)
      }
      return (...args: unknown[]) => {
        calls.push({ table, method: String(prop), args })
        return proxy
      }
    },
  }
  const proxy = new Proxy({}, handler)
  return proxy
}

vi.mock('@/lib/foh/api-auth', () => ({
  requireFohPermission: vi.fn(),
  getLondonDateIso: vi.fn(() => '2026-12-19'),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { requireFohPermission } from '@/lib/foh/api-auth'
import { GET } from '@/app/api/foh/booking-lookup/route'

function get(q: string) {
  return GET(new NextRequest(`http://localhost/api/foh/booking-lookup?q=${encodeURIComponent(q)}`))
}

describe('GET /api/foh/booking-lookup', () => {
  beforeEach(() => {
    calls.length = 0
    rowsByTable = {}
    vi.mocked(requireFohPermission).mockResolvedValue({
      ok: true,
      supabase: { from: (table: string) => makeChain(table) },
    } as never)
  })

  it('needs table_bookings view and passes a refusal on', async () => {
    vi.mocked(requireFohPermission).mockResolvedValue({ ok: false, response: new Response('Forbidden', { status: 403 }) } as never)
    const response = await get('TB-1A2B3C4D')
    expect(response.status).toBe(403)
    expect(requireFohPermission).toHaveBeenCalledWith('view')
    expect(calls).toHaveLength(0)
  })

  it('finds a booking by reference on any date', async () => {
    rowsByTable.table_bookings = [
      { id: 'b1', booking_reference: 'TB-1A2B3C4D', booking_date: '2027-01-03', booking_time: '19:00:00', party_size: 4, status: 'confirmed', customer: { first_name: 'Ann', last_name: 'Lee' } },
    ]
    const body = await (await get('1a2b3c4d')).json()

    expect(body.data).toEqual([
      { id: 'b1', booking_reference: 'TB-1A2B3C4D', booking_date: '2027-01-03', booking_time: '19:00:00', party_size: 4, status: 'confirmed', guest_name: 'Ann Lee' },
    ])
    const inCall = calls.find((call) => call.table === 'table_bookings' && call.method === 'in')
    expect(inCall?.args[0]).toBe('booking_reference')
    expect(inCall?.args[1]).toContain('TB-1A2B3C4D')
    // No date filter on a reference search.
    expect(calls.some((call) => call.method === 'gte')).toBe(false)
  })

  it('finds a guest\'s bookings from yesterday on by the number they give', async () => {
    rowsByTable.customers = [{ id: 'c1' }]
    rowsByTable.table_bookings = [
      { id: 'b2', booking_reference: 'TB-2', booking_date: '2026-12-20', booking_time: '12:00:00', party_size: 2, status: 'confirmed', customer: null },
    ]
    const body = await (await get('07700 900123')).json()

    expect(body.data.map((row: { id: string }) => row.id)).toEqual(['b2'])
    const customerFilter = calls.find((call) => call.table === 'customers' && call.method === 'or')
    expect(String(customerFilter?.args[0])).toContain('+447700900123')
    expect(calls.find((call) => call.table === 'table_bookings' && call.method === 'in')?.args).toEqual(['customer_id', ['c1']])
    expect(calls.find((call) => call.table === 'table_bookings' && call.method === 'gte')?.args).toEqual(['booking_date', '2026-12-18'])
  })

  it('answers an unknown number with no bookings and reads no bookings', async () => {
    rowsByTable.customers = []
    const body = await (await get('07700 900999')).json()
    expect(body.data).toEqual([])
    expect(calls.some((call) => call.table === 'table_bookings')).toBe(false)
  })

  it('refuses something that is neither a reference nor a number', async () => {
    const response = await get('a')
    expect(response.status).toBe(400)
  })
})
