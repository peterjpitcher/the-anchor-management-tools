// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const verifyOtp = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ auth: { verifyOtp } })),
}))

import { GET, POST } from '@/app/auth/confirm/route'

const ORIGIN = 'https://management.example'
const BS = String.fromCharCode(92)
const HOSTILE = [
  '//evil.example',
  `/${BS}evil.example`,
  '/%2F%2Fevil.example',
  'https://evil.example',
]

/** The state cookie is unsigned, so the POST must not trust the `next` inside it. */
function post(next: string): Promise<Response> {
  const state = Buffer.from(
    JSON.stringify({ token_hash: 'hash', type: 'recovery', next }),
    'utf8'
  ).toString('base64url')
  return POST(
    new NextRequest(`${ORIGIN}/auth/confirm`, {
      method: 'POST',
      headers: { cookie: `oj-reset-state=${state}` },
    })
  )
}

describe('auth confirm redirect', () => {
  beforeEach(() => {
    verifyOtp.mockReset()
    verifyOtp.mockResolvedValue({ error: null })
  })

  it.each(HOSTILE)('stays on this site for a hostile next in the cookie: %s', async (next) => {
    const response = await post(next)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/auth/reset`)
  })

  it.each(HOSTILE)('does not store a hostile next from the link: %s', async (next) => {
    const response = await GET(
      new NextRequest(`${ORIGIN}/auth/confirm?token_hash=hash&next=${encodeURIComponent(next)}`)
    )
    const cookie = response.headers.get('set-cookie') ?? ''
    const value = /oj-reset-state=([^;]+)/.exec(cookie)?.[1] ?? ''
    expect(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')).next).toBe('/auth/reset')
  })

  it('keeps a good next address', async () => {
    const response = await post('/customers/123?tab=notes#x')
    expect(response.headers.get('location')).toBe(`${ORIGIN}/customers/123?tab=notes#x`)
  })
})
