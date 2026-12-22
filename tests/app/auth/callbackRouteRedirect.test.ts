// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const exchangeCodeForSession = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ auth: { exchangeCodeForSession } })),
}))

import { GET } from '@/app/auth/callback/route'

const ORIGIN = 'https://management.example'

// Written as they appear in the address bar; `%5C` is a backslash.
const HOSTILE = [
  '//evil.example',
  '%2F%2Fevil.example',
  '%252F%252Fevil.example',
  '/%5Cevil.example',
  '/%252Fevil.example',
  'https://evil.example',
]

async function locationFor(query: string): Promise<string | null> {
  const response = await GET(new Request(`${ORIGIN}/auth/callback?${query}`))
  return response.headers.get('location')
}

describe('auth callback redirect', () => {
  beforeEach(() => {
    exchangeCodeForSession.mockReset()
    exchangeCodeForSession.mockResolvedValue({ error: null })
  })

  it.each(HOSTILE)('stays on this site without a code: next=%s', async (next) => {
    expect(await locationFor(`next=${next}`)).toBe(`${ORIGIN}/events`)
  })

  it.each(HOSTILE)('stays on this site after signing in: next=%s', async (next) => {
    expect(await locationFor(`code=abc&next=${next}`)).toBe(`${ORIGIN}/events`)
    expect(exchangeCodeForSession).toHaveBeenCalledWith('abc')
  })

  it('keeps a good next address', async () => {
    const next = encodeURIComponent('/customers/123?tab=notes#x')
    expect(await locationFor(`code=abc&next=${next}`)).toBe(`${ORIGIN}/customers/123?tab=notes#x`)
  })
})
