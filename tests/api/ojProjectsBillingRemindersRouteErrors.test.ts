import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('@/lib/cron-auth', () => ({
  authorizeCronRequest: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

vi.mock('@/lib/microsoft-graph', () => ({
  isGraphConfigured: vi.fn(),
  sendInternalReminder: vi.fn(),
}))

vi.mock('@/lib/api/idempotency', () => ({
  claimIdempotencyKey: vi.fn(),
  computeIdempotencyRequestHash: vi.fn(),
  persistIdempotencyResponse: vi.fn(),
  releaseIdempotencyClaim: vi.fn(),
}))

import { authorizeCronRequest } from '@/lib/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { isGraphConfigured, sendInternalReminder } from '@/lib/microsoft-graph'
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  releaseIdempotencyClaim,
} from '@/lib/api/idempotency'
import { GET } from '@/app/api/cron/oj-projects-billing-reminders/route'

describe('oj projects billing reminders route error payloads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    // Friday 30 January 2026: three days before billing on Monday 2 February
    // (the first weekday of February; the 1st is a Sunday).
    vi.setSystemTime(new Date('2026-01-30T12:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  function arrangeSuccessfulSend() {
    ;(authorizeCronRequest as unknown as Mock).mockReturnValue({ authorized: true })
    ;(createAdminClient as unknown as Mock).mockReturnValue({})
    ;(isGraphConfigured as unknown as Mock).mockReturnValue(true)
    ;(computeIdempotencyRequestHash as unknown as Mock).mockReturnValue('hash-1')
    ;(claimIdempotencyKey as unknown as Mock).mockResolvedValue({ state: 'claimed' })
    ;(sendInternalReminder as unknown as Mock).mockResolvedValue({ success: true })
  }

  it('names the real billing day, the first weekday, not the 1st', async () => {
    // Sunday 1 February 2026: one day before billing on Monday 2 February.
    vi.setSystemTime(new Date('2026-02-01T12:00:00.000Z'))
    arrangeSuccessfulSend()

    const response = await GET(new Request('http://localhost/api/cron/oj-projects-billing-reminders'))
    const payload = await response.json()

    expect(payload).toMatchObject({
      sent: true,
      days_until_billing: 1,
      billing_date: '2026-02-02',
      period_start: '2026-01-01',
      period_end: '2026-01-31',
    })
    const [subject, body] = (sendInternalReminder as unknown as Mock).mock.calls[0]
    expect(subject).toContain('Monday 2 February 2026')
    expect(body).toContain('Billing period: 2026-01-01 to 2026-01-31')
  })

  it('does not send two days before billing', async () => {
    vi.setSystemTime(new Date('2026-01-31T12:00:00.000Z'))
    arrangeSuccessfulSend()

    const response = await GET(new Request('http://localhost/api/cron/oj-projects-billing-reminders'))
    const payload = await response.json()

    expect(payload).toEqual({ sent: false, days_until_billing: 2 })
    expect(sendInternalReminder).not.toHaveBeenCalled()
  })

  it('honours the email kill switch', async () => {
    vi.stubEnv('SUSPEND_ALL_EMAIL', 'true')
    arrangeSuccessfulSend()

    const response = await GET(new Request('http://localhost/api/cron/oj-projects-billing-reminders'))
    const payload = await response.json()

    expect(payload).toMatchObject({ sent: false, skipped: true, reason: 'email_suspended', switch: 'SUSPEND_ALL_EMAIL' })
    expect(sendInternalReminder).not.toHaveBeenCalled()
    expect(claimIdempotencyKey).not.toHaveBeenCalled()
  })

  it('returns generic send failure payload when reminder dispatch fails', async () => {
    ;(authorizeCronRequest as unknown as Mock).mockReturnValue({ authorized: true })
    ;(createAdminClient as unknown as Mock).mockReturnValue({})
    ;(isGraphConfigured as unknown as Mock).mockReturnValue(true)
    ;(computeIdempotencyRequestHash as unknown as Mock).mockReturnValue('hash-1')
    ;(claimIdempotencyKey as unknown as Mock).mockResolvedValue({ state: 'claimed' })
    ;(sendInternalReminder as unknown as Mock).mockResolvedValue({
      success: false,
      error: 'sensitive graph diagnostics',
    })
    ;(releaseIdempotencyClaim as unknown as Mock).mockResolvedValue(undefined)

    const response = await GET(new Request('http://localhost/api/cron/oj-projects-billing-reminders'))
    const payload = await response.json()

    expect(response.status).toBe(500)
    expect(payload).toEqual({ sent: false, error: 'Failed to send reminder' })
    expect(releaseIdempotencyClaim).toHaveBeenCalledTimes(1)
  })
})

