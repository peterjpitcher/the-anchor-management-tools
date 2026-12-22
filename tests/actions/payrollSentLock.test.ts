import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

/**
 * Once a month's payroll has gone to the accountant, its approval is the record of what they
 * were sent. Edits from the payroll screen used to delete it silently. They are now refused
 * until a manager reopens the month; changes that cannot be refused (a kiosk clock-in, the
 * auto-close) keep the approval and mark it stale. The send itself claims the month first, so
 * a double click cannot email the accountant twice.
 */

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(true) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/rota/settings-loader', () => ({
  loadRotaSettings: vi.fn().mockResolvedValue({ accountantEmail: 'accounts@example.com', managerEmail: 'manager@example.com' }),
}))
vi.mock('@/lib/rota/excel-export', () => ({
  buildPayrollWorkbook: vi.fn().mockResolvedValue(Buffer.from('xlsx')),
  getPayrollFilename: vi.fn().mockReturnValue('payroll.xlsx'),
}))
vi.mock('@/app/actions/timeclock', () => ({
  updateTimeclockSession: vi.fn().mockResolvedValue({ success: true }),
  createTimeclockSession: vi.fn().mockResolvedValue({ success: true }),
  deleteTimeclockSession: vi.fn().mockResolvedValue({ success: true }),
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { logAuditEvent } from '@/app/actions/audit'
import { sendEmail } from '@/lib/email/emailService'
import { updateTimeclockSession } from '@/app/actions/timeclock'
import {
  approvePayrollMonth,
  deletePayrollRow,
  reopenPayrollMonth,
  sendPayrollEmail,
  updatePayrollPeriod,
  updatePayrollRowTimes,
  upsertShiftNote,
} from '@/app/actions/payroll'
import { clearPayrollApprovalsForDate } from '@/lib/rota/payroll-approval-invalidation'
import { argsOf, called, createRecordingSupabase, firstArgsOf, type RecordedQuery } from '../mocks/recordingSupabase'

const mockedCreateAdminClient = createAdminClient as unknown as Mock
const mockedCreateClient = createClient as unknown as Mock
const mockedLogAuditEvent = logAuditEvent as unknown as Mock
const mockedSendEmail = sendEmail as unknown as Mock

const LOCKED = 'This month was sent to the accountant. Reopen it first.'

const SENT_APPROVAL = {
  id: 'approval-1',
  year: 2026,
  month: 11,
  approved_at: '2026-11-25T09:00:00Z',
  approved_by: 'user-1',
  snapshot: { rows: [], employees: [{ name: 'Busy Bee', plannedHours: 0, actualHours: 0, hourlyRate: 12, totalPay: 500 }] },
  email_sent_at: '2026-11-26T09:00:00Z',
  email_sent_by: 'user-1',
  stale_since: null,
}

function hasIs(query: RecordedQuery, column: string): boolean {
  return argsOf(query, 'is').some(args => args[0] === column)
}

function buildDatabase(approval: Record<string, unknown> | null, options: { claimWins?: boolean } = {}) {
  const db = createRecordingSupabase({
    tables: {
      payroll_month_approvals: (query) => {
        if (called(query, 'update')) {
          // The send's claim only succeeds while email_sent_at is still empty.
          if (hasIs(query, 'email_sent_at')) return { data: options.claimWins === false ? null : { id: 'approval-1' }, error: null }
          return { data: null, error: null }
        }
        if (called(query, 'delete')) return { data: null, error: null }
        return { data: approval, error: null }
      },
      payroll_periods: (query) => (called(query, 'maybeSingle') || called(query, 'single')
        ? { data: { id: 'p', year: 2026, month: 11, period_start: '2026-10-25', period_end: '2026-11-24' }, error: null }
        : { data: [{ year: 2026, month: 11 }], error: null }),
      rota_shifts: () => ({ data: { id: 'shift-1', shift_date: '2026-11-03', status: 'scheduled' }, error: null }),
      timeclock_sessions: () => ({ data: { id: 'session-1', work_date: '2026-11-03' }, error: null }),
    },
  })
  const client = {
    ...db.client,
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1', email: 'manager@example.com' } }, error: null }) },
  }
  mockedCreateAdminClient.mockReturnValue(client)
  mockedCreateClient.mockResolvedValue(client)
  return db
}

function approvalWrites(db: ReturnType<typeof buildDatabase>, method: 'delete' | 'update' | 'upsert') {
  return db.queries.filter(q => q.table === 'payroll_month_approvals' && called(q, method))
}

describe('a month sent to the accountant is locked', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('refuses every payroll-screen edit and never touches the approval', async () => {
    const db = buildDatabase(SENT_APPROVAL)

    expect(await updatePayrollRowTimes('session-1', 'emp-1', '2026-11-03', '18:00', '23:00', 2026, 11)).toEqual({ success: false, error: LOCKED })
    expect(await upsertShiftNote('shift-1', 'Off sick', 2026, 11)).toEqual({ success: false, error: LOCKED })
    expect(await deletePayrollRow(null, 'shift-1', 2026, 11)).toEqual({ success: false, error: LOCKED })
    expect(await updatePayrollPeriod(2026, 11, '2026-10-25', '2026-11-20')).toEqual({ success: false, error: LOCKED })
    expect(await approvePayrollMonth(2026, 11)).toEqual({ success: false, error: LOCKED })

    expect(updateTimeclockSession).not.toHaveBeenCalled()
    expect(approvalWrites(db, 'delete')).toHaveLength(0)
    expect(approvalWrites(db, 'upsert')).toHaveLength(0)
    expect(db.queries.some(q => q.table === 'rota_shifts' && called(q, 'update'))).toBe(false)
  })

  it('reopens the month: deletes the approval and audits what it was', async () => {
    const db = buildDatabase(SENT_APPROVAL)

    expect(await reopenPayrollMonth(2026, 11)).toEqual({ success: true })

    const deletes = approvalWrites(db, 'delete')
    expect(deletes).toHaveLength(1)
    expect(firstArgsOf(deletes[0], 'eq')).toEqual(['id', 'approval-1'])
    expect(mockedLogAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 'user-1',
      operation_type: 'reopen',
      resource_type: 'payroll_month',
      resource_id: '2026-11',
      old_values: expect.objectContaining({ email_sent_at: '2026-11-26T09:00:00Z' }),
    }))
  })

  it('says there is nothing to reopen when the month is not approved', async () => {
    buildDatabase(null)
    expect(await reopenPayrollMonth(2026, 11)).toEqual({ success: false, error: 'This month is not approved, so there is nothing to reopen.' })
  })

  it('rejects a month that is not a month', async () => {
    buildDatabase(null)
    expect(await reopenPayrollMonth(2026, 13)).toEqual({ success: false, error: 'Invalid payroll month' })
  })
})

describe('kiosk and other outside changes to a sent month', () => {
  beforeEach(() => vi.clearAllMocks())

  it('keeps the sent approval and marks it stale instead of deleting it', async () => {
    const db = buildDatabase(SENT_APPROVAL)

    const ok = await clearPayrollApprovalsForDate(createAdminClient(), '2026-11-03', { sessionId: 'session-1' })

    expect(ok).toBe(true)
    // The delete only removes an approval not yet emailed.
    const deletes = approvalWrites(db, 'delete')
    expect(deletes).toHaveLength(1)
    expect(argsOf(deletes[0], 'is')).toEqual([['email_sent_at', null]])
    const updates = approvalWrites(db, 'update')
    expect(updates).toHaveLength(1)
    expect(Object.keys(firstArgsOf(updates[0], 'update')?.[0] as object)).toEqual(['stale_since'])
  })

  it('does not mark again a month already marked stale', async () => {
    const db = buildDatabase({ ...SENT_APPROVAL, stale_since: '2026-11-27T09:00:00Z' })
    await clearPayrollApprovalsForDate(createAdminClient(), '2026-11-03')
    expect(approvalWrites(db, 'update')).toHaveLength(0)
  })
})

describe('sending the accountant email', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  const UNSENT = { ...SENT_APPROVAL, email_sent_at: null, email_sent_by: null }

  it('sends nothing when another click has already claimed the month', async () => {
    buildDatabase(UNSENT, { claimWins: false })

    const result = await sendPayrollEmail(2026, 11)

    expect(result.success).toBe(false)
    expect(mockedSendEmail).not.toHaveBeenCalled()
  })

  it('releases the claim when the send fails, so it can be tried again', async () => {
    const db = buildDatabase(UNSENT)
    mockedSendEmail.mockResolvedValue({ success: false, error: 'provider down' })

    const result = await sendPayrollEmail(2026, 11)

    expect(result).toEqual({ success: false, error: 'Email send failed' })
    const updates = approvalWrites(db, 'update').map(q => firstArgsOf(q, 'update')?.[0])
    expect(updates[0]).toEqual(expect.objectContaining({ email_sent_by: 'user-1' }))
    expect(updates[1]).toEqual({ email_sent_at: null, email_sent_by: null })
  })

  it('refuses a month already sent', async () => {
    buildDatabase(SENT_APPROVAL)
    expect(await sendPayrollEmail(2026, 11)).toEqual({ success: false, error: 'This month has already been sent to the accountant.' })
    expect(mockedSendEmail).not.toHaveBeenCalled()
  })

  it('alerts the manager on pay including holiday pay', async () => {
    // £760 basic is £851.73 with 12.07% holiday pay, over the £833 threshold.
    buildDatabase({ ...UNSENT, snapshot: { rows: [], employees: [{ name: 'Busy Bee', plannedHours: 0, actualHours: 0, hourlyRate: 12, totalPay: 760 }] } })
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'm1' })

    expect(await sendPayrollEmail(2026, 11)).toEqual({ success: true })
    const subjects = mockedSendEmail.mock.calls.map(([options]) => (options as { subject: string }).subject)
    expect(subjects[1]).toBe('URGENT: Earnings alert (Busy Bee over £833 in November 2026)')
  })
})
