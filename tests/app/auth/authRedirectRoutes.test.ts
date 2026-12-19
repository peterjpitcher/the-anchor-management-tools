// @vitest-environment node
// /auth/callback and /auth/confirm take their destination from the link, so only a path on this
// site is followed. The confirm interstitial words itself for the kind of link, and a failed
// verification sends a code /error can explain, never Supabase's own message text.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  exchangeCodeForSession: vi.fn(),
  verifyOtp: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { exchangeCodeForSession: mocks.exchangeCodeForSession, verifyOtp: mocks.verifyOtp },
  }),
}))

import { GET as callbackGet } from '@/app/auth/callback/route'
import { GET as confirmGet, POST as confirmPost } from '@/app/auth/confirm/route'

const ORIGIN = 'https://management.example'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.exchangeCodeForSession.mockResolvedValue({ error: null })
  mocks.verifyOtp.mockResolvedValue({ error: null })
})

function location(response: Response): URL {
  return new URL(response.headers.get('location') ?? '')
}

describe('/auth/callback', () => {
  it.each(['//evil.example', '/%2F%2Fevil.example', '/%5Cevil.example', 'https://evil.example'])(
    'refuses next=%s and goes to the default page on this site',
    async (next) => {
      const response = await callbackGet(
        new Request(`${ORIGIN}/auth/callback?code=abc&next=${encodeURIComponent(next)}`),
      )
      const target = location(response)
      expect(target.origin).toBe(ORIGIN)
      expect(target.pathname).toBe('/events')
    },
  )

  it('follows a same-site next', async () => {
    const response = await callbackGet(new Request(`${ORIGIN}/auth/callback?code=abc&next=%2Frota%3Fweek%3D1`))
    expect(location(response).toString()).toBe(`${ORIGIN}/rota?week=1`)
  })
})

/** The state cookie the GET sets, sent back on the POST. */
async function confirmRoundTrip(query: string): Promise<{ page: string; response: Response }> {
  const getResponse = await confirmGet(new NextRequest(`${ORIGIN}/auth/confirm?${query}`))
  const page = await getResponse.text()
  const stateCookie = getResponse.headers.getSetCookie().find((line) => line.startsWith('oj-reset-state='))
  const cookie = stateCookie?.split(';')[0] ?? ''
  const response = await confirmPost(
    new NextRequest(`${ORIGIN}/auth/confirm`, { method: 'POST', headers: { cookie } }),
  )
  return { page, response }
}

describe('/auth/confirm', () => {
  it.each(['//evil.example', '/%2F%2Fevil.example', 'https://evil.example'])(
    'refuses next=%s and goes to the reset page',
    async (next) => {
      const { response } = await confirmRoundTrip(`token_hash=t1&type=recovery&next=${encodeURIComponent(next)}`)
      const target = location(response)
      expect(target.origin).toBe(ORIGIN)
      expect(target.pathname).toBe('/auth/reset')
    },
  )

  it('goes to the reset page after a password reset link', async () => {
    const { page, response } = await confirmRoundTrip('token_hash=t1&type=recovery&next=%2Fauth%2Freset')
    expect(page).toContain('Finish Password Reset')
    expect(location(response).pathname).toBe('/auth/reset')
  })

  it.each([
    ['signup', 'Confirm Your Email'],
    ['email_change', 'Confirm Email Change'],
    ['magiclink', 'Finish Signing In'],
  ])('words the interstitial for a %s link', async (type, heading) => {
    const response = await confirmGet(new NextRequest(`${ORIGIN}/auth/confirm?token_hash=t1&type=${type}`))
    const page = await response.text()
    expect(page).toContain(heading)
    expect(page).not.toContain('Password Reset')
  })

  it('sends an expired link to /error with its code', async () => {
    mocks.verifyOtp.mockResolvedValue({ error: { code: 'otp_expired', message: 'Email link is invalid or has expired' } })
    const { response } = await confirmRoundTrip('token_hash=t1&type=recovery')
    const target = location(response)
    expect(target.pathname).toBe('/error')
    expect(target.searchParams.get('code')).toBe('otp_expired')
  })

  it('never passes Supabase message text to /error', async () => {
    mocks.verifyOtp.mockResolvedValue({ error: { code: 'unexpected_failure', message: 'Database error granting user' } })
    const { response } = await confirmRoundTrip('token_hash=t1&type=recovery')
    expect(location(response).searchParams.get('code')).toBe('verify_failed')
  })
})
