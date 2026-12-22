// @vitest-environment node
// Each Pay now press can create a PayPal order, so the retry route is limited per address and per
// booking before it reads anything or talks to PayPal.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  checkDistributedRateLimit: vi.fn(),
  getParkingBooking: vi.fn(),
  createParkingPaymentOrder: vi.fn(),
}))

vi.mock('@/lib/distributed-rate-limit', () => ({ checkDistributedRateLimit: mocks.checkDistributedRateLimit }))
vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/parking/repository', () => ({ getParkingBooking: mocks.getParkingBooking }))
vi.mock('@/lib/parking/payments', () => ({ createParkingPaymentOrder: mocks.createParkingPaymentOrder }))
vi.mock('@/lib/parking/payment-due', () => ({ enforcePendingPaymentRule: vi.fn(), isTopUpBooking: () => false }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))

import { POST } from '@/app/api/parking/payment/retry/route'

const BOOKING_ID = '11111111-1111-4111-8111-111111111111'

function press(): NextRequest {
  const body = new FormData()
  body.set('booking_id', BOOKING_ID)
  return new NextRequest('https://management.example/api/parking/payment/retry', {
    method: 'POST',
    body,
    headers: { 'x-forwarded-for': '198.51.100.7' },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getParkingBooking.mockResolvedValue(null)
})

describe('parking payment retry rate limit', () => {
  it('counts per address and per booking, hashing the booking id', async () => {
    mocks.checkDistributedRateLimit.mockResolvedValue({ limited: false })

    await POST(press())

    const options = mocks.checkDistributedRateLimit.mock.calls.map(([, option]) => option)
    expect(options.map((option) => option.prefix).sort()).toEqual([
      'parking-payment-retry:booking',
      'parking-payment-retry:ip',
    ])
    const perBooking = options.find((option) => option.prefix === 'parking-payment-retry:booking')
    expect(perBooking.identifier).toMatch(/^[0-9a-f]{64}$/)
    expect(perBooking.identifier).not.toContain(BOOKING_ID)
    expect(mocks.getParkingBooking).toHaveBeenCalled()
  })

  it('sends a guest over the limit back to their page without making a PayPal order', async () => {
    mocks.checkDistributedRateLimit.mockImplementation(async (_request, option: { prefix: string }) =>
      option.prefix === 'parking-payment-retry:booking'
        ? { limited: true, retryAfterSeconds: 60, limit: 10, remaining: 0, resetAt: new Date() }
        : { limited: false },
    )

    const response = await POST(press())

    expect(response.status).toBe(303)
    const location = new URL(response.headers.get('location') ?? '')
    expect(location.pathname).toBe(`/parking/guest/${BOOKING_ID}`)
    expect(location.searchParams.get('payment')).toBe('rate_limited')
    expect(mocks.getParkingBooking).not.toHaveBeenCalled()
    expect(mocks.createParkingPaymentOrder).not.toHaveBeenCalled()
  })
})
