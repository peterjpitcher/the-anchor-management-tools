import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

/**
 * Pay sticks to rota times (owner decision, 19 December 2026). A clock-in before the rota
 * start or a clock-out after its end is not paid unless a manager agreed it, and payroll
 * cannot be approved while clock-ins are unchecked or open, or a missed shift is unexplained.
 */

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(true) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/app/actions/timeclock', () => ({
  updateTimeclockSession: vi.fn().mockResolvedValue({ success: true }),
  createTimeclockSession: vi.fn().mockResolvedValue({ success: true, data: { id: 'new-session' } }),
  deleteTimeclockSession: vi.fn().mockResolvedValue({ success: true }),
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { approvePayrollMonth, getPayrollMonthData, updatePayrollRowTimes } from '@/app/actions/payroll'
import { called, createRecordingSupabase, firstArgsOf } from '../mocks/recordingSupabase'
import { updateTimeclockSession } from '@/app/actions/timeclock'

const mockedCreateAdminClient = createAdminClient as unknown as Mock
const mockedCreateClient = createClient as unknown as Mock

const employee = { employee_id: 'emp-1', first_name: 'Ryan', last_name: 'Bond', date_of_birth: '1990-01-01' }
const shift = {
  id: 'shift-1', employee_id: 'emp-1', shift_date: '2026-12-09', start_time: '16:00', end_time: '22:00',
  unpaid_break_minutes: 0, is_overnight: false, status: 'scheduled', department: 'bar', employees: employee,
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: 'session-1', employee_id: 'emp-1', work_date: '2026-12-09',
    clock_in_at: '2026-12-09T15:40:00Z', clock_out_at: '2026-12-09T22:15:00Z',
    linked_shift_id: 'shift-1', is_reviewed: true, pay_outside_rota: false,
    is_auto_close: false, is_unscheduled: false, notes: null, manager_note: null,
    rate_multiplier: null, rate_override: null, premium_reason: null, premium_start_at: null, premium_end_at: null,
    employees: employee,
    ...overrides,
  }
}

function buildDatabase(options: { shifts?: unknown[]; sessions?: unknown[]; notes?: unknown[] }) {
  const db = createRecordingSupabase({
    tables: {
      payroll_periods: () => ({
        data: { id: 'p', year: 2026, month: 12, period_start: '2026-11-25', period_end: '2026-12-17' },
        error: null,
      }),
      rota_shifts: () => ({ data: options.shifts ?? [shift], error: null }),
      timeclock_sessions: (query) => (called(query, 'update')
        ? { data: null, error: null }
        : { data: options.sessions ?? [session()], error: null }),
      employee_pay_settings: () => ({ data: [], error: null }),
      employee_rate_overrides: () => ({ data: [{ employee_id: 'emp-1', hourly_rate: 10, effective_from: '2026-01-01' }], error: null }),
      pay_age_bands: () => ({ data: [], error: null }),
      pay_band_rates: () => ({ data: [], error: null }),
      reconciliation_notes: () => ({ data: options.notes ?? [], error: null }),
      payroll_month_approvals: () => ({ data: null, error: null }),
    },
  })
  const client = {
    ...db.client,
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'manager' } }, error: null }) },
  }
  mockedCreateAdminClient.mockReturnValue(client)
  mockedCreateClient.mockResolvedValue(client)
  return db
}

describe('payroll pays rota times', () => {
  beforeEach(() => vi.clearAllMocks())

  it('pays an early clock-in and a late clock-out only for the rota hours', async () => {
    buildDatabase({})

    const result = await getPayrollMonthData(2026, 12)

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data[0]).toMatchObject({ actualHours: 6, clockedHours: 6.58, totalPay: 60 })
    expect(result.data[0].flags).toContain('outside_rota')
  })

  it('pays everything clocked when a manager agreed the extra time', async () => {
    buildDatabase({ sessions: [session({ pay_outside_rota: true })] })

    const result = await getPayrollMonthData(2026, 12)

    if (!result.success) throw new Error(result.error)
    expect(result.data[0]).toMatchObject({ actualHours: 6.58, totalPay: 65.8, payOutsideRota: true })
  })

  it('refuses approval while a clock-in has not been checked', async () => {
    buildDatabase({ sessions: [session({ is_reviewed: false })] })

    const result = await approvePayrollMonth(2026, 12)

    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error).toContain('1 × clock-in not checked (Ryan Bond on 2026-12-09)')
  })

  it('refuses approval for a missed shift with no note, and allows it once explained', async () => {
    buildDatabase({ sessions: [] })
    const blocked = await approvePayrollMonth(2026, 12)
    expect(blocked.success).toBe(false)

    buildDatabase({ sessions: [], notes: [{ entity_id: 'shift-1', note: 'Did not come in, not paid' }] })
    const allowed = await approvePayrollMonth(2026, 12)
    expect(allowed.success).toBe(true)
  })

  it('marks a clock-in as checked, and its saved times as the times to pay, when times are saved on payroll', async () => {
    const db = buildDatabase({})

    const result = await updatePayrollRowTimes('session-1', 'emp-1', '2026-12-09', '15:40', '22:15', 2026, 12)

    expect(result).toEqual({ success: true })
    const update = db.queries.find(q => q.table === 'timeclock_sessions' && called(q, 'update'))
    expect(update && firstArgsOf(update, 'update')).toEqual([{ is_reviewed: true, pay_outside_rota: true }])
  })

  it('leaves a clock-in unchecked when it is saved without a clock-out', async () => {
    const db = buildDatabase({})

    const result = await updatePayrollRowTimes('session-1', 'emp-1', '2026-12-09', '15:40', null, 2026, 12)

    expect(result).toEqual({ success: true })
    // No finish time has been agreed yet, so a later clock-out must still be checked.
    const flagged = db.queries
      .filter(q => q.table === 'timeclock_sessions' && called(q, 'update'))
      .some(q => JSON.stringify(firstArgsOf(q, 'update')).includes('is_reviewed'))
    expect(flagged).toBe(false)
  })

  it('keeps a session on its own work date when its row shows the previous evening\'s shift date', async () => {
    // Clocked in at 00:05 on the 10th, linked to a 23:00 shift on the 9th: the payroll row says the
    // 9th, but the times must still be read on the 10th or the session moves back a whole day.
    const db = createRecordingSupabase({
      tables: {
        payroll_periods: () => ({
          data: { id: 'p', year: 2026, month: 12, period_start: '2026-11-25', period_end: '2026-12-17' },
          error: null,
        }),
        timeclock_sessions: () => ({ data: { work_date: '2026-12-10' }, error: null }),
      },
    })
    const client = { ...db.client, auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null }) } }
    mockedCreateAdminClient.mockReturnValue(client)
    mockedCreateClient.mockResolvedValue(client)

    const result = await updatePayrollRowTimes('session-1', 'emp-1', '2026-12-09', '00:05', '02:00', 2026, 12)

    expect(result).toEqual({ success: true })
    expect(vi.mocked(updateTimeclockSession).mock.calls.at(-1)?.slice(0, 4)).toEqual(['session-1', '2026-12-10', '00:05', '02:00'])
  })

  it('pays unrelated work on the same day as clocked instead of holding it to the rota shift', async () => {
    buildDatabase({
      sessions: [session({ linked_shift_id: null, clock_in_at: '2026-12-09T10:00:00Z', clock_out_at: '2026-12-09T12:00:00Z' })],
    })

    const result = await getPayrollMonthData(2026, 12)

    if (!result.success) throw new Error(result.error)
    const shiftRow = result.data.find(r => r.shiftId === 'shift-1')
    const extraRow = result.data.find(r => r.shiftId === null)
    expect(shiftRow?.flags).toContain('no_clock_in')
    expect(extraRow).toMatchObject({ actualHours: 2, totalPay: 20 })
  })

  it('caps a shift clocked in twice at its rota hours across both sessions', async () => {
    const withBreak = { ...shift, unpaid_break_minutes: 30 }
    buildDatabase({
      shifts: [withBreak],
      sessions: [
        session({ id: 'a', clock_in_at: '2026-12-09T16:00:00Z', clock_out_at: '2026-12-09T19:00:00Z' }),
        session({ id: 'b', clock_in_at: '2026-12-09T19:00:00Z', clock_out_at: '2026-12-09T22:30:00Z' }),
      ],
    })

    const result = await getPayrollMonthData(2026, 12)

    if (!result.success) throw new Error(result.error)
    const total = result.data.reduce((sum, r) => sum + (r.actualHours ?? 0), 0)
    expect(total).toBe(5.5)
  })
})
