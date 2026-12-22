// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getTodayIsoDate, shiftIsoDate } from '@/lib/dateUtils'
import { createFakeDb, type FakeDb } from '../helpers/fakeSupabaseDb'

/**
 * The staff portal's own shift actions. Accept and reject only write over the decision they read,
 * so a decision made in between (another tab, a manager, the auto-accept cron) is never
 * overwritten; and an open shift that has already started can no longer be asked for.
 */

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('next/server', () => ({ after: vi.fn((fn: () => void) => fn()) }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(false) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-sam', email: 'sam@example.com' } }, error: null }) },
  }),
}))
vi.mock('@/lib/rota/send-rota-emails', () => ({ sendRotaWeekEmails: vi.fn(), sendRotaWeekChangeEmails: vi.fn() }))
vi.mock('@/lib/rota/manager-email', () => ({ resolveRotaManagerEmail: vi.fn().mockResolvedValue({ email: 'manager@example.com' }) }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn().mockResolvedValue({ success: true, messageId: 'msg-1' }) }))
vi.mock('@/services/employee-reliability', () => ({
  recordShiftReliabilityEvent: vi.fn().mockResolvedValue(undefined),
  recordCouldntWorkReliabilityEvent: vi.fn().mockResolvedValue(undefined),
}))

import { acceptPortalShift, rejectPortalShift, requestOpenShift } from '@/app/actions/rota'

const SHIFT_ID = '550e8400-e29b-41d4-a716-446655440001'
const OPEN_SHIFT_ID = '550e8400-e29b-41d4-a716-446655440002'
const EMPLOYEE_ID = 'emp-sam'
const CHANGED = 'This shift changed while you were looking at it, so nothing was saved. Refresh the page to see where it stands now.'

function shiftRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SHIFT_ID,
    week_id: 'week-1',
    employee_id: EMPLOYEE_ID,
    // Far ahead: outside the two-week acceptance cutoff, so the choice is still theirs.
    shift_date: '2099-01-01',
    start_time: '09:00',
    end_time: '17:00',
    unpaid_break_minutes: 30,
    department: 'bar',
    status: 'scheduled',
    notes: null,
    is_overnight: false,
    name: null,
    is_open_shift: false,
    acceptance_status: 'pending',
    acceptance_decided_at: null,
    acceptance_decided_by: null,
    acceptance_note: null,
    auto_accept_reason: null,
    auto_accept_warning_sent_at: null,
    published_at: '2098-12-01T10:00:00.000Z',
    first_published_at: '2098-12-01T10:00:00.000Z',
    ...overrides,
  }
}

let db: FakeDb

beforeEach(() => {
  db = createFakeDb({
    employees: [
      {
        id: 'e1',
        employee_id: EMPLOYEE_ID,
        auth_user_id: 'user-sam',
        first_name: 'Sam',
        last_name: 'Taylor',
        preferred_name: null,
        email_address: 'sam@example.com',
        status: 'Active',
        employment_end_date: null,
      },
    ],
    rota_published_shifts: [shiftRow()],
    rota_shifts: [shiftRow()],
  })
  mocks.client = db.client
})

/** Another decision lands on the published shift between the action's read and its write. */
function decidedElsewhere(status: string): void {
  db.beforeUpdate((table, matched) => {
    if (table !== 'rota_published_shifts') return
    const row = db.rows('rota_published_shifts').find((candidate) => candidate.id === SHIFT_ID)
    if (row && matched.length > 0) row.acceptance_status = status
  })
}

describe('accepting a shift on the portal', () => {
  it('accepts a pending shift', async () => {
    const result = await acceptPortalShift(SHIFT_ID)
    expect(result.success).toBe(true)
    expect(db.rows('rota_published_shifts')[0].acceptance_status).toBe('accepted')
    expect(db.rows('rota_shifts')[0].acceptance_status).toBe('accepted')
  })

  it('does not overwrite a decision made after the shift was read, and says so', async () => {
    decidedElsewhere('auto_accepted')

    const result = await acceptPortalShift(SHIFT_ID)

    expect(result).toEqual({ success: false, error: CHANGED })
    expect(db.rows('rota_published_shifts')[0].acceptance_status).toBe('auto_accepted')
    expect(db.writes.filter((write) => write.table === 'rota_shifts')).toHaveLength(0)
  })

  it('lets a new starter accept their shift', async () => {
    db.rows('employees')[0].status = 'Onboarding'
    const result = await acceptPortalShift(SHIFT_ID)
    expect(result.success).toBe(true)
  })
})

describe('rejecting a shift on the portal', () => {
  it('does not reopen a shift accepted after it was read, and leaves the live rota alone', async () => {
    decidedElsewhere('accepted')

    const result = await rejectPortalShift({ shiftId: SHIFT_ID, note: 'I am away that weekend at a wedding' })

    expect(result).toEqual({ success: false, error: CHANGED })
    const published = db.rows('rota_published_shifts')[0]
    expect(published.employee_id).toBe(EMPLOYEE_ID)
    expect(published.acceptance_status).toBe('accepted')
    expect(db.writes.filter((write) => write.table === 'rota_shifts')).toHaveLength(0)
    expect(db.rows('rota_shift_calendar_cancellations')).toHaveLength(0)
  })
})

describe('asking for an open shift on the portal', () => {
  function addOpenShift(shiftDate: string, startTime: string): void {
    db.rows('rota_published_shifts').push(
      shiftRow({ id: OPEN_SHIFT_ID, employee_id: null, is_open_shift: true, shift_date: shiftDate, start_time: startTime, acceptance_status: null }),
    )
  }

  it('refuses a shift on a past day, without asking a manager', async () => {
    addOpenShift(shiftIsoDate(getTodayIsoDate(), -1) as string, '09:00')

    const result = await requestOpenShift({ shiftId: OPEN_SHIFT_ID })

    expect(result).toEqual({ success: false, error: 'This shift has already started, so it can no longer be requested.' })
    expect(db.rows('rota_open_shift_requests')).toHaveLength(0)
  })

  it('refuses a shift today that has already started', async () => {
    addOpenShift(getTodayIsoDate(), '00:00')

    const result = await requestOpenShift({ shiftId: OPEN_SHIFT_ID })

    expect(result.success).toBe(false)
    expect(db.rows('rota_open_shift_requests')).toHaveLength(0)
  })

  it('accepts a request for a shift still to come', async () => {
    addOpenShift('2099-02-01', '18:00')

    const result = await requestOpenShift({ shiftId: OPEN_SHIFT_ID, note: 'Happy to cover' })

    expect(result.success).toBe(true)
    expect(db.rows('rota_open_shift_requests')).toHaveLength(1)
  })
})
