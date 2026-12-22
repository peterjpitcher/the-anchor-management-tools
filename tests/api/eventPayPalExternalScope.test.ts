import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withApiAuth } from '@/lib/api/auth'
import {
  captureEventPayPalOrderByBookingId,
  createEventPayPalOrderByBookingId,
} from '@/lib/events/event-payments'

vi.mock('@/lib/api/auth', () => ({
  withApiAuth: vi.fn(
    (
      handler: (request: Request, apiKey: unknown) => Promise<Response>,
      _permissions: string[],
      request: Request
    ) =>
      handler(request, {
        id: 'api-key-1',
        name: 'Website',
        permissions: ['payments:capture'],
        rate_limit: 100,
        is_active: true,
      })
  ),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({ from: vi.fn() })),
}))

vi.mock('@/lib/events/event-payments', () => ({
  createEventPayPalOrderByBookingId: vi.fn(),
  captureEventPayPalOrderByBookingId: vi.fn(),
  sendEventPaymentConfirmationSms: vi.fn().mockResolvedValue(undefined),
  sendEventPaymentManualReviewSms: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/email/event-ticket-emails', () => ({
  sendEventPaymentConfirmationEmail: vi.fn().mockResolvedValue(undefined),
  sendEventPaymentManualReviewEmail: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}))

describe('external event PayPal API scope', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('requires payments:capture for create-order', async () => {
    vi.mocked(createEventPayPalOrderByBookingId).mockResolvedValueOnce({
      state: 'created',
      orderId: 'ORDER-1',
      bookingId: '7d1f2c3a-4b5e-4f60-8a71-92b3c4d5e6f7',
      amount: 25,
      currency: 'GBP',
      holdExpiresAt: '2026-06-01T12:15:00.000Z',
    })

    const { POST } = await import('@/app/api/external/event-bookings/[id]/paypal/create-order/route')
    const request = new NextRequest('http://localhost/api/external/event-bookings/7d1f2c3a-4b5e-4f60-8a71-92b3c4d5e6f7/paypal/create-order', {
      method: 'POST',
    })
    const response = await POST(request, { params: Promise.resolve({ id: '7d1f2c3a-4b5e-4f60-8a71-92b3c4d5e6f7' }) })

    expect(response.status).toBe(200)
    expect(withApiAuth).toHaveBeenCalledWith(expect.any(Function), ['payments:capture'], request)
  })

  it('requires payments:capture for capture-order', async () => {
    vi.mocked(captureEventPayPalOrderByBookingId).mockResolvedValueOnce({
      state: 'already_confirmed',
      bookingId: '7d1f2c3a-4b5e-4f60-8a71-92b3c4d5e6f7',
      amount: 25,
      currency: 'GBP',
      paymentId: 'payment-1',
    })

    const { POST } = await import('@/app/api/external/event-bookings/[id]/paypal/capture-order/route')
    const request = new NextRequest('http://localhost/api/external/event-bookings/7d1f2c3a-4b5e-4f60-8a71-92b3c4d5e6f7/paypal/capture-order', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderId: 'ORDER-1' }),
    })
    const response = await POST(request, { params: Promise.resolve({ id: '7d1f2c3a-4b5e-4f60-8a71-92b3c4d5e6f7' }) })

    expect(response.status).toBe(200)
    expect(withApiAuth).toHaveBeenCalledWith(expect.any(Function), ['payments:capture'], request)
  })

  it('refuses a create-order booking id that is not a uuid with a 400, before PayPal is asked', async () => {
    const { POST } = await import('@/app/api/external/event-bookings/[id]/paypal/create-order/route')
    const request = new NextRequest('http://localhost/api/external/event-bookings/nope/paypal/create-order', { method: 'POST' })
    const response = await POST(request, { params: Promise.resolve({ id: 'nope' }) })

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ success: false, code: 'VALIDATION_ERROR' })
    expect(createEventPayPalOrderByBookingId).not.toHaveBeenCalled()
  })
})
