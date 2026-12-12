import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const { reportCronFailure, runRightToWorkDaily } = vi.hoisted(() => ({
  reportCronFailure: vi.fn(async () => true),
  runRightToWorkDaily: vi.fn(),
}))

vi.mock('@/lib/cron/alerting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cron/alerting')>()),
  reportCronFailure,
}))
vi.mock('@/lib/cron-auth', () => ({
  authorizeCronRequest: vi.fn((request: Request) =>
    request.headers.get('authorization') === 'Bearer secret' ? { authorized: true } : { authorized: false, reason: 'Unauthorized' }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/employees/right-to-work-daily', () => ({ runRightToWorkDaily }))

import { GET } from '@/app/api/cron/right-to-work-daily/route'

const call = (headers: Record<string, string> = {}) =>
  GET(new NextRequest('http://localhost/api/cron/right-to-work-daily', { headers }))

const counts = { today: '2026-12-14', suspended: null, missing: 2, warningsDue: 0, missingEmailSent: true, expiryEmailSent: false, warningsSent: 0, uncertain: 0, failed: 0, alreadyDone: 0, errors: [] }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('GET /api/cron/right-to-work-daily', () => {
  it('refuses a request without the cron secret before doing anything', async () => {
    const response = await call()
    expect(response.status).toBe(401)
    expect(runRightToWorkDaily).not.toHaveBeenCalled()
  })

  it('answers 200 with counts only when all went', async () => {
    runRightToWorkDaily.mockResolvedValue(counts)
    const response = await call({ authorization: 'Bearer secret' })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ success: true, missing: 2, failedItems: 0 })
  })

  it('answers 207 when an email failed or may not have arrived', async () => {
    runRightToWorkDaily.mockResolvedValue({ ...counts, failed: 1, uncertain: 1, errors: ['x'] })
    const response = await call({ authorization: 'Bearer secret' })
    expect(response.status).toBe(207)
    expect((await response.json()).failedItems).toBe(2)
  })

  it('answers 500 and alerts when staff cannot be read', async () => {
    runRightToWorkDaily.mockRejectedValue(new Error('Could not read employees: boom'))
    const response = await call({ authorization: 'Bearer secret' })
    expect(response.status).toBe(500)
    expect(reportCronFailure).toHaveBeenCalled()
  })
})
