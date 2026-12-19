import { afterEach, describe, expect, it, vi } from 'vitest'
import { getCustomerLinkSigningSecret } from '@/lib/customer-link-secret'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('customer link signing secret', () => {
  it('uses the dedicated secret first', () => {
    vi.stubEnv('PRIVATE_BOOKING_TOKEN_SECRET', 'dedicated')
    vi.stubEnv('CRON_SECRET', 'cron')
    expect(getCustomerLinkSigningSecret()).toBe('dedicated')
  })

  it('keeps the CRON_SECRET fallback, so links already sent keep verifying', () => {
    vi.stubEnv('PRIVATE_BOOKING_TOKEN_SECRET', '')
    vi.stubEnv('CRON_SECRET', 'cron')
    vi.stubEnv('NODE_ENV', 'production')
    expect(getCustomerLinkSigningSecret()).toBe('cron')
  })

  it('never signs with the development key in production', () => {
    vi.stubEnv('PRIVATE_BOOKING_TOKEN_SECRET', '')
    vi.stubEnv('CRON_SECRET', '')
    vi.stubEnv('NODE_ENV', 'production')
    expect(() => getCustomerLinkSigningSecret()).toThrow(/must be set/)
  })

  it('uses the development key outside production', () => {
    vi.stubEnv('PRIVATE_BOOKING_TOKEN_SECRET', '')
    vi.stubEnv('CRON_SECRET', '')
    vi.stubEnv('NODE_ENV', 'test')
    expect(getCustomerLinkSigningSecret()).toBe('dev-secret')
  })
})
