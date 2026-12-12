// @vitest-environment node
// The daily staff documents cron: authorised before anything is read, a step that fails does not
// stop the others and is alerted, and the lookback is bounded. Run under both zones.
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  starters: vi.fn(),
  birthdays: vi.fn(),
  pay: vi.fn(),
  rates: vi.fn(),
  outstanding: vi.fn(),
  alert: vi.fn(),
  optOut: vi.fn(),
}))

vi.mock('@/lib/signing/new-starter', () => ({ runNewStarterSweep: mocks.starters }))
vi.mock('@/lib/signing/staff-birthdays', () => ({ runEighteenthBirthdays: mocks.birthdays }))
vi.mock('@/lib/signing/pay-change', () => ({ runPayChangeNotices: mocks.pay }))
vi.mock('@/lib/signing/pay-rates-reminder', () => ({ runPayRatesReminder: mocks.rates }))
vi.mock('@/lib/signing/staff-document-alerts', () => ({ runOutstandingStaffDocuments: mocks.outstanding, runOptOutTemplateReminder: mocks.optOut }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/cron/run-recorder', () => ({ withCronRun: (_name: string, handler: unknown) => handler }))

import { GET, maxDuration } from '@/app/api/cron/staff-documents-daily/route'

function request(path = '/api/cron/staff-documents-daily', secret: string | null = 'test-secret'): NextRequest {
  return new NextRequest(`https://management.example.test${path}`, {
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.CRON_SECRET = 'test-secret'
  mocks.starters.mockResolvedValue({ considered: 1, documentsSent: 0, stillBlocked: 0, managerEmails: 0, notAttempted: 0, optOutPending: [], errors: [] })
  mocks.birthdays.mockResolvedValue({ turning: 0, blocked: 0, optOutPending: [], errors: [] })
  mocks.pay.mockResolvedValue({ sent: 0, failed: 0, notAttempted: 0, errors: [] })
  mocks.rates.mockResolvedValue({ inWindow: false })
  mocks.outstanding.mockResolvedValue({ outstanding: 0, sent: false })
  mocks.optOut.mockResolvedValue({ pending: 0, sent: false })
  mocks.alert.mockResolvedValue(undefined)
})

describe('GET /api/cron/staff-documents-daily', () => {
  it('has its own time limit', () => {
    expect(maxDuration).toBe(300)
  })

  it('answers 401 and reads nothing without the cron secret', async () => {
    for (const bad of [null, 'wrong']) {
      const response = await GET(request('/api/cron/staff-documents-daily', bad))
      expect(response.status).toBe(401)
    }
    expect(mocks.starters).not.toHaveBeenCalled()
    expect(mocks.outstanding).not.toHaveBeenCalled()
  })

  it('runs every step in order and answers 200 when all went', async () => {
    const response = await GET(request())
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ success: true, failedItems: 0 })
    expect(mocks.starters).toHaveBeenCalledTimes(1)
    expect(mocks.birthdays).toHaveBeenCalledTimes(1)
    expect(mocks.pay).toHaveBeenCalledTimes(1)
    expect(mocks.rates).toHaveBeenCalledTimes(1)
    expect(mocks.outstanding).toHaveBeenCalledTimes(1)
    expect(mocks.optOut).toHaveBeenCalledTimes(1)
    expect(mocks.alert).not.toHaveBeenCalled()
  })

  it('passes everyone waiting on the opt-out template, from both jobs, to the template email', async () => {
    mocks.starters.mockResolvedValue({ considered: 1, documentsSent: 0, stillBlocked: 0, managerEmails: 0, notAttempted: 0, optOutPending: [{ employeeId: 'a', name: 'Sam' }], errors: [] })
    mocks.birthdays.mockResolvedValue({ turning: 1, blocked: 0, optOutPending: [{ employeeId: 'b', name: 'Alex' }], errors: [] })
    await GET(request())
    expect(mocks.optOut.mock.calls[0][0].people).toEqual([{ employeeId: 'a', name: 'Sam' }, { employeeId: 'b', name: 'Alex' }])
  })

  it('does not let one failing step stop the rest, answers 207 and alerts', async () => {
    mocks.birthdays.mockRejectedValue(new Error('Could not read who is turning 18: permission denied'))
    const response = await GET(request())
    expect(response.status).toBe(207)
    const body = await response.json()
    expect(body.failedItems).toBe(1)
    expect(body.errors[0]).toContain('18th birthdays')
    expect(mocks.pay).toHaveBeenCalledTimes(1)
    expect(mocks.outstanding).toHaveBeenCalledTimes(1)
    expect(mocks.alert).toHaveBeenCalledTimes(1)
    expect(mocks.alert.mock.calls[0][0]).toBe('staff-documents-daily')
  })

  it('counts items the sweep left behind, so they are alerted', async () => {
    mocks.starters.mockResolvedValue({ considered: 5, documentsSent: 0, stillBlocked: 0, managerEmails: 0, notAttempted: 3, errors: ['id-1: boom'] })
    const response = await GET(request())
    expect(response.status).toBe(207)
    expect((await response.json()).failedItems).toBe(2)
  })

  it('passes a bounded lookback to the birthday and pay steps', async () => {
    await GET(request('/api/cron/staff-documents-daily?lookback=3'))
    expect(mocks.birthdays.mock.calls[0][0].lookbackDays).toBe(3)
    expect(mocks.pay.mock.calls[0][0].lookbackDays).toBe(3)
    for (const bad of ['-1', '99', 'abc', '1.5']) {
      const response = await GET(request(`/api/cron/staff-documents-daily?lookback=${bad}`))
      expect(response.status).toBe(400)
    }
  })
})
