// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * On The Anchor's guest address (l.the-anchor.pub, and the apex and www for /l/<code>) the app
 * serves guest pages and the redirector only. Every other path is a 404 there, never a redirect to
 * the staff login page, so the host cannot be used to reach staff screens or the rest of /api.
 * The management host is unchanged.
 */

const mocks = vi.hoisted(() => ({ getUserCalls: 0 }))

vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => {
        mocks.getUserCalls += 1
        return { data: { user: null }, error: new Error('Auth session missing') }
      },
    },
  }),
}))

import { middleware } from '@/middleware'

function onHost(host: string, path: string): NextRequest {
  return new NextRequest(`https://${host}${path}`, { headers: { host } })
}

beforeEach(() => {
  mocks.getUserCalls = 0
})

describe('middleware on the guest host', () => {
  it.each([
    '/g/tok/manage-booking',
    '/g/tok/table-manage',
    '/g/tok/confirm-booking',
    '/g/tok/table-payment',
    '/g/tok/event-payment/paypal/create-order',
    '/g/tok/waitlist-offer/confirm',
    '/g/tok/christmas-choice/save',
    '/api/redirect/abc123',
    '/_next/image',
    '/static/logo.svg',
    '/anchor-logo.png',
    '/privacy',
    // The review-request funnel: review texts link to l.the-anchor.pub/feedback.
    '/feedback',
    '/feedback/tell-us',
    '/feedback/thanks',
    '/api/feedback',
    // The Sentry tunnel, so errors on guest pages are reported.
    '/api/monitoring',
  ])('lets %s through without a login redirect', async (path) => {
    const response = await middleware(onHost('l.the-anchor.pub', path))

    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
    expect(mocks.getUserCalls).toBe(0)
  })

  it.each(['abc123', 'review', 'spring-fair'])('still lets the short code /%s through', async (code) => {
    const response = await middleware(onHost('l.the-anchor.pub', `/${code}`))

    expect(response.status).toBe(200)
    expect(response.headers.get('x-middleware-next')).toBe('1')
  })

  it('lets /l/<code> through on the apex and www', async () => {
    for (const host of ['the-anchor.pub', 'www.the-anchor.pub']) {
      const response = await middleware(onHost(host, '/l/abc123'))
      expect(response.status).toBe(200)
    }
  })

  it.each([
    '/dashboard',
    '/auth/login',
    '/customers/123',
    '/table-bookings',
    '/private-bookings/abc',
    '/api/table-bookings',
    '/api/mcp',
    '/api/mcp/takings',
    '/api/cron/anything',
    '/api/webhooks/twilio',
    '/api/foo.json',
    '/gx/tok',
    '/portal/shifts',
    '/api/redirect-other',
    '/api/feedback-inbox',
    '/feedback-inbox/123',
  ])('answers 404 for %s, not a redirect to login', async (path) => {
    const response = await middleware(onHost('l.the-anchor.pub', path))

    expect(response.status).toBe(404)
    expect(response.headers.get('location')).toBeNull()
    expect(mocks.getUserCalls).toBe(0)
  })

  it('applies the same guard on the apex host', async () => {
    const response = await middleware(onHost('the-anchor.pub', '/dashboard'))

    expect(response.status).toBe(404)
  })

  it('does not guard the retired vip-club.uk domain', async () => {
    const response = await middleware(onHost('vip-club.uk', '/dashboard'))

    expect(response.status).toBe(307)
    expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/auth/login')
  })
})

describe('middleware on the management host', () => {
  it('still sends a signed-out visitor to login', async () => {
    const response = await middleware(onHost('management.orangejelly.co.uk', '/dashboard'))

    expect(response.status).toBe(307)
    expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/auth/login')
  })

  it('still serves guest pages and its API', async () => {
    for (const path of ['/g/tok/manage-booking', '/api/table-bookings']) {
      const response = await middleware(onHost('management.orangejelly.co.uk', path))
      expect(response.status).toBe(200)
    }
  })
})
