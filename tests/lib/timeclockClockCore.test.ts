import { beforeEach, describe, expect, it, vi } from 'vitest'

// Right to work (owner decision, 12 December 2026) has its own tests; here nobody is blocked.
vi.mock('@/lib/employees/right-to-work-loader', () => ({
  loadRightToWorkVerdicts: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map() })),
  loadRightToWorkVerdictsByIds: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map(), people: new Map() })),
}))

/**
 * The clock shared by the kiosk and the till (src/lib/timeclock/clock-core.ts). The kiosk's own
 * behaviour is covered by the existing tests/actions/timeclock*.test.ts suites, which call
 * clockIn and clockOut unchanged. These tests cover what the till adds: no PIN check, its device
 * on the audit row, the same payroll side effects, and refusals kept apart from database faults.
 */

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn() }))
vi.mock('@/lib/rota/payroll-approval-invalidation', () => ({ clearPayrollApprovalsForDate: vi.fn(async () => true) }))

import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/app/actions/audit'
import { reportCronFailure } from '@/lib/cron/alerting'
import { clearPayrollApprovalsForDate } from '@/lib/rota/payroll-approval-invalidation'
import { performClockIn, performClockOut } from '@/lib/timeclock/clock-core'

type Result = { data: unknown; error: unknown }

interface Tables {
  employee?: Result
  openSession?: Result
  insert?: Result
  close?: Result
}

const inserts: unknown[] = []

function fakeAdmin(tables: Tables) {
  const from = vi.fn((table: string) => {
    const c: Record<string, unknown> = {}
    let action = 'select'
    for (const method of ['select', 'eq', 'is', 'limit', 'order', 'gte', 'lte']) c[method] = () => c
    c.insert = (row: unknown) => {
      action = 'insert'
      inserts.push(row)
      return c
    }
    c.update = () => {
      action = 'update'
      return c
    }
    const answer = (): Result => {
      if (table === 'employees') return tables.employee ?? { data: null, error: null }
      if (table === 'rota_shifts') return { data: [], error: null }
      if (table === 'timeclock_sessions') {
        if (action === 'insert') return tables.insert ?? { data: { id: 'sess-1', employee_id: 'emp-1', clock_in_at: '2026-11-29T18:00:00.000Z' }, error: null }
        if (action === 'update') return tables.close ?? { data: { id: 'sess-1', employee_id: 'emp-1', clock_in_at: '2026-11-29T18:00:00.000Z' }, error: null }
        return tables.openSession ?? { data: null, error: null }
      }
      throw new Error(`Unexpected table: ${table}`)
    }
    c.single = async () => answer()
    c.maybeSingle = async () => answer()
    c.then = (resolve: (value: Result) => unknown) => Promise.resolve(answer()).then(resolve)
    return c
  })
  vi.mocked(createAdminClient).mockReturnValue({ from } as never)
}

const ACTIVE = { employee_id: 'emp-1', status: 'Active', employment_end_date: null, timeclock_pin_hash: 'scrypt:aa:bb' }
const TILL = { kind: 'till', deviceId: 'till-1' } as const

beforeEach(() => {
  vi.clearAllMocks()
  inserts.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('performClockIn for the till', () => {
  it('clocks in without a PIN, records the till and its device, and clears payroll as the kiosk does', async () => {
    fakeAdmin({ employee: { data: ACTIVE, error: null } })

    const outcome = await performClockIn('emp-1', TILL)

    expect(outcome).toEqual({
      kind: 'done',
      session: { id: 'sess-1', employee_id: 'emp-1', clock_in_at: '2026-11-29T18:00:00.000Z' },
      at: '2026-11-29T18:00:00.000Z',
    })
    expect(inserts).toHaveLength(1)
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_type: 'clock_in',
        additional_info: expect.objectContaining({ employee_id: 'emp-1', source: 'till', device_id: 'till-1' }),
      }),
    )
    expect(clearPayrollApprovalsForDate).toHaveBeenCalledTimes(1)
    expect(reportCronFailure).not.toHaveBeenCalled()
  })

  it("refuses someone already clocked in with the kiosk's sentence", async () => {
    fakeAdmin({ employee: { data: ACTIVE, error: null }, openSession: { data: { id: 'open-1' }, error: null } })
    await expect(performClockIn('emp-1', TILL)).resolves.toEqual({ kind: 'refused', message: 'Already clocked in. Please clock out first.' })
    expect(inserts).toHaveLength(0)
  })

  it('treats the open-session unique index as the same refusal', async () => {
    fakeAdmin({ employee: { data: ACTIVE, error: null }, insert: { data: null, error: { code: '23505', message: 'duplicate key' } } })
    await expect(performClockIn('emp-1', TILL)).resolves.toEqual({ kind: 'refused', message: 'Already clocked in. Please clock out first.' })
  })

  it('reports a database fault as failed, apart from refusals', async () => {
    fakeAdmin({ employee: { data: ACTIVE, error: null }, insert: { data: null, error: { code: '42501', message: 'permission denied' } } })
    const outcome = await performClockIn('emp-1', TILL)
    expect(outcome.kind).toBe('failed')
  })

  it('reports a failed employee read as failed, and no row as a refusal', async () => {
    fakeAdmin({ employee: { data: null, error: { code: '57014', message: 'timeout' } } })
    expect((await performClockIn('emp-1', TILL)).kind).toBe('failed')
    fakeAdmin({ employee: { data: null, error: { code: 'PGRST116', message: 'no rows' } } })
    await expect(performClockIn('emp-1', TILL)).resolves.toEqual({ kind: 'refused', message: 'Employee not found' })
  })

  it('still refuses a leaver', async () => {
    fakeAdmin({ employee: { data: { ...ACTIVE, status: 'Former' }, error: null } })
    await expect(performClockIn('emp-1', TILL)).resolves.toEqual({ kind: 'refused', message: 'Employee is not active' })
  })
})

describe('performClockIn for the kiosk', () => {
  it('runs the identity check before writing, and keeps its audit row as it was', async () => {
    fakeAdmin({ employee: { data: ACTIVE, error: null } })
    const verify = vi.fn(async () => ({ ok: false as const, error: 'Timeclock PIN did not match.' }))

    await expect(performClockIn('emp-1', { kind: 'verify', verify })).resolves.toEqual({ kind: 'refused', message: 'Timeclock PIN did not match.' })
    expect(verify).toHaveBeenCalledTimes(1)
    expect(inserts).toHaveLength(0)

    verify.mockResolvedValue({ ok: true } as never)
    await performClockIn('emp-1', { kind: 'verify', verify })
    const info = vi.mocked(logAuditEvent).mock.calls[0][0].additional_info as Record<string, unknown>
    expect(Object.keys(info).sort()).toEqual(['employee_id', 'work_date'])
  })
})

describe('performClockOut for the till', () => {
  it('clocks out and records the till', async () => {
    fakeAdmin({ employee: { data: ACTIVE, error: null }, openSession: { data: { id: 'sess-1', work_date: '2026-11-29' }, error: null } })

    const outcome = await performClockOut('emp-1', TILL)

    expect(outcome.kind).toBe('done')
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ operation_type: 'clock_out', additional_info: expect.objectContaining({ source: 'till', device_id: 'till-1' }) }),
    )
    expect(clearPayrollApprovalsForDate).toHaveBeenCalledWith(expect.anything(), '2026-11-29', { sessionId: 'sess-1' })
  })

  it('refuses someone not clocked in, and reports a failed lookup as failed', async () => {
    fakeAdmin({ employee: { data: ACTIVE, error: null } })
    await expect(performClockOut('emp-1', TILL)).resolves.toEqual({ kind: 'refused', message: 'No open clock-in session found.' })
    fakeAdmin({ employee: { data: ACTIVE, error: null }, openSession: { data: null, error: { code: '57014', message: 'timeout' } } })
    expect((await performClockOut('emp-1', TILL)).kind).toBe('failed')
  })
})
