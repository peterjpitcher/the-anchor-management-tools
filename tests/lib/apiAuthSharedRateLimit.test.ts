import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('next/headers', () => ({ headers: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/upstash-limiter', () => ({ checkSharedRateLimit: vi.fn() }))

import { createAdminClient } from '@/lib/supabase/admin'
import { checkSharedRateLimit } from '@/lib/upstash-limiter'
import { checkRateLimit, LAST_USED_REFRESH_MS, shouldTouchLastUsed } from '@/lib/api/auth'

const shared = checkSharedRateLimit as unknown as Mock
const admin = createAdminClient as unknown as Mock

describe('api key rate limit through Upstash', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('counts the key in Upstash with its own hourly limit and skips the usage-log count', async () => {
    shared.mockResolvedValue({ limited: false })

    expect(await checkRateLimit('key-1', 1000)).toBe(true)
    expect(shared).toHaveBeenCalledWith({ prefix: 'api-key-hourly', window: '1 h', max: 1000, identifier: 'key-1' })
    expect(admin).not.toHaveBeenCalled()
  })

  it('refuses when Upstash says the key is over its limit', async () => {
    shared.mockResolvedValue({ limited: true })

    expect(await checkRateLimit('key-2', 5)).toBe(false)
  })

  it('falls back to the usage-log count when Upstash cannot answer, still failing closed', async () => {
    shared.mockResolvedValue(null)
    const gte = vi.fn().mockResolvedValue({ count: null, error: { message: 'down' } })
    admin.mockReturnValue({
      from: vi.fn().mockReturnValue({ select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ gte }) }) }),
    })

    expect(await checkRateLimit('key-3', 5)).toBeNull()
    expect(gte).toHaveBeenCalled()
  })
})

describe('last_used_at throttle', () => {
  const now = Date.parse('2026-12-19T12:00:00Z')

  it('writes when the key has never been used or the stamp is unreadable', () => {
    expect(shouldTouchLastUsed(null, now)).toBe(true)
    expect(shouldTouchLastUsed('not a date', now)).toBe(true)
  })

  it('writes only once the stamp is five minutes old', () => {
    expect(shouldTouchLastUsed(new Date(now - LAST_USED_REFRESH_MS + 1000).toISOString(), now)).toBe(false)
    expect(shouldTouchLastUsed(new Date(now - LAST_USED_REFRESH_MS).toISOString(), now)).toBe(true)
  })
})
