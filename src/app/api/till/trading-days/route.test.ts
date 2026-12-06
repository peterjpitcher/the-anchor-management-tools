// GET /api/till/trading-days: opening hours and sales targets for the till (OJ-EPOS).
// The contract under test: the till's own scope with private caching, date validation, hours
// known versus closed, the override over the weekday target, integer pence from the decimal
// text, and a visible 500 when any read fails.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

type Result = { data: unknown; error: unknown }

const SITE_ID = 'site-1'
const results: Record<string, Result> = {}
const calls: Array<{ table: string; method: string; args: unknown[] }> = []

function builder(table: string) {
  const chain: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'in', 'lte', 'gte', 'order', 'limit']) {
    chain[method] = (...args: unknown[]) => {
      calls.push({ table, method, args })
      return chain
    }
  }
  const settle = () => Promise.resolve(results[table] ?? { data: [], error: null })
  chain.maybeSingle = () => settle()
  chain.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) => settle().then(resolve, reject)
  return chain
}

const fromMock = vi.fn((table: string) => builder(table))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({ from: fromMock })),
}))

// Real hour combining, faked reads: each test says what the weekly and special rows are.
const hoursByDate = new Map<string, { weekly: Record<string, unknown> | null; special: Record<string, unknown> | null }>()
let hoursFailure: Error | null = null
vi.mock('@/lib/business-hours/day-hours', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/business-hours/day-hours')>()
  return {
    ...actual,
    loadDayHours: vi.fn(async (start: string, end: string) => {
      if (hoursFailure) throw hoursFailure
      const { eachIsoDateInRange } = await import('@/lib/dateUtils')
      const map = new Map()
      for (const date of eachIsoDateInRange(start, end)) {
        const rows = hoursByDate.get(date) ?? { weekly: null, special: null }
        map.set(
          date,
          actual.combineDayHours(
            date,
            rows.weekly as Parameters<typeof actual.combineDayHours>[1],
            rows.special as Parameters<typeof actual.combineDayHours>[2],
          ),
        )
      }
      return map
    }),
  }
})

let authorized = true
vi.mock('@/lib/api/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/auth')>()
  return {
    ...actual,
    withApiAuth: vi.fn(
      (handler: (req: Request, apiKey: { id: string }) => Promise<Response>, _scopes: string[], req: Request) => {
        if (!authorized) {
          return Promise.resolve(actual.createErrorResponse('Invalid or missing API key', 'UNAUTHORIZED', 401))
        }
        return handler(req, { id: 'test-key' })
      },
    ),
  }
})

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

import { GET } from './route'
import { withApiAuth } from '@/lib/api/auth'
import { logger } from '@/lib/logger'

function makeRequest(query: string) {
  return new NextRequest(`http://localhost/api/till/trading-days${query}`, {
    method: 'GET',
    headers: { 'X-API-Key': 'test-key' },
  })
}

async function fetchDays(query: string) {
  const res = await GET(makeRequest(query))
  const json = await res.json()
  return { res, json }
}

const openRow = (opens: string, closes: string) => ({
  opens,
  closes,
  kitchen_opens: null,
  kitchen_closes: null,
  is_closed: false,
  is_kitchen_closed: true,
})

beforeEach(() => {
  vi.clearAllMocks()
  authorized = true
  hoursFailure = null
  hoursByDate.clear()
  calls.length = 0
  for (const key of Object.keys(results)) delete results[key]
  results.sites = { data: { id: SITE_ID }, error: null }
  results.cashup_targets = { data: [], error: null }
  results.cashup_target_overrides = { data: [], error: null }
})

describe('GET /api/till/trading-days', () => {
  it('asks for the till scope with private caching and is never cached', async () => {
    const { res } = await fetchDays('?from=2026-12-01&to=2026-12-01')

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('etag')).toBeNull()
    expect(vi.mocked(withApiAuth)).toHaveBeenCalledWith(
      expect.any(Function),
      ['read:till_trading_days'],
      expect.anything(),
      { cacheMode: 'private' },
    )
  })

  it('refuses a caller without a key before reading anything', async () => {
    authorized = false
    const res = await GET(makeRequest('?from=2026-12-01&to=2026-12-01'))

    expect(res.status).toBe(401)
    expect(fromMock).not.toHaveBeenCalled()
  })

  it('returns one row per date in order, with the full shape', async () => {
    const { json } = await fetchDays('?from=2026-12-01&to=2026-12-03')

    expect(json.success).toBe(true)
    expect(typeof json.data.generated_at).toBe('string')
    expect(json.data.generated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(json.data.days.map((day: { date: string }) => day.date)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03'])
    expect(Object.keys(json.data.days[0]).sort()).toEqual(
      ['closes', 'date', 'hours_known', 'is_closed', 'kitchen_windows', 'opens', 'target_pence', 'target_source'].sort(),
    )
  })

  describe('validation', () => {
    it.each([
      ['no dates', ''],
      ['a missing to', '?from=2026-12-01'],
      ['an impossible date', '?from=2026-02-30&to=2026-03-02'],
      ['a badly shaped date', '?from=1/12/2026&to=2026-12-02'],
      ['a reversed range', '?from=2026-12-10&to=2026-12-01'],
      ['a 63 day range', '?from=2026-12-01&to=2027-02-01'],
    ])('gives 400 VALIDATION_ERROR for %s', async (_label, query) => {
      const { res, json } = await fetchDays(query)

      expect(res.status).toBe(400)
      expect(json.success).toBe(false)
      expect(json.error.code).toBe('VALIDATION_ERROR')
      expect(fromMock).not.toHaveBeenCalled()
    })

    it('accepts exactly 62 days', async () => {
      const { res, json } = await fetchDays('?from=2026-12-01&to=2027-01-31')

      expect(res.status).toBe(200)
      expect(json.data.days).toHaveLength(62)
    })
  })

  describe('hours', () => {
    it('says hours are unknown, not closed, when no hours apply', async () => {
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(json.data.days[0]).toMatchObject({ hours_known: false, is_closed: false, opens: null, closes: null })
    })

    it('says a day is closed when special hours close it', async () => {
      hoursByDate.set('2026-12-25', {
        weekly: openRow('12:00:00', '23:00:00'),
        special: { ...openRow('12:00', '23:00'), opens: null, closes: null, is_closed: true },
      })
      const { json } = await fetchDays('?from=2026-12-25&to=2026-12-25')

      expect(json.data.days[0]).toMatchObject({ hours_known: true, is_closed: true })
    })

    it('gives HH:MM clock times for an open day', async () => {
      hoursByDate.set('2026-12-01', { weekly: openRow('12:00:00', '23:00:00'), special: null })
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(json.data.days[0]).toMatchObject({ hours_known: true, is_closed: false, opens: '12:00', closes: '23:00' })
    })

    it('passes a close after midnight through as stored', async () => {
      hoursByDate.set('2026-12-31', { weekly: openRow('12:00:00', '23:00:00'), special: openRow('18:00', '01:30') })
      const { json } = await fetchDays('?from=2026-12-31&to=2026-12-31')

      expect(json.data.days[0]).toMatchObject({ hours_known: true, is_closed: false, opens: '18:00', closes: '01:30' })
    })
  })

  describe('kitchen windows', () => {
    const kitchenRow = (extra: Record<string, unknown> = {}) => ({
      opens: '12:00:00',
      closes: '00:30:00',
      kitchen_opens: '12:00:00',
      kitchen_closes: '21:00:00',
      is_closed: false,
      is_kitchen_closed: false,
      schedule_config: null,
      ...extra,
    })
    const sitting = (starts_at: string, ends_at: string) => ({ name: 'Service', starts_at, ends_at, capacity: 20, booking_type: 'food' })

    it('is null, never empty, when hours are unknown', async () => {
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(json.data.days[0]).toMatchObject({ hours_known: false, kitchen_windows: null })
    })

    it('is empty on a closed day and on a kitchen-closed day', async () => {
      hoursByDate.set('2026-12-01', { weekly: kitchenRow(), special: kitchenRow({ is_closed: true }) })
      hoursByDate.set('2026-12-02', { weekly: kitchenRow(), special: kitchenRow({ is_kitchen_closed: true }) })
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-02')

      expect(json.data.days[0]).toMatchObject({ hours_known: true, is_closed: true, kitchen_windows: [] })
      expect(json.data.days[1]).toMatchObject({ hours_known: true, is_closed: false, opens: '12:00', closes: '00:30', kitchen_windows: [] })
    })

    it('sends a split day as two HH:MM windows in order, leaving the other fields as they were', async () => {
      hoursByDate.set('2026-12-01', {
        weekly: kitchenRow({ schedule_config: [sitting('17:00:00', '21:00:00'), sitting('12:00:00', '15:00:00')] }),
        special: null,
      })
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(json.data.days[0]).toEqual({
        date: '2026-12-01',
        hours_known: true,
        is_closed: false,
        opens: '12:00',
        closes: '00:30',
        kitchen_windows: [
          { opens: '12:00', closes: '15:00' },
          { opens: '17:00', closes: '21:00' },
        ],
        target_pence: null,
        target_source: null,
      })
      for (const window of json.data.days[0].kitchen_windows) {
        expect(window.opens).toMatch(/^\d{2}:\d{2}$/)
        expect(window.closes).toMatch(/^\d{2}:\d{2}$/)
      }
    })

    it('is parsed by the till\'s schema shapes (HH:MM pairs, nullable list)', async () => {
      hoursByDate.set('2026-12-01', { weekly: kitchenRow(), special: null })
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-02')
      const clockTime = /^([01]\d|2[0-3]):[0-5]\d$/

      for (const day of json.data.days as Array<{ kitchen_windows: Array<{ opens: string; closes: string }> | null }>) {
        expect(day.kitchen_windows === null || Array.isArray(day.kitchen_windows)).toBe(true)
        for (const window of day.kitchen_windows ?? []) {
          expect(window.opens).toMatch(clockTime)
          expect(window.closes).toMatch(clockTime)
        }
      }
    })
  })

  describe('targets', () => {
    it('uses a date override over the weekday target', async () => {
      // 2026-12-05 is a Saturday (day_of_week 6).
      results.cashup_targets = { data: [{ day_of_week: 6, effective_from: '2026-01-01', target_amount: 900 }], error: null }
      results.cashup_target_overrides = { data: [{ target_date: '2026-12-05', target_amount: 1500 }], error: null }
      const { json } = await fetchDays('?from=2026-12-05&to=2026-12-05')

      expect(json.data.days[0]).toMatchObject({ target_pence: 150000, target_source: 'date' })
    })

    it('uses the newest weekday target in force on each date', async () => {
      // Sundays (day_of_week 0) either side of a new target starting 2026-12-10, rows newest first.
      results.cashup_targets = {
        data: [
          { day_of_week: 0, effective_from: '2026-12-10', target_amount: 2000 },
          { day_of_week: 0, effective_from: '2026-06-01', target_amount: 1800 },
          { day_of_week: 0, effective_from: '2026-01-01', target_amount: 1000 },
        ],
        error: null,
      }
      const { json } = await fetchDays('?from=2026-12-06&to=2026-12-13')
      const byDate = Object.fromEntries(json.data.days.map((day: { date: string }) => [day.date, day]))

      expect(byDate['2026-12-06']).toMatchObject({ target_pence: 180000, target_source: 'weekday' })
      expect(byDate['2026-12-13']).toMatchObject({ target_pence: 200000, target_source: 'weekday' })
      // Weekdays with no row of their own get nothing.
      expect(byDate['2026-12-07']).toMatchObject({ target_pence: null, target_source: null })
      // The weekday read stops at the end of the range and asks for the right weekdays.
      expect(calls).toContainEqual({ table: 'cashup_targets', method: 'lte', args: ['effective_from', '2026-12-13'] })
      expect(calls).toContainEqual({ table: 'cashup_targets', method: 'eq', args: ['site_id', SITE_ID] })
    })

    it('works out the weekday from the calendar date across the October clock change', async () => {
      // 2026-10-25 is the Sunday the clocks go back.
      results.cashup_targets = { data: [{ day_of_week: 0, effective_from: '2026-01-01', target_amount: 1000 }], error: null }
      const { json } = await fetchDays('?from=2026-10-24&to=2026-10-26')
      const sources = json.data.days.map((day: { target_source: string | null }) => day.target_source)

      expect(sources).toEqual([null, 'weekday', null])
    })

    it('gives a null target when none applies', async () => {
      results.cashup_targets = { data: [{ day_of_week: 2, effective_from: '2027-01-01', target_amount: 500 }], error: null }
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(json.data.days[0]).toMatchObject({ target_pence: null, target_source: null })
    })

    it('gives null targets when there is no site row, and still gives hours', async () => {
      results.sites = { data: null, error: null }
      hoursByDate.set('2026-12-01', { weekly: openRow('12:00', '23:00'), special: null })
      const { res, json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(res.status).toBe(200)
      expect(json.data.days[0]).toMatchObject({ hours_known: true, target_pence: null, target_source: null })
    })

    it.each([
      ['"5.50"', '5.50', 550],
      ['5.5 as a number', 5.5, 550],
      ['"1200"', '1200', 120000],
      ['1200 as a number', 1200, 120000],
      ['"0.07"', '0.07', 7],
      ['"1234.5"', '1234.5', 123450],
    ])('turns %s pounds into integer pence', async (_label, amount, pence) => {
      results.cashup_target_overrides = { data: [{ target_date: '2026-12-01', target_amount: amount }], error: null }
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(json.data.days[0].target_pence).toBe(pence)
      expect(Number.isInteger(json.data.days[0].target_pence)).toBe(true)
    })

    it('gives no target for a null amount, with both fields null together', async () => {
      results.cashup_target_overrides = { data: [{ target_date: '2026-12-01', target_amount: null }], error: null }
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(json.data.days[0]).toMatchObject({ target_pence: null, target_source: null })
    })

    it.each([
      ['0 as a number', 0],
      ['"0.00"', '0.00'],
      ['"0"', '0'],
    ])('treats a weekday target of %s as no target, as AMS does', async (_label, amount) => {
      // 2026-12-01 is a Tuesday (day_of_week 2).
      results.cashup_targets = { data: [{ day_of_week: 2, effective_from: '2026-01-01', target_amount: amount }], error: null }
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(json.data.days[0]).toMatchObject({ target_pence: null, target_source: null })
    })

    it('treats an override of 0 as clearing the date, without falling back to the weekday row', async () => {
      results.cashup_targets = { data: [{ day_of_week: 2, effective_from: '2026-01-01', target_amount: 900 }], error: null }
      results.cashup_target_overrides = { data: [{ target_date: '2026-12-01', target_amount: 0 }], error: null }
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-08')

      expect(json.data.days[0]).toMatchObject({ date: '2026-12-01', target_pence: null, target_source: null })
      // The next Tuesday, with no override, still takes the weekday row.
      expect(json.data.days[7]).toMatchObject({ date: '2026-12-08', target_pence: 90000, target_source: 'weekday' })
    })

    it('treats a negative amount as no target', async () => {
      results.cashup_target_overrides = { data: [{ target_date: '2026-12-01', target_amount: -5 }], error: null }
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(json.data.days[0]).toMatchObject({ target_pence: null, target_source: null })
    })

    it('always gives target_pence and target_source null together', async () => {
      results.cashup_targets = {
        data: [
          { day_of_week: 2, effective_from: '2026-01-01', target_amount: 0 },
          { day_of_week: 3, effective_from: '2026-01-01', target_amount: 650 },
        ],
        error: null,
      }
      results.cashup_target_overrides = {
        data: [
          { target_date: '2026-12-03', target_amount: 0 },
          { target_date: '2026-12-04', target_amount: null },
          { target_date: '2026-12-05', target_amount: '1.5' },
        ],
        error: null,
      }
      const { json } = await fetchDays('?from=2026-12-01&to=2026-12-07')

      for (const day of json.data.days as Array<{ target_pence: number | null; target_source: string | null }>) {
        expect(day.target_pence === null).toBe(day.target_source === null)
      }
      expect(json.data.days[1]).toMatchObject({ date: '2026-12-02', target_pence: 65000, target_source: 'weekday' })
      expect(json.data.days[4]).toMatchObject({ date: '2026-12-05', target_pence: 150, target_source: 'date' })
    })

    it('treats a missing overrides table as no overrides', async () => {
      results.cashup_targets = { data: [{ day_of_week: 2, effective_from: '2026-01-01', target_amount: 700 }], error: null }
      results.cashup_target_overrides = {
        data: null,
        error: { code: 'PGRST205', message: "Could not find the table 'public.cashup_target_overrides' in the schema cache" },
      }
      const { res, json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(res.status).toBe(200)
      expect(json.data.days[0]).toMatchObject({ target_pence: 70000, target_source: 'weekday' })
    })
  })

  describe('a failing dependency gives a visible 500', () => {
    it.each([
      ['the site read', 'sites'],
      ['the weekday targets read', 'cashup_targets'],
    ])('when %s fails', async (_label, table) => {
      results[table] = { data: null, error: { code: '08006', message: 'connection failure' } }
      const { res, json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(res.status).toBe(500)
      expect(json.success).toBe(false)
      expect(json.error.code).toBe('INTERNAL_ERROR')
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
        'Failed to load till trading days',
        expect.objectContaining({ metadata: expect.objectContaining({ code: '08006', message: 'connection failure' }) }),
      )
    })

    it('when the overrides read fails for a reason other than a missing table', async () => {
      results.cashup_target_overrides = {
        data: null,
        error: { code: '42501', message: 'permission denied for table cashup_target_overrides' },
      }
      const { res, json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(res.status).toBe(500)
      expect(json.error.code).toBe('INTERNAL_ERROR')
    })

    it('when the hours read fails', async () => {
      hoursFailure = new Error('Could not read special hours: timeout')
      const { res, json } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(res.status).toBe(500)
      expect(json.error.code).toBe('INTERNAL_ERROR')
      expect(vi.mocked(logger.error)).toHaveBeenCalled()
    })

    it('when a stored amount is not a plain amount', async () => {
      results.cashup_target_overrides = { data: [{ target_date: '2026-12-01', target_amount: '12.345' }], error: null }
      const { res } = await fetchDays('?from=2026-12-01&to=2026-12-01')

      expect(res.status).toBe(500)
    })
  })
})
