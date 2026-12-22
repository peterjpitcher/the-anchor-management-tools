import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A fault a five-minute cron meets on every run is reported at most once an hour, through a
// claim in idempotency_keys (an in-memory flag does not survive between serverless calls).

vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/api/idempotency', () => ({
  claimIdempotencyKey: vi.fn(),
  computeIdempotencyRequestHash: vi.fn(() => 'hash'),
  persistIdempotencyResponse: vi.fn(async () => undefined),
  releaseIdempotencyClaim: vi.fn(async () => undefined),
}))

import { reportCronFailureThrottled } from '@/lib/cron/alerting'
import { sendEmail } from '@/lib/email/emailService'
import { claimIdempotencyKey, persistIdempotencyResponse, releaseIdempotencyClaim } from '@/lib/api/idempotency'

const db = {} as never

describe('reportCronFailureThrottled', () => {
  const savedInbox = process.env.CRON_ALERT_EMAIL

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.CRON_ALERT_EMAIL = 'alerts@example.test'
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(sendEmail).mockResolvedValue({ success: true } as never)
  })

  afterEach(() => {
    if (savedInbox === undefined) delete process.env.CRON_ALERT_EMAIL
    else process.env.CRON_ALERT_EMAIL = savedInbox
    vi.restoreAllMocks()
  })

  it('sends the first alert and keeps the claim for the hour', async () => {
    vi.mocked(claimIdempotencyKey).mockResolvedValue({ state: 'claimed' })

    const outcome = await reportCronFailureThrottled(db, 'marketing-campaigns', new Error('hours unreadable'), {
      stage: 'return_visit_closure_gate',
      everyHours: 1,
    })

    expect(outcome).toEqual({ sent: true, throttled: false })
    expect(claimIdempotencyKey).toHaveBeenCalledWith(db, 'cron-alert:marketing-campaigns:return_visit_closure_gate', 'hash', 1)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(sendEmail).mock.calls[0][0].html)).toContain('return_visit_closure_gate')
    expect(persistIdempotencyResponse).toHaveBeenCalledWith(db, 'cron-alert:marketing-campaigns:return_visit_closure_gate', 'hash', { state: 'alerted' }, 1)
  })

  it('sends nothing while the claim from an earlier run still holds', async () => {
    vi.mocked(claimIdempotencyKey).mockResolvedValue({ state: 'replay', response: { state: 'alerted' } })

    const outcome = await reportCronFailureThrottled(db, 'marketing-campaigns', new Error('hours unreadable'), { stage: 'x' })

    expect(outcome).toEqual({ sent: false, throttled: true })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('gives the claim back when the alert could not be sent, so the next run tries again', async () => {
    vi.mocked(claimIdempotencyKey).mockResolvedValue({ state: 'claimed' })
    vi.mocked(sendEmail).mockResolvedValue({ success: false, error: 'provider down' } as never)

    const outcome = await reportCronFailureThrottled(db, 'marketing-campaigns', new Error('x'), { stage: 'x' })

    expect(outcome).toEqual({ sent: false, throttled: false })
    expect(releaseIdempotencyClaim).toHaveBeenCalledTimes(1)
    expect(persistIdempotencyResponse).not.toHaveBeenCalled()
  })

  it('alerts anyway when the throttle itself cannot be read', async () => {
    vi.mocked(claimIdempotencyKey).mockRejectedValue(new Error('idempotency_keys unreachable'))

    const outcome = await reportCronFailureThrottled(db, 'marketing-campaigns', new Error('x'), { stage: 'x' })

    expect(outcome).toEqual({ sent: true, throttled: false })
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })
})
