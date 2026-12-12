import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A short link that does not work must say so (12 December 2026 review). Unknown, expired and
 * failed lookups used to send the guest to the pub homepage with no word, so a guest who tapped
 * "Are you still coming?" saw a website, thought nothing had happened and rang. The route now
 * answers with a small page that carries the pub's phone number. No new path: vercel.json
 * rewrites every path on the link host to this route.
 */

vi.mock('@supabase/supabase-js', () => ({ createClient: vi.fn() }))
vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }))
vi.mock('@/lib/table-bookings/bookings', () => ({
  createTablePaymentToken: vi.fn(),
  getTablePaymentPreviewByRawToken: vi.fn(),
}))

const loggerMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: loggerMock }))

const limits = vi.hoisted(() => ({
  isDistributedRateLimitExhausted: vi.fn(),
  recordDistributedRateLimitHit: vi.fn(),
}))
vi.mock('@/lib/distributed-rate-limit', () => limits)

import { createClient } from '@supabase/supabase-js'
import { GET } from '@/app/api/redirect/[code]/route'
import { GUEST_CONTACT } from '@/lib/guest-contact'

type Result = { data: unknown; error: unknown }

function database(results: { link?: Result; alias?: Result }) {
  const ok: Result = { data: null, error: null }
  return {
    from: vi.fn((table: string) => {
      if (table === 'short_links') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => results.link ?? ok }) }) }
      }
      if (table === 'short_link_aliases') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => results.alias ?? ok }) }) }
      }
      if (table === 'short_link_clicks') return { insert: async () => ({ error: null }) }
      throw new Error(`Unexpected table: ${table}`)
    }),
    rpc: vi.fn().mockResolvedValue({ error: null }),
  }
}

async function open(code: string) {
  const request = new Request(`https://l.the-anchor.pub/${code}`, { headers: { 'x-forwarded-for': '203.0.113.9' } })
  const nextRequestLike = Object.assign(request, { nextUrl: new URL(request.url) })
  return GET(nextRequestLike as never, { params: Promise.resolve({ code }) } as never)
}

function expectApologyPage(html: string) {
  expect(html).toContain('Sorry, this link did not work')
  expect(html).toContain(GUEST_CONTACT.phoneDisplay)
  expect(html).toContain(`href="${GUEST_CONTACT.telHref}"`)
  expect(html).toContain(`href="${GUEST_CONTACT.website}"`)
  expect(html).toContain('<html lang="en"')
  expect(html).not.toMatch(/undefined|NaN|Invalid Date/)
}

describe('a short link that does not work', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    limits.isDistributedRateLimitExhausted.mockResolvedValue(false)
    limits.recordDistributedRateLimitHit.mockResolvedValue(undefined)
  })

  it('shows the apology page with a 404 for an unknown code, and counts the miss', async () => {
    vi.mocked(createClient).mockReturnValue(database({}) as never)

    const response = await open('zzzzzz')

    expect(response.status).toBe(404)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('content-type')).toContain('text/html')
    expectApologyPage(await response.text())
    expect(limits.recordDistributedRateLimitHit).toHaveBeenCalledOnce()
  })

  it('shows the apology page with a 404 for an expired link, and does not count it', async () => {
    const link = {
      id: 'link-1',
      short_code: 'abcdef',
      destination_url: 'https://management.orangejelly.co.uk/g/t/confirm-booking',
      metadata: {},
      expires_at: '2020-01-01T00:00:00.000Z',
    }
    vi.mocked(createClient).mockReturnValue(database({ link: { data: link, error: null } }) as never)

    const response = await open('abcdef')

    expect(response.status).toBe(404)
    expectApologyPage(await response.text())
    expect(limits.recordDistributedRateLimitHit).not.toHaveBeenCalled()
  })

  it('shows the apology page with a 503 and logs with logger.error when the lookup fails', async () => {
    vi.mocked(createClient).mockReturnValue(
      database({ link: { data: null, error: { message: 'connection reset', code: '57P01' } } }) as never
    )

    const response = await open('abcdef')

    expect(response.status).toBe(503)
    expect(response.headers.get('location')).toBeNull()
    expectApologyPage(await response.text())
    expect(loggerMock.error).toHaveBeenCalled()
    expect(limits.recordDistributedRateLimitHit).not.toHaveBeenCalled()
  })

  it('answers 503 and logs when the alias lookup fails', async () => {
    vi.mocked(createClient).mockReturnValue(
      database({ alias: { data: null, error: { message: 'timeout', code: '57014' } } }) as never
    )

    const response = await open('feedbak')

    expect(response.status).toBe(503)
    expectApologyPage(await response.text())
    expect(loggerMock.error).toHaveBeenCalled()
  })

  it.each(['favicon.ico', 'robots.txt', 'wp-login.php', 'apple-touch-icon.png'])(
    'answers %s with a plain 404 and no lookup and no counted miss',
    async (path) => {
      const db = database({})
      vi.mocked(createClient).mockReturnValue(db as never)

      const response = await open(path)

      expect(response.status).toBe(404)
      expect(response.headers.get('content-type')).not.toContain('text/html')
      expect(db.from).not.toHaveBeenCalled()
      expect(limits.recordDistributedRateLimitHit).not.toHaveBeenCalled()
    }
  )

  it('keeps the miss limiter ahead of any lookup', async () => {
    const db = database({})
    vi.mocked(createClient).mockReturnValue(db as never)
    limits.isDistributedRateLimitExhausted.mockResolvedValue(true)

    const response = await open('abcdef')

    expect(response.status).toBe(429)
    expect(db.from).not.toHaveBeenCalled()
  })
})
