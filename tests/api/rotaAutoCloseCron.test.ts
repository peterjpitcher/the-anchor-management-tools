import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Closing a forgotten session changes pay, so the cron clears the payroll approval covering its
// work date. When that clear (or the pay period lookup that names it) fails, the run still
// succeeds, the summary names the work dates and the owner is emailed through the cron alert.

const authorizeCronRequestMock = vi.fn()
const createAdminClientMock = vi.fn()
const reportCronFailureMock = vi.fn()

vi.mock('@/lib/cron/alerting', () => ({
  reportCronFailure: (...args: unknown[]) => reportCronFailureMock(...args),
}))
vi.mock('@/lib/cron-auth', () => ({
  authorizeCronRequest: (request: unknown) => authorizeCronRequestMock(request),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => createAdminClientMock(),
}))

import { GET } from '@/app/api/cron/rota-auto-close/route'

const DB_REFUSAL = { message: 'permission denied for table', code: '42501' }

type OpenSession = {
  id: string
  employee_id: string
  work_date: string
  clock_in_at: string
  linked_shift_id: string | null
  rota_shifts: { start_time: string; end_time: string; shift_date: string; is_overnight: boolean } | null
}

type Options = {
  periodsError?: boolean
  approvalDeleteError?: boolean
  sessions?: OpenSession[]
  /** Session ids a person clocked out between the read and the close. */
  closedMeanwhile?: string[]
}

// Clocked in at 18:00 BST on Monday 6 July, still open at 05:30 on Tuesday 7 July.
const YESTERDAY_SESSIONS: OpenSession[] = [
  { id: 'sess-1', employee_id: 'emp-1', work_date: '2026-07-06', clock_in_at: '2026-07-06T17:00:00Z', linked_shift_id: null, rota_shifts: null },
  { id: 'sess-2', employee_id: 'emp-2', work_date: '2026-07-06', clock_in_at: '2026-07-06T17:00:00Z', linked_shift_id: null, rota_shifts: null },
]

function makeAdmin(options: Options = {}) {
  const sessionUpdates: Array<Record<string, unknown>> = []
  const updateFilters: Array<{ id: string; openOnly: boolean }> = []
  const approvalDeletes: Array<{ year: number; month: number }> = []

  const from = vi.fn((table: string) => {
    if (table === 'timeclock_sessions') {
      return {
        select: vi.fn(() => ({
          is: vi.fn().mockResolvedValue({ data: options.sessions ?? YESTERDAY_SESSIONS, error: null }),
        })),
        update: vi.fn((payload: Record<string, unknown>) => {
          sessionUpdates.push(payload)
          return {
            eq: vi.fn((_column: string, id: string) => ({
              is: vi.fn((column: string) => {
                updateFilters.push({ id, openOnly: column === 'clock_out_at' })
                return {
                  select: vi.fn().mockResolvedValue({
                    data: options.closedMeanwhile?.includes(id) ? [] : [{ id }],
                    error: null,
                  }),
                }
              }),
            })),
          }
        }),
      }
    }
    if (table === 'payroll_periods') {
      const lookup = options.periodsError
        ? { data: null, error: DB_REFUSAL }
        : { data: [{ year: 2026, month: 7 }], error: null }
      return {
        select: vi.fn(() => ({ lte: vi.fn(() => ({ gte: vi.fn().mockResolvedValue(lookup) })) })),
      }
    }
    if (table === 'payroll_month_approvals') {
      return {
        delete: vi.fn(() => ({
          eq: vi.fn((_yearColumn: string, year: number) => ({
            eq: vi.fn((_monthColumn: string, month: number) => ({
              // Only an approval not yet emailed is deleted.
              is: vi.fn(() => {
                approvalDeletes.push({ year, month })
                return Promise.resolve({ error: options.approvalDeleteError ? DB_REFUSAL : null })
              }),
            })),
          })),
        })),
        // No sent approval is left, so nothing is marked stale.
        select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) })) })) })),
      }
    }
    throw new Error(`Unexpected table: ${table}`)
  })

  createAdminClientMock.mockReturnValue({ from })
  return { sessionUpdates, approvalDeletes, updateFilters }
}

async function runCron(): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await GET(new Request('https://example.test/api/cron/rota-auto-close'))
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

describe('/api/cron/rota-auto-close payroll approval clearing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authorizeCronRequestMock.mockReturnValue({ authorized: true })
    // 05:30 London (BST), inside the cron's 04:00 to 06:00 window.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-07-07T04:30:00Z'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('closes the sessions, names the work date and alerts the owner when the approval delete is refused', async () => {
    const admin = makeAdmin({ approvalDeleteError: true })

    const { status, body } = await runCron()

    expect(status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.closed).toBe(2)
    expect(admin.sessionUpdates).toHaveLength(2)
    expect(body.payrollApprovalsNotCleared).toEqual(['2026-07-06'])
    expect(reportCronFailureMock).toHaveBeenCalledTimes(1)
    const [cronName, error, context] = reportCronFailureMock.mock.calls[0]
    expect(cronName).toBe('rota-auto-close')
    expect((error as Error).message).toBe(
      'The payroll approval could not be cleared for 1 work date(s) after auto-closing sessions',
    )
    expect(context).toMatchObject({ work_dates: ['2026-07-06'] })
  })

  it('names the work date and alerts the owner when the pay period lookup fails', async () => {
    const admin = makeAdmin({ periodsError: true })

    const { status, body } = await runCron()

    expect(status).toBe(200)
    expect(body.closed).toBe(2)
    expect(admin.approvalDeletes).toHaveLength(0)
    expect(body.payrollApprovalsNotCleared).toEqual(['2026-07-06'])
    expect(reportCronFailureMock).toHaveBeenCalledTimes(1)
  })

  it('reports nothing extra when every approval is cleared', async () => {
    const admin = makeAdmin()

    const { status, body } = await runCron()

    expect(status).toBe(200)
    expect(body.closed).toBe(2)
    expect(admin.approvalDeletes).toEqual([
      { year: 2026, month: 7 },
      { year: 2026, month: 7 },
    ])
    expect(body).not.toHaveProperty('payrollApprovalsNotCleared')
    expect(reportCronFailureMock).not.toHaveBeenCalled()
  })
})

describe('/api/cron/rota-auto-close only closes forgotten sessions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authorizeCronRequestMock.mockReturnValue({ authorized: true })
    vi.useFakeTimers({ toFake: ['Date'] })
    // 05:30 BST on Tuesday 7 July 2026.
    vi.setSystemTime(new Date('2026-07-07T04:30:00Z'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('leaves alone someone who clocked in this morning', async () => {
    const admin = makeAdmin({
      sessions: [
        { id: 'early', employee_id: 'emp-1', work_date: '2026-07-07', clock_in_at: '2026-07-07T03:45:00Z', linked_shift_id: null, rota_shifts: null },
      ],
    })

    const { body } = await runCron()

    expect(body.closed).toBe(0)
    expect(body.leftOpen).toBe(1)
    expect(admin.sessionUpdates).toHaveLength(0)
  })

  it('leaves alone an overnight shift from last night that is scheduled to end after now', async () => {
    const admin = makeAdmin({
      sessions: [
        {
          id: 'late-event',
          employee_id: 'emp-1',
          work_date: '2026-07-06',
          clock_in_at: '2026-07-06T21:00:00Z', // 22:00 BST, 7.5 hours ago
          linked_shift_id: 'shift-1',
          rota_shifts: { start_time: '22:00:00', end_time: '06:00:00', shift_date: '2026-07-06', is_overnight: true },
        },
      ],
    })

    const { body } = await runCron()

    expect(body.closed).toBe(0)
    expect(admin.sessionUpdates).toHaveLength(0)
  })

  it('closes a forgotten session at its scheduled end, only while it is still open', async () => {
    const admin = makeAdmin({
      sessions: [
        {
          id: 'forgot',
          employee_id: 'emp-1',
          work_date: '2026-07-06',
          clock_in_at: '2026-07-06T16:00:00Z', // 17:00 BST
          linked_shift_id: 'shift-1',
          rota_shifts: { start_time: '17:00:00', end_time: '23:00:00', shift_date: '2026-07-06', is_overnight: false },
        },
      ],
    })

    const { body } = await runCron()

    expect(body.closed).toBe(1)
    expect(admin.sessionUpdates[0]).toMatchObject({
      clock_out_at: '2026-07-06T22:00:00.000Z', // 23:00 BST
      is_auto_close: true,
      auto_close_reason: 'scheduled_end',
    })
    expect(admin.updateFilters).toEqual([{ id: 'forgot', openOnly: true }])
  })

  it('never puts the clock-out before the clock-in: a clock-in after the scheduled end closes at 23:59', async () => {
    const admin = makeAdmin({
      sessions: [
        {
          id: 'after-end',
          employee_id: 'emp-1',
          work_date: '2026-07-06',
          clock_in_at: '2026-07-06T21:30:00Z', // 22:30 BST, after the 22:00 scheduled end
          linked_shift_id: 'shift-1',
          rota_shifts: { start_time: '17:00:00', end_time: '22:00:00', shift_date: '2026-07-06', is_overnight: false },
        },
      ],
    })

    const { body } = await runCron()

    expect(body.closed).toBe(1)
    expect(admin.sessionUpdates[0]).toMatchObject({
      clock_out_at: '2026-07-06T22:59:00.000Z', // 23:59 BST
      auto_close_reason: 'fallback_0500',
    })
  })

  it('caps the clock-out at now for a session open more than 12 hours whose shift ends later', async () => {
    const admin = makeAdmin({
      sessions: [
        {
          id: 'long',
          employee_id: 'emp-1',
          work_date: '2026-07-06',
          clock_in_at: '2026-07-06T14:00:00Z', // 15:00 BST, 14.5 hours ago
          linked_shift_id: 'shift-1',
          rota_shifts: { start_time: '15:00:00', end_time: '07:00:00', shift_date: '2026-07-06', is_overnight: true },
        },
      ],
    })

    const { body } = await runCron()

    expect(body.closed).toBe(1)
    expect(admin.sessionUpdates[0]).toMatchObject({ clock_out_at: '2026-07-07T04:30:00.000Z' })
  })

  it('does not count or clear payroll for a session a person clocked out in the meantime', async () => {
    const admin = makeAdmin({ closedMeanwhile: ['sess-1'] })

    const { body } = await runCron()

    expect(body.closed).toBe(1)
    expect(admin.approvalDeletes).toHaveLength(1)
  })
})
