import { afterEach, describe, expect, it, vi } from 'vitest'

import { keyHoldsPermissions } from '@/lib/api/auth'
import {
  LEGACY_MARKETING_LINKS_SCOPES,
  MARKETING_LINKS_AUTH_OPTIONS,
  warnIfLegacyMarketingLinksKey,
} from '@/lib/api/marketing-links-scope'

/**
 * The marketing short-link routes create links, yet asked only for read scopes. They now open
 * with write:marketing_links held by name, and accept the old read scopes, with a warning,
 * until the caller's key is reissued.
 */
describe('marketing links scope', () => {
  afterEach(() => vi.restoreAllMocks())

  const check = (permissions: string[]) =>
    keyHoldsPermissions({ permissions }, LEGACY_MARKETING_LINKS_SCOPES, MARKETING_LINKS_AUTH_OPTIONS)

  it('opens for the new scope held by name, on its own', () => {
    expect(check(['write:marketing_links'])).toBe(true)
  })

  it('still opens for the legacy read scopes, and for the wildcard through them', () => {
    expect(check(['read:events', 'read:menu'])).toBe(true)
    expect(check(['*'])).toBe(true)
  })

  it('refuses a key with neither', () => {
    expect(check(['read:events'])).toBe(false)
    expect(check(['create:bookings'])).toBe(false)
  })

  it('warns only when the legacy scopes were used', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    warnIfLegacyMarketingLinksKey({ id: 'k1', name: 'CheersAI', permissions: ['write:marketing_links'] }, '/x')
    expect(warn).not.toHaveBeenCalled()
    warnIfLegacyMarketingLinksKey({ id: 'k1', name: 'CheersAI', permissions: ['read:events', 'read:menu'] }, '/x')
    expect(warn).toHaveBeenCalledOnce()
  })
})
