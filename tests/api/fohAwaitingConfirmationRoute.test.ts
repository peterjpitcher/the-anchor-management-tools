import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  permission: vi.fn(),
  markCalled: vi.fn(),
  confirmByPhone: vi.fn(),
}))

vi.mock('@/lib/foh/api-auth', () => ({ requireFohPermission: mocks.permission }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }))
vi.mock('@/lib/table-bookings/awaiting-confirmation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/awaiting-confirmation')>()),
  markConfirmationCallMade: mocks.markCalled,
  confirmBookingByPhone: mocks.confirmByPhone,
}))

import { POST } from '@/app/api/foh/awaiting-confirmation/route'

const ID = '11111111-1111-4111-8111-111111111111'

function send(body: unknown) {
  return POST(
    new NextRequest('http://localhost/api/foh/awaiting-confirmation', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.permission.mockResolvedValue({ ok: true, userId: 'user-1', supabase: {} })
  mocks.markCalled.mockResolvedValue(undefined)
  mocks.confirmByPhone.mockResolvedValue({ ok: true })
})

describe('POST /api/foh/awaiting-confirmation', () => {
  it('still records "rung them" when no outcome is sent', async () => {
    const response = await send({ booking_id: ID })
    expect(response.status).toBe(200)
    expect(mocks.markCalled).toHaveBeenCalledWith({}, { bookingId: ID, userId: 'user-1' })
    expect(mocks.confirmByPhone).not.toHaveBeenCalled()
  })

  it('records a phone confirmation under the same edit permission', async () => {
    const response = await send({ booking_id: ID, outcome: 'confirmed_by_phone' })
    expect(mocks.permission).toHaveBeenCalledWith('edit')
    expect(response.status).toBe(200)
    expect(mocks.confirmByPhone).toHaveBeenCalledWith({}, { bookingId: ID, userId: 'user-1' })
    expect(mocks.markCalled).not.toHaveBeenCalled()
  })

  it.each([
    ['already_confirmed', 409, 'already confirmed'],
    ['not_confirmed', 409, 'not confirmed'],
    ['started', 409, 'already started'],
    ['not_found', 404, 'not found'],
  ])('refuses with a clear message for %s', async (reason, status, words) => {
    mocks.confirmByPhone.mockResolvedValue({ ok: false, reason })
    const response = await send({ booking_id: ID, outcome: 'confirmed_by_phone' })
    expect(response.status).toBe(status)
    const body = await response.json()
    expect(body.error.toLowerCase()).toContain(words)
  })

  it('fails loudly when the confirmation could not be saved', async () => {
    mocks.confirmByPhone.mockRejectedValue(new Error('db down'))
    const response = await send({ booking_id: ID, outcome: 'confirmed_by_phone' })
    expect(response.status).toBe(500)
    expect((await response.json()).error).toMatch(/not saved/i)
  })

  it('rejects an unknown outcome and a bad id', async () => {
    expect((await send({ booking_id: ID, outcome: 'nonsense' })).status).toBe(400)
    expect((await send({ booking_id: 'nope', outcome: 'confirmed_by_phone' })).status).toBe(400)
  })

  it('does not act without permission', async () => {
    mocks.permission.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    expect((await send({ booking_id: ID, outcome: 'confirmed_by_phone' })).status).toBe(403)
    expect(mocks.confirmByPhone).not.toHaveBeenCalled()
  })
})
