import { afterEach, describe, expect, it, vi } from 'vitest'

// env.ts validates once, when it is first imported, so each case sets the variables it needs
// and then loads a fresh copy. A failure here is a failed build.
async function loadEnv(): Promise<typeof import('@/lib/env')> {
  vi.resetModules()
  return import('@/lib/env')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS', () => {
  it('loads when the mode is live and every listed address is valid', async () => {
    vi.stubEnv('TILL_REPORT_EMAIL_MODE', 'live')
    vi.stubEnv('TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS', 'owner@example.test, alerts@example.test')
    await expect(loadEnv()).resolves.toBeDefined()
  })

  it('refuses to load when the mode is live and the list is missing', async () => {
    vi.stubEnv('TILL_REPORT_EMAIL_MODE', 'live')
    vi.stubEnv('TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS', '')
    await expect(loadEnv()).rejects.toThrow('TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS')
  })

  it('refuses to load when an entry is not an email address', async () => {
    vi.stubEnv('TILL_REPORT_EMAIL_MODE', 'test')
    vi.stubEnv('TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS', 'owner@example.test, not-an-address')
    await expect(loadEnv()).rejects.toThrow('TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS')
  })

  it('loads when the mode is off and the list is unset', async () => {
    vi.stubEnv('TILL_REPORT_EMAIL_MODE', 'off')
    vi.stubEnv('TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS', '')
    await expect(loadEnv()).resolves.toBeDefined()
  })
})
