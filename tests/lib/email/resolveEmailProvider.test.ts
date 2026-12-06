// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/email/logging', () => ({ getEmailSuppressionStatus: vi.fn(), recordEmailMessage: vi.fn() }))
vi.mock('@/lib/ops-alerts/email-fault-text', () => ({ textOpsAboutEmailFault: vi.fn() }))

import { resolveEmailProvider } from '@/lib/email/emailService'

/** Which provider carries a message decides how large an attachment may be (signed copies). */
describe('resolveEmailProvider', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('uses the provider a caller pins, whatever is configured', () => {
    vi.stubEnv('EMAIL_PROVIDER', 'resend')
    expect(resolveEmailProvider('graph')).toBe('graph')
  })

  it('uses EMAIL_PROVIDER when nothing is pinned', () => {
    vi.stubEnv('EMAIL_PROVIDER', 'graph')
    vi.stubEnv('RESEND_API_KEY', 'key')
    vi.stubEnv('EMAIL_FROM_ADDRESS', 'from@example.test')
    expect(resolveEmailProvider()).toBe('graph')
    vi.stubEnv('EMAIL_PROVIDER', ' Resend ')
    expect(resolveEmailProvider()).toBe('resend')
  })

  it('falls back to Resend when both its key and sender address are set, otherwise Graph', () => {
    vi.stubEnv('EMAIL_PROVIDER', '')
    vi.stubEnv('RESEND_API_KEY', 'key')
    vi.stubEnv('EMAIL_FROM_ADDRESS', 'from@example.test')
    expect(resolveEmailProvider()).toBe('resend')
    vi.stubEnv('EMAIL_FROM_ADDRESS', '')
    expect(resolveEmailProvider()).toBe('graph')
  })
})
