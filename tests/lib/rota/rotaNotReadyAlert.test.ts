import { beforeEach, describe, expect, it, vi } from 'vitest'

const sendEmailMock = vi.fn()
const claimMock = vi.fn()
const persistMock = vi.fn()
const releaseMock = vi.fn()
const reportCronFailureMock = vi.fn()
const resolveManagerMock = vi.fn()

vi.mock('@/lib/email/emailService', () => ({ sendEmail: (...args: unknown[]) => sendEmailMock(...args) }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: (...args: unknown[]) => reportCronFailureMock(...args) }))
vi.mock('@/lib/rota/manager-email', () => ({ resolveRotaManagerEmail: (...args: unknown[]) => resolveManagerMock(...args) }))
vi.mock('@/lib/api/idempotency', () => ({
  computeIdempotencyRequestHash: vi.fn(() => 'hash'),
  claimIdempotencyKey: (...args: unknown[]) => claimMock(...args),
  persistIdempotencyResponse: (...args: unknown[]) => persistMock(...args),
  releaseIdempotencyClaim: (...args: unknown[]) => releaseMock(...args),
}))

import { alertManagerRotaNotReady, buildRotaNotReadyEmail } from '@/lib/rota/staff-email-not-ready-alert'

const insert = vi.fn()
const supabase = { from: vi.fn(() => ({ insert })) } as never
const INPUT = { weekId: 'week-1', weekStart: '2026-12-21', state: 'draft', reasons: ['The week is still a draft, so staff cannot see any of it.'] }

describe('rota not ready alert', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    insert.mockResolvedValue({ error: null })
    claimMock.mockResolvedValue({ state: 'claimed' })
    resolveManagerMock.mockResolvedValue({ email: 'manager@example.com' })
    sendEmailMock.mockResolvedValue({ success: true })
    reportCronFailureMock.mockResolvedValue(true)
  })

  it('names the week by its real weekday, with no dashes in the subject', () => {
    const { subject, html } = buildRotaNotReadyEmail(INPUT)
    expect(subject).toBe('Rota not sent to staff: week beginning Monday 21 December 2026')
    expect(subject).not.toMatch(/[\u2013\u2014]/)
    expect(html).toContain('/rota?week=2026-12-21')
  })

  it('emails the rota manager once and keeps the claim', async () => {
    expect(await alertManagerRotaNotReady(supabase, INPUT)).toBe('sent')
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({ to: 'manager@example.com' }))
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ email_type: 'manager_alert', status: 'sent' }))
    expect(persistMock).toHaveBeenCalled()
  })

  it('does not send again on a re-run', async () => {
    claimMock.mockResolvedValue({ state: 'replay', response: { state: 'sent' } })
    expect(await alertManagerRotaNotReady(supabase, INPUT)).toBe('already_sent')
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('falls back to the cron failure alert when no manager address is set', async () => {
    resolveManagerMock.mockResolvedValue({ error: 'not configured' })
    expect(await alertManagerRotaNotReady(supabase, INPUT)).toBe('escalated')
    expect(reportCronFailureMock).toHaveBeenCalledWith('rota-staff-email', expect.any(Error), expect.objectContaining({ weekStart: '2026-12-21' }))
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('respects the email kill switch: no escalation, and the claim is given back', async () => {
    sendEmailMock.mockResolvedValue({ success: false, code: 'email_suspended', error: 'suspended' })
    expect(await alertManagerRotaNotReady(supabase, INPUT)).toBe('suspended')
    expect(reportCronFailureMock).not.toHaveBeenCalled()
    expect(releaseMock).toHaveBeenCalled()
  })
})
