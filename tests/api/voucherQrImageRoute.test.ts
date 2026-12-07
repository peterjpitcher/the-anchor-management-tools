import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const CODE = '0123456789abcdef0123456789abcdef'

const state = vi.hoisted(() => ({
  known: new Set<string>(),
  reads: [] as Array<{ column: string; value: unknown }>,
  error: null as unknown,
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table !== 'vouchers') throw new Error(`Unexpected table: ${table}`)
      const query: Record<string, unknown> = {}
      let value: unknown
      query.select = () => query
      query.eq = (column: string, v: unknown) => {
        state.reads.push({ column, value: v })
        value = v
        return query
      }
      query.maybeSingle = async () => ({
        data: state.error ? null : state.known.has(String(value)) ? { id: 'voucher-1' } : null,
        error: state.error,
      })
      return query
    },
  }),
}))

let ip = 0
const request = (ipAddress = `10.1.0.${++ip}`) =>
  new NextRequest('https://management.example.com/api/vouchers/qr/x', { headers: { 'x-forwarded-for': ipAddress } })
const context = (code: string) => ({ params: Promise.resolve({ code }) })

beforeEach(() => {
  state.known = new Set([CODE])
  state.reads = []
  state.error = null
})

describe('GET /api/vouchers/qr/[code]', () => {
  it('gives a png for a known code, with the headers', async () => {
    const { GET } = await import('@/app/api/vouchers/qr/[code]/route')
    const response = await GET(request(), context(CODE))

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('image/png')
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=86400')
    const bytes = Buffer.from(await response.arrayBuffer())
    expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(state.reads).toEqual([{ column: 'qr_code', value: CODE }])
  })

  it('accepts the .png suffix and upper case', async () => {
    const { GET } = await import('@/app/api/vouchers/qr/[code]/route')
    expect((await GET(request(), context(`${CODE}.png`))).status).toBe(200)
    expect((await GET(request(), context(CODE.toUpperCase()))).status).toBe(200)
  })

  it('answers 404 with no body for an unknown code', async () => {
    const { GET } = await import('@/app/api/vouchers/qr/[code]/route')
    const response = await GET(request(), context('f'.repeat(32)))
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('')
  })

  it.each([['a voucher number', 'AN-2612-0001'], ['31 characters', CODE.slice(1)], ['33 characters', `${CODE}0`], ['non-hex', 'g'.repeat(32)]])(
    'answers 404 for %s without reading the database',
    async (_label, segment) => {
      const { GET } = await import('@/app/api/vouchers/qr/[code]/route')
      const response = await GET(request(), context(segment))
      expect(response.status).toBe(404)
      expect(state.reads).toEqual([])
    }
  )

  it('fails with a 500 and does not log the code when the database fails', async () => {
    state.error = { message: 'boom' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { GET } = await import('@/app/api/vouchers/qr/[code]/route')
    const response = await GET(request(), context(CODE))
    expect(response.status).toBe(500)
    expect(JSON.stringify(spy.mock.calls)).not.toContain(CODE)
    spy.mockRestore()
  })

  it('answers 429 on the 61st request in a minute from one address', async () => {
    const { GET } = await import('@/app/api/vouchers/qr/[code]/route')
    const statuses: number[] = []
    for (let i = 0; i < 61; i += 1) {
      statuses.push((await GET(request('10.77.0.1'), context(CODE))).status)
    }
    expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true)
    expect(statuses[60]).toBe(429)
    // Sixty real QR images are drawn here, one after another. Under coverage on a CI runner that
    // takes longer than the default 5 seconds (it timed out on main, 7 December 2026), so this
    // test has its own limit. Nothing is being waited for: the work itself is slow.
  }, 30_000)
})
