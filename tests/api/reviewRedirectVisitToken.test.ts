import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/events/review-link', () => ({
  getGoogleReviewLink: vi.fn().mockResolvedValue('https://l.the-anchor.pub/review'),
}))
vi.mock('@/lib/guest/token-throttle', () => ({ checkGuestTokenThrottle: vi.fn() }))
vi.mock('@/lib/analytics/events', () => ({ recordAnalyticsEvent: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { createAdminClient } from '@/lib/supabase/admin'
import { checkGuestTokenThrottle } from '@/lib/guest/token-throttle'
import { GET } from '@/app/r/[token]/route'

const TOKEN = 'abcDEF_123-abcDEF_123-abcDEF_123-abcDEF_123'

function useToken(guestToken: Record<string, unknown> | null) {
  vi.mocked(createAdminClient).mockReturnValue({
    from: vi.fn((table: string) => {
      const builder: any = {}
      for (const method of ['select', 'eq', 'update', 'in', 'is']) builder[method] = vi.fn(() => builder)
      builder.maybeSingle = vi.fn().mockResolvedValue({
        data: table === 'guest_tokens' ? guestToken : { id: 'tb-1', status: 'visited_waiting_for_review', booking_type: 'regular' },
        error: null,
      })
      builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve)
      return builder
    }),
  } as any)
}

async function location(): Promise<string | null> {
  const response = await GET(new NextRequest(`https://management.orangejelly.co.uk/r/${TOKEN}`), {
    params: Promise.resolve({ token: TOKEN }),
  })
  expect(response.status).toBe(302)
  return response.headers.get('location')
}

const tableToken = {
  id: 'gt-1', customer_id: 'c-1', event_booking_id: null, table_booking_id: 'tb-1', private_booking_id: null,
  expires_at: '2099-01-01T00:00:00Z',
}

describe('/r/[token] passes the visit on to the feedback page', () => {
  beforeEach(() => {
    vi.mocked(checkGuestTokenThrottle).mockResolvedValue({ allowed: true } as any)
  })

  it('adds the token for a live link, and for an expired one, which still names the right visit', async () => {
    useToken(tableToken)
    expect(await location()).toBe(`https://l.the-anchor.pub/review?v=${TOKEN}`)
    useToken({ ...tableToken, expires_at: '2020-01-01T00:00:00Z' })
    expect(await location()).toBe(`https://l.the-anchor.pub/review?v=${TOKEN}`)
  })

  it('sends an unknown or throttled link to the plain page', async () => {
    useToken(null)
    expect(await location()).toBe('https://l.the-anchor.pub/review')
    useToken(tableToken)
    vi.mocked(checkGuestTokenThrottle).mockResolvedValue({ allowed: false } as any)
    expect(await location()).toBe('https://l.the-anchor.pub/review')
  })
})
