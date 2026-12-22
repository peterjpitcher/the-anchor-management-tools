import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { authorizeCronRequest } from '@/lib/cron-auth'

function makeRequest(authorization?: string) {
  return new Request('http://localhost/api/cron/example', {
    headers: authorization ? { authorization } : undefined,
  })
}

describe('cron auth', () => {
  const originalCronSecret = process.env.CRON_SECRET

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET
    } else {
      process.env.CRON_SECRET = originalCronSecret
    }

    vi.unstubAllEnvs()
  })

  it('accepts bearer and raw cron secrets', () => {
    process.env.CRON_SECRET = 'secret-value'
    vi.stubEnv('NODE_ENV', 'production')

    expect(authorizeCronRequest(makeRequest('Bearer secret-value')).authorized).toBe(true)
    expect(authorizeCronRequest(makeRequest('secret-value')).authorized).toBe(true)
  })

  it('rejects incorrect cron secrets', () => {
    process.env.CRON_SECRET = 'secret-value'
    vi.stubEnv('NODE_ENV', 'production')

    const result = authorizeCronRequest(makeRequest('Bearer wrong-value'))

    expect(result.authorized).toBe(false)
    expect(result.reason).toBe('Missing or invalid cron credentials')
  })

  it('uses timingSafeEqual instead of direct secret equality', () => {
    const source = readFileSync(join(process.cwd(), 'src/lib/cron-auth.ts'), 'utf8')

    expect(source).toContain('timingSafeEqual')
    expect(source).not.toMatch(/header\.trim\(\)\s*={2,3}\s*value/)
  })

  describe('without CRON_SECRET outside production', () => {
    function requestTo(url: string, headers?: Record<string, string>) {
      return new Request(url, { headers })
    }

    it.each([
      'http://localhost:3000/api/cron/example',
      'http://127.0.0.1:3000/api/cron/example',
      'http://[::1]:3000/api/cron/example',
    ])('lets a request to this machine run a cron: %s', (url) => {
      delete process.env.CRON_SECRET
      vi.stubEnv('NODE_ENV', 'development')

      expect(authorizeCronRequest(requestTo(url, { 'x-forwarded-host': new URL(url).host })).authorized).toBe(true)
    })

    it('refuses a request addressed to any other host', () => {
      delete process.env.CRON_SECRET
      vi.stubEnv('NODE_ENV', 'development')

      const result = authorizeCronRequest(requestTo('https://preview.example.test/api/cron/example'))

      expect(result.authorized).toBe(false)
      expect(result.reason).toContain('localhost')
    })

    it('refuses outside traffic a tunnel forwards to localhost', () => {
      delete process.env.CRON_SECRET
      vi.stubEnv('NODE_ENV', 'development')

      const result = authorizeCronRequest(
        requestTo('http://localhost:3000/api/cron/example', { 'x-forwarded-host': 'abc.tunnel.example' }),
      )

      expect(result.authorized).toBe(false)
    })

    it('still refuses every request in production', () => {
      delete process.env.CRON_SECRET
      vi.stubEnv('NODE_ENV', 'production')

      const result = authorizeCronRequest(requestTo('http://localhost:3000/api/cron/example'))

      expect(result.authorized).toBe(false)
      expect(result.reason).toBe('CRON_SECRET is required in production')
    })
  })
})
