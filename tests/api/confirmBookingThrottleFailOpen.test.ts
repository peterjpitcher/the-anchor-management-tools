import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * A guest who taps "Yes, we'll be there" must not lose the answer because the throttle's own
 * table could not be read (12 December 2026 review). In production the throttle used to fail
 * closed with no log, so the guest saw "That did not go through" and had to ring. This runs the
 * real throttle against a failing rate_limits read and the real answer route.
 */

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  lookupConfirmToken: vi.fn(),
  loggerError: vi.fn(),
  confirmUpdate: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/lib/table-bookings/manage-booking', () => ({ updateTableBookingByRawToken: vi.fn() }))
vi.mock('@/lib/table-bookings/confirm-token', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/confirm-token')>()),
  lookupConfirmToken: mocks.lookupConfirmToken,
}))
vi.mock('@/lib/logger', () => ({
  logger: { error: mocks.loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

import { POST } from '@/app/g/[token]/confirm-booking/action/route'

function request(): NextRequest {
  return new NextRequest('http://localhost/g/conf-token/confirm-booking/action', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ answer: 'yes' }),
  })
}

describe('the confirm answer when the throttle cannot read its table', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('NODE_ENV', 'production')
    mocks.confirmUpdate.mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) })
    mocks.createAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'rate_limits') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: { message: 'rate_limits unavailable' } }),
              }),
            }),
          }
        }
        return { update: mocks.confirmUpdate }
      }),
    })
    mocks.lookupConfirmToken.mockResolvedValue({
      ok: true,
      booking: {
        id: 'tb-1',
        bookingReference: 'TB-0001',
        bookingDate: '2099-09-12',
        bookingTime: '19:30:00',
        startDateTime: '2099-09-12T18:30:00.000Z',
        partySize: 4,
        status: 'confirmed',
        guestConfirmedAt: null,
        customerFirstName: 'Jane',
      },
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('still records the yes, and logs the database error', async () => {
    const response = await POST(request(), { params: Promise.resolve({ token: 'conf-token' }) })

    expect(new URL(response.headers.get('location') || '').searchParams.get('state')).toBe('confirmed')
    expect(mocks.confirmUpdate).toHaveBeenCalledWith(expect.objectContaining({ guest_confirmed_at: expect.any(String) }))
    expect(mocks.loggerError).toHaveBeenCalledWith(
      expect.stringContaining('throttle'),
      expect.objectContaining({ metadata: expect.objectContaining({ scope: 'guest_booking_confirm' }) }),
    )
  })
})
