import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Right to work at the kiosk and the till (src/lib/timeclock/clock-core.ts; owner decision,
 * 12 December 2026). A blocked person is refused a clock-in in plain words and nothing is written;
 * clock-out is never gated, so someone already clocked in can always finish.
 */

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn() }))
vi.mock('@/lib/rota/payroll-approval-invalidation', () => ({ clearPayrollApprovalsForDate: vi.fn(async () => true) }))

import { createAdminClient } from '@/lib/supabase/admin'
import { performClockIn, performClockOut } from '@/lib/timeclock/clock-core'
import { RIGHT_TO_WORK_KIOSK_MESSAGE } from '@/lib/employees/right-to-work'

type Row = Record<string, unknown>
const SESSION = { id: 'sess-1', employee_id: 'emp-1', clock_in_at: '2026-12-14T18:00:00.000Z' }

interface World {
  employee: Row
  records: Row[]
  setting?: unknown
  openSession?: Row | null
  recordsError?: boolean
  inserts: Row[]
  updates: Row[]
}

function install(world: World): void {
  const from = (table: string) => {
    let action = 'select'
    const c: Record<string, unknown> = {}
    for (const method of ['select', 'eq', 'is', 'limit', 'order', 'gte', 'lte']) c[method] = () => c
    c.in = () => c
    c.insert = (row: Row) => { action = 'insert'; world.inserts.push(row); return c }
    c.update = (row: Row) => { action = 'update'; world.updates.push(row); return c }
    const answer = (many = false): { data: unknown; error: unknown } => {
      if (table === 'employees') {
        // The clock reads one person with .single(); the right to work loader reads a list.
        return { data: many ? [world.employee] : world.employee, error: null }
      }
      if (table === 'employee_right_to_work') return world.recordsError ? { data: null, error: { code: '500', message: 'down' } } : { data: world.records, error: null }
      if (table === 'system_settings') return { data: world.setting === undefined ? null : { value: world.setting, updated_at: null }, error: null }
      if (table === 'rota_shifts') return { data: [], error: null }
      if (table === 'timeclock_sessions') {
        if (action === 'insert' || action === 'update') return { data: SESSION, error: null }
        return { data: world.openSession ?? null, error: null }
      }
      throw new Error(`Unexpected table: ${table}`)
    }
    c.single = async () => answer()
    c.maybeSingle = async () => answer()
    c.then = (resolve: (value: unknown) => unknown) => Promise.resolve(answer(true)).then(resolve)
    return c
  }
  vi.mocked(createAdminClient).mockReturnValue({ from } as never)
}

const TILL = { kind: 'till', deviceId: 'till-1' } as const
const base = { employee_id: 'emp-1', first_name: 'Sam', last_name: 'Lee', preferred_name: null, status: 'Active', employment_end_date: null }
const newStarter = { ...base, onboarding_completed_at: '2026-12-14T09:00:00Z', created_at: '2026-12-10T09:00:00Z' }
const existing = { ...base, onboarding_completed_at: '2026-05-01T09:00:00Z', created_at: '2026-05-01T09:00:00Z' }
const goodRecord = { employee_id: 'emp-1', check_method: 'online', verification_date: '2026-12-14', follow_up_date: null }

function world(partial: Partial<World>): World {
  return { employee: existing, records: [], inserts: [], updates: [], ...partial }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('clocking in without a recorded right to work check', () => {
  it('refuses a new starter with no check, in plain words, and writes nothing', async () => {
    const w = world({ employee: newStarter })
    install(w)
    await expect(performClockIn('emp-1', TILL)).resolves.toEqual({ kind: 'refused', message: RIGHT_TO_WORK_KIOSK_MESSAGE })
    expect(RIGHT_TO_WORK_KIOSK_MESSAGE).toBe('You cannot clock in yet. Please see a manager.')
    expect(w.inserts).toHaveLength(0)
    expect(w.updates).toHaveLength(0)
  })

  it('refuses a new starter whose record has no check method', async () => {
    const w = world({ employee: newStarter, records: [{ ...goodRecord, check_method: null }] })
    install(w)
    expect((await performClockIn('emp-1', TILL)).kind).toBe('refused')
    expect(w.inserts).toHaveLength(0)
  })

  it('lets a new starter in once the check is recorded', async () => {
    const w = world({ employee: newStarter, records: [goodRecord] })
    install(w)
    expect((await performClockIn('emp-1', TILL)).kind).toBe('done')
    expect(w.inserts).toHaveLength(1)
  })

  it('does not block existing staff with no check while the switch is off', async () => {
    const w = world({ employee: existing })
    install(w)
    expect((await performClockIn('emp-1', TILL)).kind).toBe('done')
  })

  it('refuses existing staff with no check once the switch is on', async () => {
    const w = world({ employee: existing, setting: { value: true } })
    install(w)
    await expect(performClockIn('emp-1', TILL)).resolves.toEqual({ kind: 'refused', message: RIGHT_TO_WORK_KIOSK_MESSAGE })
    expect(w.inserts).toHaveLength(0)
  })

  it('refuses a new starter whose document has expired', async () => {
    const w = world({ employee: newStarter, records: [{ ...goodRecord, follow_up_date: '2026-01-01' }] })
    install(w)
    expect((await performClockIn('emp-1', TILL)).kind).toBe('refused')
  })

  it('fails closed, without writing, when the check records cannot be read', async () => {
    const w = world({ employee: newStarter, recordsError: true })
    install(w)
    expect((await performClockIn('emp-1', TILL)).kind).toBe('failed')
    expect(w.inserts).toHaveLength(0)
  })
})

describe('clocking out', () => {
  it('always works for someone blocked who is already clocked in, and leaves the session intact', async () => {
    const w = world({ employee: newStarter, setting: { value: true }, openSession: { id: 'sess-1', work_date: '2026-12-14' } })
    install(w)
    const outcome = await performClockOut('emp-1', TILL)
    expect(outcome.kind).toBe('done')
    // Only the session's own end time is written.
    expect(w.updates).toHaveLength(1)
    expect(Object.keys(w.updates[0])).toContain('clock_out_at')
  })
})
