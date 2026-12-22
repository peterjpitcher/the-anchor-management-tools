import { beforeEach, describe, expect, it, vi } from 'vitest'

// Manager-added and corrected sessions: no overlaps for one person, linked to the rota shift the
// way a kiosk clock-in is, the auto-close flag and the review tick cleared only when the times
// actually change, and an audit trail naming who did it and what the times were.

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn(async () => true) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rota/payroll-approval-invalidation', () => ({
  clearPayrollApprovalsForDate: vi.fn(async () => true),
  payrollApprovalNotClearedWarning: vi.fn(() => 'warning'),
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { createClient as createServerClient } from '@/lib/supabase/server'
import { logAuditEvent } from '@/app/actions/audit'
import {
  approveTimeclockSession,
  createTimeclockSession,
  deleteTimeclockSession,
  updateTimeclockSession,
} from '@/app/actions/timeclock'

type Result = { data: unknown; error: unknown }

interface Setup {
  /** What the overlap check finds. */
  overlap?: Array<{ id: string; clock_in_at: string; clock_out_at: string | null }>
  /** The employee's scheduled shifts around the work date. */
  shifts?: unknown[]
  /** The stored session an update or delete starts from. */
  existing?: Record<string, unknown> | null
  insertError?: { code: string; message: string }
}

interface Captured {
  inserts: Array<Record<string, unknown>>
  updates: Array<Record<string, unknown>>
  overlapFilters: Array<[string, ...unknown[]]>
}

function fakeAdmin(setup: Setup): Captured {
  const captured: Captured = { inserts: [], updates: [], overlapFilters: [] }
  const from = vi.fn((table: string) => {
    const c: Record<string, unknown> = {}
    let action = 'select'
    let columns = ''
    let payload: Record<string, unknown> | undefined
    const record = (method: string) => (...args: unknown[]) => {
      if (table === 'timeclock_sessions' && action === 'select' && columns.startsWith('id, clock_in_at')) {
        captured.overlapFilters.push([method, ...args])
      }
      return c
    }
    for (const method of ['eq', 'neq', 'not', 'is', 'or', 'lt', 'gte', 'lte', 'order', 'limit']) c[method] = record(method)
    c.select = (cols?: string) => {
      if (action === 'select') columns = cols ?? ''
      return c
    }
    c.insert = (row: Record<string, unknown>) => {
      action = 'insert'
      payload = row
      captured.inserts.push(row)
      return c
    }
    c.update = (row: Record<string, unknown>) => {
      action = 'update'
      payload = row
      captured.updates.push(row)
      return c
    }
    c.delete = () => {
      action = 'delete'
      return c
    }
    const answer = (): Result => {
      if (table === 'payroll_periods') return { data: [], error: null }
      if (table === 'rota_shifts') return { data: setup.shifts ?? [], error: null }
      if (table !== 'timeclock_sessions') throw new Error(`Unexpected table ${table}`)
      if (action === 'insert') {
        if (setup.insertError) return { data: null, error: setup.insertError }
        return { data: { id: 'sess-new', ...payload, employees: { first_name: 'Sam', last_name: 'Smith', preferred_name: null } }, error: null }
      }
      if (action === 'update') return { data: { id: 'sess-1', ...payload }, error: null }
      if (action === 'delete') return { data: null, error: null }
      if (columns.startsWith('id, clock_in_at')) return { data: setup.overlap ?? [], error: null }
      return setup.existing === null
        ? { data: null, error: { code: 'PGRST116', message: 'no rows' } }
        : { data: setup.existing ?? null, error: null }
    }
    c.single = async () => answer()
    c.maybeSingle = async () => answer()
    c.then = (resolve: (value: Result) => unknown) => Promise.resolve(answer()).then(resolve)
    return c
  })
  vi.mocked(createAdminClient).mockReturnValue({ from } as never)
  return captured
}

// Tuesday 7 July 2026, BST: 17:00 London is 16:00 UTC.
const WORK_DATE = '2026-07-07'
const EVENING_SHIFT = { id: 'shift-evening', shift_date: WORK_DATE, start_time: '17:00:00', end_time: '23:00:00', is_overnight: false }

const STORED = {
  employee_id: 'emp-1',
  clock_in_at: '2026-07-07T16:00:00.000Z', // 17:00 BST
  clock_out_at: '2026-07-07T22:00:00.000Z', // 23:00 BST
  is_reviewed: true,
  rate_multiplier: null,
  rate_override: null,
  premium_reason: null,
  premium_start_at: null,
  premium_end_at: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(createServerClient).mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'mgr-1', email: 'mgr@example.test' } }, error: null }) },
  } as never)
})

describe('createTimeclockSession', () => {
  it('refuses an entry that overlaps another session for the same person', async () => {
    const captured = fakeAdmin({
      overlap: [{ id: 'sess-other', clock_in_at: '2026-07-07T15:00:00.000Z', clock_out_at: '2026-07-07T19:00:00.000Z' }],
    })

    const result = await createTimeclockSession('emp-1', WORK_DATE, '17:00', '23:00')

    expect(result).toEqual({
      success: false,
      error: 'These times overlap another session for this person (Tue 7 Jul, 16:00 to 20:00). Change the times or edit that session instead.',
    })
    expect(captured.inserts).toHaveLength(0)
    // [16:00Z, 22:00Z): anything still open or ending after the start, and starting before the end.
    expect(captured.overlapFilters).toContainEqual(['eq', 'employee_id', 'emp-1'])
    expect(captured.overlapFilters).toContainEqual(['or', 'clock_out_at.is.null,clock_out_at.gt.2026-07-07T16:00:00.000Z'])
    expect(captured.overlapFilters).toContainEqual(['lt', 'clock_in_at', '2026-07-07T22:00:00.000Z'])
  })

  it('names a still-open session in the overlap refusal', async () => {
    fakeAdmin({ overlap: [{ id: 'sess-open', clock_in_at: '2026-07-07T15:00:00.000Z', clock_out_at: null }] })

    const result = await createTimeclockSession('emp-1', WORK_DATE, '17:00', null)

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('16:00, still clocked in') })
  })

  it('turns the open-session unique index into a plain message', async () => {
    fakeAdmin({ insertError: { code: '23505', message: 'duplicate key value violates unique constraint' } })

    const result = await createTimeclockSession('emp-1', WORK_DATE, '17:00', null)

    expect(result).toEqual({
      success: false,
      error: 'This person already has a session with no clock-out. Add a clock-out time, or close that session first.',
    })
  })

  it('links the new entry to its rota shift and audits who added it with the times', async () => {
    const captured = fakeAdmin({ shifts: [EVENING_SHIFT] })

    const result = await createTimeclockSession('emp-1', WORK_DATE, '17:10', '23:00')

    expect(result.success).toBe(true)
    expect(captured.inserts[0]).toMatchObject({ linked_shift_id: 'shift-evening', is_unscheduled: false })
    if (result.success) {
      expect(result.data.planned_start).toBe('17:00')
      expect(result.data.planned_end).toBe('23:00')
    }
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'mgr-1',
        operation_type: 'create',
        new_values: expect.objectContaining({
          clock_in_at: '2026-07-07T16:10:00.000Z',
          clock_out_at: '2026-07-07T22:00:00.000Z',
          linked_shift_id: 'shift-evening',
        }),
      }),
    )
  })

  it('marks an entry with no shift nearby as unscheduled', async () => {
    const captured = fakeAdmin({ shifts: [] })
    await createTimeclockSession('emp-1', WORK_DATE, '10:00', '12:00')
    expect(captured.inserts[0]).toMatchObject({ linked_shift_id: null, is_unscheduled: true })
  })
})

describe('updateTimeclockSession', () => {
  it('a notes-only save keeps the auto-close flag, the review tick and the shift link', async () => {
    const captured = fakeAdmin({ existing: { ...STORED, is_reviewed: true } })

    const result = await updateTimeclockSession('sess-1', WORK_DATE, '17:00', '23:00', 'just a note')

    expect(result.success).toBe(true)
    const update = captured.updates[0]
    expect(update).not.toHaveProperty('is_auto_close')
    expect(update).not.toHaveProperty('is_reviewed')
    expect(update).not.toHaveProperty('linked_shift_id')
    // Unchanged times are not checked for overlaps.
    expect(captured.overlapFilters).toHaveLength(0)
  })

  it('a changed clock-out clears the auto-close flag and the review tick', async () => {
    const captured = fakeAdmin({ existing: STORED })

    const result = await updateTimeclockSession('sess-1', WORK_DATE, '17:00', '22:30', undefined)

    expect(result.success).toBe(true)
    expect(captured.updates[0]).toMatchObject({
      is_auto_close: false,
      auto_close_reason: null,
      is_reviewed: false,
      reviewed_at: null,
      reviewed_by: null,
    })
    // The clock-in did not move, so the link is left as it was.
    expect(captured.updates[0]).not.toHaveProperty('linked_shift_id')
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'mgr-1',
        operation_type: 'update',
        old_values: { clock_in_at: STORED.clock_in_at, clock_out_at: STORED.clock_out_at },
        new_values: expect.objectContaining({ clock_out_at: '2026-07-07T21:30:00.000Z' }),
      }),
    )
  })

  it('a moved clock-in is linked to its shift again', async () => {
    const captured = fakeAdmin({ existing: { ...STORED, is_reviewed: false }, shifts: [EVENING_SHIFT] })

    await updateTimeclockSession('sess-1', WORK_DATE, '17:20', '23:00', undefined)

    expect(captured.updates[0]).toMatchObject({ linked_shift_id: 'shift-evening', is_unscheduled: false })
    expect(captured.updates[0]).not.toHaveProperty('is_auto_close')
  })

  it('refuses new times that overlap another of the person\'s sessions, excluding itself', async () => {
    const captured = fakeAdmin({
      existing: STORED,
      overlap: [{ id: 'sess-2', clock_in_at: '2026-07-07T21:00:00.000Z', clock_out_at: '2026-07-07T23:00:00.000Z' }],
    })

    const result = await updateTimeclockSession('sess-1', WORK_DATE, '17:00', '23:30', undefined)

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('overlap another session') })
    expect(captured.updates).toHaveLength(0)
    expect(captured.overlapFilters).toContainEqual(['neq', 'id', 'sess-1'])
  })

  it('says so when the session is not there', async () => {
    fakeAdmin({ existing: null })
    await expect(updateTimeclockSession('missing', WORK_DATE, '17:00', '23:00')).resolves.toEqual({
      success: false,
      error: 'Session not found',
    })
  })
})

describe('approve and delete audits', () => {
  it('approval records who approved it, on the row and in the audit', async () => {
    const captured = fakeAdmin({})

    await approveTimeclockSession('sess-1')

    expect(captured.updates[0]).toMatchObject({ is_reviewed: true, reviewed_by: 'mgr-1' })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ user_id: 'mgr-1', operation_type: 'approve' }))
  })

  it('deletion keeps the deleted row in the audit', async () => {
    const deleted = { employee_id: 'emp-1', work_date: WORK_DATE, clock_in_at: STORED.clock_in_at, clock_out_at: STORED.clock_out_at }
    fakeAdmin({ existing: deleted })

    await deleteTimeclockSession('sess-1')

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'mgr-1', operation_type: 'delete', old_values: deleted }),
    )
  })
})
