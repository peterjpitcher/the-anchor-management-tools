import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'
import { POST } from './route'
import { requireFohPermission } from '@/lib/foh/api-auth'

vi.mock('@/lib/foh/api-auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/foh/api-auth')>('@/lib/foh/api-auth')
  return { ...actual, requireFohPermission: vi.fn() }
})

const ID_A = '0d4e8a52-9c43-4b8e-a1f0-2a6f7f0c1d11'
const ID_B = '1d4e8a52-9c43-4b8e-a1f0-2a6f7f0c1d12'

const inMock = vi.fn()
const selectMock = vi.fn()
const fromMock = vi.fn()

function allow(result: { data: unknown; error: unknown }) {
  inMock.mockResolvedValue(result)
  selectMock.mockReturnValue({ in: inMock })
  fromMock.mockReturnValue({ select: selectMock })
  vi.mocked(requireFohPermission).mockResolvedValueOnce({
    ok: true,
    userId: 'user-1',
    supabase: { from: fromMock },
  } as unknown as Awaited<ReturnType<typeof requireFohPermission>>)
}

const makeRequest = (body: unknown) =>
  new NextRequest('http://localhost/api/foh/booking-status', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

beforeEach(() => {
  vi.clearAllMocks()
})

describe('POST /api/foh/booking-status', () => {
  it('answers the status of each known id, selecting no customer data', async () => {
    const row = { id: ID_A, status: 'cancelled', booking_date: '2026-12-13', booking_time: '19:00:00', cancelled_at: '2026-12-13T10:00:00+00:00' }
    allow({ data: [row], error: null })

    const response = await POST(makeRequest({ ids: [ID_A, ID_B] }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, data: { bookings: [row] } })
    expect(fromMock).toHaveBeenCalledWith('table_bookings')
    expect(selectMock).toHaveBeenCalledWith('id, status, booking_date, booking_time, cancelled_at')
    expect(inMock).toHaveBeenCalledWith('id', [ID_A, ID_B])
  })

  it('leaves out ids that are not found and answers null for a missing cancelled_at', async () => {
    allow({ data: [{ id: ID_A, status: 'confirmed', booking_date: '2026-12-13', booking_time: '19:00:00', cancelled_at: undefined }], error: null })

    const response = await POST(makeRequest({ ids: [ID_A, ID_B] }))
    const json = await response.json()

    expect(json.data.bookings).toHaveLength(1)
    expect(json.data.bookings[0].cancelled_at).toBeNull()
  })

  it('answers an empty list when none are found', async () => {
    allow({ data: [], error: null })
    const response = await POST(makeRequest({ ids: [ID_A] }))
    await expect(response.json()).resolves.toEqual({ success: true, data: { bookings: [] } })
  })

  it.each([
    ['not JSON', 'nope'],
    ['no ids', {}],
    ['empty ids', { ids: [] }],
    ['a non-UUID id', { ids: ['abc'] }],
    ['too many ids', { ids: Array.from({ length: 201 }, () => ID_A) }],
  ])('answers 400 for %s', async (_name, body) => {
    allow({ data: [], error: null })
    const response = await POST(makeRequest(body))
    expect(response.status).toBe(400)
    expect(fromMock).not.toHaveBeenCalled()
  })

  it('accepts exactly 200 ids', async () => {
    allow({ data: [], error: null })
    const response = await POST(makeRequest({ ids: Array.from({ length: 200 }, () => ID_A) }))
    expect(response.status).toBe(200)
  })

  it('returns the permission refusal untouched and reads nothing', async () => {
    vi.mocked(requireFohPermission).mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    } as unknown as Awaited<ReturnType<typeof requireFohPermission>>)

    const response = await POST(makeRequest({ ids: [ID_A] }))

    expect(response.status).toBe(403)
    expect(fromMock).not.toHaveBeenCalled()
  })

  it('answers 500 with no database detail when the read fails', async () => {
    allow({ data: null, error: { message: 'relation secret_table exploded', code: '42P01' } })

    const response = await POST(makeRequest({ ids: [ID_A] }))
    const text = await response.text()

    expect(response.status).toBe(500)
    expect(JSON.parse(text)).toEqual({ error: 'Failed to load booking status' })
    expect(text).not.toContain('secret_table')
    expect(text).not.toContain('42P01')
  })
})
