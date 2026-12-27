import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * GET /api/widget/bookings-today end to end: the real route, key guard and BOH summary read. Only
 * the database is replaced. Keys and bookings are made up.
 */

type KeyRow = { id: string; name: string; permissions: string[]; rate_limit: number; is_active: boolean; expires_at: string | null }
type BookingRow = Record<string, unknown>

const state = vi.hoisted(() => ({
  keyRows: [] as KeyRow[],
  keyLookupError: null as { message: string } | null,
  bookingRows: [] as BookingRow[],
  bookingError: null as { message: string } | null,
  bookingThrows: false,
  datesAsked: [] as string[],
  // What one date's read does instead of the shared settings above.
  byDate: {} as Record<string, { rows?: BookingRow[]; error?: { message: string }; throws?: boolean }>,
  requestHeaders: new Headers(),
}))

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ headers: async () => state.requestHeaders, cookies: async () => ({ getAll: () => [], set: () => undefined }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'api_keys') {
        const lookup: Record<string, unknown> = {}
        lookup.select = () => lookup
        lookup.eq = () => lookup
        lookup.then = (resolve: (value: unknown) => unknown) =>
          resolve({ data: state.keyLookupError ? null : state.keyRows, error: state.keyLookupError })
        const touch: Record<string, unknown> = {}
        touch.eq = () => touch
        touch.select = () => touch
        touch.maybeSingle = async () => ({ data: { id: 'key-1' }, error: null })
        return { select: () => lookup, update: () => touch }
      }
      if (table === 'api_usage') {
        const count: Record<string, unknown> = {}
        count.eq = () => count
        count.gte = () => count
        count.then = (resolve: (value: unknown) => unknown) => resolve({ count: 0, error: null })
        return { select: () => count, insert: async () => ({ error: null }) }
      }
      if (table === 'table_bookings') {
        const query: Record<string, unknown> = {}
        let date = ''
        query.select = () => query
        query.gte = (_column: string, value: string) => {
          state.datesAsked.push(value)
          date = value
          return query
        }
        query.lte = () => query
        query.or = () => query
        query.order = () => query
        query.range = async (from: number, to: number) => {
          const day = state.byDate[date]
          if (day?.throws ?? state.bookingThrows) throw new Error('connection reset')
          const error = day?.error ?? state.bookingError
          if (error) return { data: null, error }
          return { data: (day?.rows ?? state.bookingRows).slice(from, to + 1), error: null }
        }
        return query
      }
      throw new Error(`Unexpected table in test: ${table}`)
    },
  }),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { GET } from '@/app/api/widget/bookings-today/route'
import { logger } from '@/lib/logger'

const KEY: KeyRow = { id: 'key-1', name: 'desktop widget', permissions: ['read:bookings_summary'], rate_limit: 100, is_active: true, expires_at: null }

function booking(time: string, partySize: number | null, extra: BookingRow = {}): BookingRow {
  return {
    id: '00000000-0000-4000-8000-00000000beef',
    booking_reference: 'TB-SECRET1',
    booking_date: '2026-12-25',
    booking_time: `${time}:00`,
    party_size: partySize,
    status: 'confirmed',
    payment_status: null,
    seated_at: null,
    left_at: null,
    no_show_at: null,
    ...extra,
  }
}

async function call(headers: Record<string, string> = { 'x-api-key': 'anch_test' }): Promise<Response> {
  state.requestHeaders = new Headers(headers)
  return GET(new NextRequest('https://example.test/api/widget/bookings-today', { headers }))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-25T17:42:10.000Z'))
  state.keyRows = [KEY]
  state.keyLookupError = null
  state.bookingRows = [booking('12:00', 2), booking('18:30', 4, { status: 'pending_payment' })]
  state.bookingError = null
  state.bookingThrows = false
  state.datesAsked = []
  state.byDate = {}
  vi.mocked(logger.error).mockClear()
})
afterEach(() => vi.useRealTimers())

describe('GET /api/widget/bookings-today', () => {
  it('answers with exactly the summary fields and nothing about the guest', async () => {
    const response = await call()
    const text = await response.text()
    const body = JSON.parse(text)

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(Object.keys(body).sort()).toEqual(['bookings', 'covers', 'date', 'generatedAt', 'list', 'tomorrow'])
    expect(Object.keys(body.tomorrow).sort()).toEqual(['bookings', 'covers', 'date'])
    for (const item of body.list) expect(Object.keys(item).sort()).toEqual(['partySize', 'time'])
    expect(body).toEqual({
      date: '2026-12-25',
      bookings: 2,
      covers: 6,
      list: [{ time: '12:00', partySize: 2 }, { time: '18:30', partySize: 4 }],
      tomorrow: { date: '2026-12-26', bookings: 2, covers: 6 },
      generatedAt: '2026-12-25T17:42:10.000Z',
    })
    expect(text).not.toContain('beef')
    expect(text).not.toContain('SECRET')
  })

  it('accepts the key as a bearer token', async () => {
    const response = await call({ authorization: 'Bearer anch_test' })
    expect(response.status).toBe(200)
  })

  it('leaves out cancellations and no-shows, however the no-show was recorded', async () => {
    state.bookingRows = [
      booking('12:00', 2),
      booking('13:00', 3, { status: 'cancelled' }),
      booking('14:00', 5, { status: 'no_show' }),
      booking('15:00', 7, { no_show_at: '2026-12-25T15:30:00.000Z' }),
      booking('16:00', 4, { status: 'completed', left_at: '2026-12-25T17:00:00.000Z' }),
    ]

    const body = await (await call()).json()

    expect(body.bookings).toBe(2)
    expect(body.covers).toBe(6)
    expect(body.list).toEqual([{ time: '12:00', partySize: 2 }, { time: '16:00', partySize: 4 }])
  })

  it('answers zeros only when the read succeeded and found nothing', async () => {
    state.bookingRows = []
    const body = await (await call()).json()
    expect(body).toMatchObject({ bookings: 0, covers: 0, list: [], tomorrow: { bookings: 0, covers: 0 } })
  })

  it("counts tomorrow on its own, leaving out lost bookings as today's count does", async () => {
    state.byDate['2026-12-26'] = {
      rows: [
        booking('12:00', 3),
        booking('13:00', 8, { status: 'cancelled' }),
        booking('14:00', 5, { status: 'no_show' }),
        booking('15:00', 7, { no_show_at: '2026-12-26T15:30:00.000Z' }),
        booking('16:00', 6, { status: 'pending_payment' }),
        booking('17:00', 4),
      ],
    }

    const body = await (await call()).json()

    expect(body.tomorrow).toEqual({ date: '2026-12-26', bookings: 3, covers: 13 })
    expect(body).toMatchObject({ date: '2026-12-25', bookings: 2, covers: 6 })
    expect(logger.error).not.toHaveBeenCalled()
  })

  it.each([
    ['the read returns an error', { error: { message: 'database is down' } }],
    ['the read throws', { throws: true }],
    ['the read is cut off', { rows: Array.from({ length: 3001 }, () => booking('12:00', 1)) }],
  ])("keeps today and answers tomorrow as null, never zeros, when tomorrow's: %s", async (_name, fault) => {
    state.byDate['2026-12-26'] = fault

    const response = await call()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.tomorrow).toBeNull()
    expect(body).toMatchObject({ date: '2026-12-25', bookings: 2, covers: 6 })
    expect(body.list).toHaveLength(2)
    expect(logger.error).toHaveBeenCalledWith(
      "[widget/bookings-today] could not load tomorrow's bookings",
      expect.objectContaining({ metadata: { date: '2026-12-26' } })
    )
  })

  it("still fails with an error when only today's read fails", async () => {
    state.byDate['2026-12-25'] = { error: { message: 'database is down' } }

    const response = await call()
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body.error.code).toBe('DATABASE_ERROR')
    expect(body).not.toHaveProperty('tomorrow')
  })

  it.each([
    ['the read returns an error', () => { state.bookingError = { message: 'database is down' } }],
    ['the read throws', () => { state.bookingThrows = true }],
    ['the read is cut off', () => { state.bookingRows = Array.from({ length: 3001 }, () => booking('12:00', 1)) }],
  ])('fails with an error, never zeros, when %s', async (_name, breakIt) => {
    breakIt()

    const response = await call()
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body.success).toBe(false)
    expect(body.error.code).toBeTruthy()
    expect(body).not.toHaveProperty('bookings')
    expect(body).not.toHaveProperty('list')
  })

  it('refuses a request with no key', async () => {
    const response = await call({})
    expect(response.status).toBe(401)
    expect(state.datesAsked).toEqual([])
  })

  it('refuses a key that is not known', async () => {
    state.keyRows = []
    const response = await call()
    expect(response.status).toBe(401)
    expect(state.datesAsked).toEqual([])
  })

  it('refuses a key without the scope', async () => {
    state.keyRows = [{ ...KEY, permissions: ['read:table_bookings', 'read:takings'] }]
    const response = await call()
    expect(response.status).toBe(403)
    expect(state.datesAsked).toEqual([])
  })

  it('opens to a wildcard key, as any ordinary scoped route does', async () => {
    state.keyRows = [{ ...KEY, permissions: ['*'] }]
    const response = await call()
    expect(response.status).toBe(200)
  })

  it('says the key could not be checked when the lookup fails', async () => {
    state.keyLookupError = { message: 'database is down' }
    const response = await call()
    expect(response.status).toBe(503)
  })

  it.each([
    ['late on a summer evening, already tomorrow in London', '2026-07-14T23:30:00.000Z', '2026-07-15', '2026-07-16'],
    ['just before London midnight in summer', '2026-07-14T22:59:59.000Z', '2026-07-14', '2026-07-15'],
    ['late on a winter evening', '2026-12-25T23:59:59.000Z', '2026-12-25', '2026-12-26'],
    ['just after London midnight in winter', '2026-12-26T00:00:00.000Z', '2026-12-26', '2026-12-27'],
    ['the night before the clocks go forward', '2026-03-28T23:30:00.000Z', '2026-03-28', '2026-03-29'],
    ['the night after the clocks go forward', '2026-03-29T23:30:00.000Z', '2026-03-30', '2026-03-31'],
    ['the night before the clocks go back', '2026-10-24T23:30:00.000Z', '2026-10-25', '2026-10-26'],
    ['the night after the clocks go back', '2026-10-25T23:30:00.000Z', '2026-10-25', '2026-10-26'],
    ['the end of a month', '2026-04-30T12:00:00.000Z', '2026-04-30', '2026-05-01'],
    ["New Year's Eve", '2026-12-31T23:30:00.000Z', '2026-12-31', '2027-01-01'],
  ])('reads the London date and the day after: %s', async (_name, instant, expected, next) => {
    vi.setSystemTime(new Date(instant))

    const body = await (await call()).json()

    expect(body.date).toBe(expected)
    expect(body.tomorrow.date).toBe(next)
    expect(state.datesAsked).toEqual([expected, next])
    expect(body.generatedAt).toBe(instant)
  })
})
