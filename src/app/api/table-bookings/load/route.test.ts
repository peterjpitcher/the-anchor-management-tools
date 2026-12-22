import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { createFakeDb, type FakeDb } from '../../../../../tests/helpers/fakeSupabaseDb'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

// Keep createApiResponse / createErrorResponse real; only bypass the API-key layer.
vi.mock('@/lib/api/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/auth')>()
  return {
    ...actual,
    withApiAuth: vi.fn(
      (
        handler: (req: Request, apiKey: { id: string }) => Promise<Response>,
        _scopes: string[],
        req: Request
      ) => handler(req, { id: 'test-key' })
    ),
  }
})

vi.mock('@/lib/table-bookings/load', () => ({
  getBookingLoadForDate: vi.fn(),
  getPacingSettings: vi.fn(),
  toPublicPacingSettings: vi.fn((s) => ({
    busy_threshold_covers: s.busyThresholdCovers,
    filling_threshold_covers: s.fillingThresholdCovers,
    window_minutes: s.windowMinutes,
  })),
}))

vi.mock('@/lib/table-bookings/kitchen-pacing', () => ({
  getKitchenPacingSettings: vi.fn(),
  getKitchenPacingOverrideForDate: vi.fn(),
  resolveKitchenCeiling: vi.fn(),
  isSundayDate: vi.fn(),
}))

import { GET } from './route'
import { withApiAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { getBookingLoadForDate, getPacingSettings } from '@/lib/table-bookings/load'
import {
  getKitchenPacingOverrideForDate,
  getKitchenPacingSettings,
  isSundayDate,
  resolveKitchenCeiling,
} from '@/lib/table-bookings/kitchen-pacing'
import { PARTY_SIZE_INPUT_CEILING } from '@/lib/table-bookings/party-limit'

const PACING_SETTINGS = {
  busyThresholdCovers: 30,
  fillingThresholdCovers: 20,
  windowMinutes: 60,
}

const KITCHEN_SETTINGS = {
  enabled: true,
  windowMinutes: 30,
  paceCoversRegular: 25,
  paceCoversSunday: 20,
  walkInReserveRegular: 6,
  walkInReserveSunday: 4,
}

const BOOKINGS = [{ time: '19:00', covers: 4 }]

// The database's slot answer the legacy `slots` are now derived from.
const SQL_ANSWER = {
  contract_version: 1,
  calculation_state: 'complete',
  slots: [
    { time: '18:00', state: 'available', high_chairs_remaining: 2 },
    { time: '18:15', state: 'available', high_chairs_remaining: 1 },
    { time: '18:30', state: 'unavailable', reason_code: 'no_table', high_chairs_remaining: 0 },
  ],
}

let db: FakeDb
let rpcCalls: Array<{ name: string; args: Record<string, unknown> }>
let availabilityAnswer: { data: unknown; error: unknown }

function makeRequest(query: string | null) {
  const url =
    query === null
      ? 'http://localhost/api/table-bookings/load'
      : `http://localhost/api/table-bookings/load?${query}`
  return new NextRequest(url, { method: 'GET', headers: { 'X-API-Key': 'test-key' } })
}

function availabilityCalls() {
  return rpcCalls.filter((call) => call.name === 'check_table_availability_v06')
}

beforeEach(() => {
  vi.clearAllMocks()
  db = createFakeDb()
  rpcCalls = []
  availabilityAnswer = { data: SQL_ANSWER, error: null }
  db.onRpc((name, args) => {
    rpcCalls.push({ name, args })
    if (name === 'check_table_availability_v06') return availabilityAnswer as never
    if (name === 'resolve_table_booking_deposit') {
      return { data: { ok: true, required: false, amount: 0, rule: 'none' }, error: null }
    }
    if (name === 'get_booking_period_for_date') return { data: null, error: null }
    throw new Error(`Unexpected rpc ${name}`)
  })
  ;(createAdminClient as unknown as ReturnType<typeof vi.fn>).mockReturnValue(db.client)
  vi.mocked(getPacingSettings).mockResolvedValue(PACING_SETTINGS)
  vi.mocked(getBookingLoadForDate).mockResolvedValue(BOOKINGS)
  vi.mocked(getKitchenPacingSettings).mockResolvedValue(KITCHEN_SETTINGS as never)
  vi.mocked(getKitchenPacingOverrideForDate).mockResolvedValue(null)
  vi.mocked(resolveKitchenCeiling).mockReturnValue(19)
  vi.mocked(isSundayDate).mockReturnValue(false)
})

describe('GET /api/table-bookings/load', () => {
  it('returns 400 for a missing/invalid date', async () => {
    const res = await GET(makeRequest(null))
    expect(res.status).toBe(400)
  })

  it('preserves the existing response fields unchanged', async () => {
    const res = await GET(makeRequest('date=2026-07-06'))
    expect(res.status).toBe(200)
    const json = await res.json()

    expect(json.success).toBe(true)
    expect(json.data.date).toBe('2026-07-06')
    expect(json.data.window_minutes).toBe(60)
    expect(json.data.busy_threshold_covers).toBe(30)
    expect(json.data.filling_threshold_covers).toBe(20)
    expect(json.data.bookings).toEqual(BOOKINGS)
    expect(json.data.table_availability).toBeNull()
  })

  it('enforces the read:table_bookings API scope and serves the chair figure no-store', async () => {
    const res = await GET(makeRequest('date=2026-07-06'))
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(vi.mocked(withApiAuth)).toHaveBeenCalledWith(
      expect.any(Function),
      ['read:table_bookings'],
      expect.anything()
    )
  })

  it('keeps the capacity object', async () => {
    const json = await (await GET(makeRequest('date=2026-07-06'))).json()
    expect(json.data.capacity).toEqual({
      enabled: true,
      window_minutes: 30,
      ceiling_covers: 19,
      walk_in_reserve: 6,
    })
  })

  it('uses the Sunday walk-in reserve on a Sunday', async () => {
    vi.mocked(isSundayDate).mockReturnValue(true)
    const json = await (await GET(makeRequest('date=2026-07-05'))).json()
    expect(json.data.capacity.walk_in_reserve).toBe(4)
    expect(isSundayDate).toHaveBeenCalledWith('2026-07-05')
  })

  it("derives the legacy slots from the database's answer for a party of two when none is given", async () => {
    const json = await (await GET(makeRequest('date=2026-07-06'))).json()

    expect(json.data.slots).toEqual([
      { time: '18:00', covers: 0, remaining: 19, high_chairs_remaining: 2 },
      { time: '18:15', covers: 0, remaining: 19, high_chairs_remaining: 1 },
      { time: '18:30', covers: 19, remaining: 0, high_chairs_remaining: 0 },
    ])
    expect(availabilityCalls()).toHaveLength(1)
    expect(availabilityCalls()[0].args).toMatchObject({ p_party_size: 2, p_purpose: 'food', p_channel: 'online' })
    // The old JavaScript model read bookings, holds and chair inventory itself; now nothing but the
    // bookings list (one read, mocked here) reaches a table.
    expect(db.rows('table_bookings')).toHaveLength(0)
  })

  it('reuses the main answer for the legacy slots when a food party is given', async () => {
    const json = await (await GET(makeRequest('date=2026-07-06&party_size=4'))).json()

    expect(availabilityCalls()).toHaveLength(1)
    expect(availabilityCalls()[0].args).toMatchObject({ p_party_size: 4, p_purpose: 'food' })
    expect(json.data.table_availability).toEqual(SQL_ANSWER)
    expect(json.data.slots.map((slot: { time: string }) => slot.time)).toEqual(['18:00', '18:15', '18:30'])
  })

  it('asks a separate food answer for the legacy slots when the question is drinks or outside', async () => {
    await GET(makeRequest('date=2026-07-06&party_size=4&purpose=drinks'))
    expect(availabilityCalls().map((call) => [call.args.p_party_size, call.args.p_purpose])).toEqual([
      [4, 'drinks'],
      [2, 'food'],
    ])
  })

  it('answers no legacy slots when the database could not work them out, rather than guessing', async () => {
    availabilityAnswer = { data: null, error: { message: 'boom' } }
    const json = await (await GET(makeRequest('date=2026-07-06'))).json()
    expect(json.data.slots).toEqual([])
    expect(json.data.capacity.enabled).toBe(true)
  })

  it('clamps the high chair count to 0..2', async () => {
    await GET(makeRequest('date=2026-07-06&party_size=4&high_chair_count=9'))
    expect(availabilityCalls()[0].args).toMatchObject({ p_high_chair_count: 2 })

    rpcCalls = []
    await GET(makeRequest('date=2026-07-06&party_size=4&high_chair_count=-3'))
    expect(availabilityCalls()[0].args).toMatchObject({ p_high_chair_count: 0 })
  })

  it('clamps the party size to the input ceiling', async () => {
    const json = await (await GET(makeRequest('date=2026-07-06&party_size=99999'))).json()
    expect(availabilityCalls()[0].args).toMatchObject({ p_party_size: PARTY_SIZE_INPUT_CEILING })
    expect(rpcCalls.find((call) => call.name === 'resolve_table_booking_deposit')?.args).toMatchObject({
      p_party_size: PARTY_SIZE_INPUT_CEILING,
    })
    expect(json.data.slots[0].remaining).toBe(Math.max(19, PARTY_SIZE_INPUT_CEILING))
  })
})
