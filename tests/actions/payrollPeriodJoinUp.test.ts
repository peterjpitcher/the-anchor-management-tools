import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

/**
 * On 15 December 2026 December's pay period was cut to end on 17 December while January
 * still started on 25 December. 18 to 24 December then belonged to no period, so those
 * shifts vanished from every member of staff's My Shifts page. Saving one month's dates
 * now moves the neighbouring month's touching edge so the periods always join up.
 */

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(true) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/app/actions/timeclock', () => ({
  updateTimeclockSession: vi.fn().mockResolvedValue({ success: true }),
  createTimeclockSession: vi.fn().mockResolvedValue({ success: true }),
  deleteTimeclockSession: vi.fn().mockResolvedValue({ success: true }),
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { updatePayrollPeriod } from '@/app/actions/payroll'
import { argsOf, called, createRecordingSupabase, firstArgsOf, type RecordedQuery } from '../mocks/recordingSupabase'

const mockedCreateAdminClient = createAdminClient as unknown as Mock
const mockedCreateClient = createClient as unknown as Mock

const PERIODS: Record<string, { id: string; year: number; month: number; period_start: string; period_end: string }> = {
  '2026-11': { id: 'nov', year: 2026, month: 11, period_start: '2026-10-25', period_end: '2026-11-24' },
  '2026-12': { id: 'dec', year: 2026, month: 12, period_start: '2026-11-25', period_end: '2026-12-24' },
  '2027-1': { id: 'jan', year: 2027, month: 1, period_start: '2026-12-25', period_end: '2027-01-24' },
}

function eqValue(query: RecordedQuery, column: string): unknown {
  return argsOf(query, 'eq').find(args => args[0] === column)?.[1]
}

function buildDatabase(options: { sentMonths?: string[]; sentLookupFails?: boolean } = {}) {
  const db = createRecordingSupabase({
    tables: {
      payroll_periods: (query) => {
        if (called(query, 'maybeSingle')) {
          return { data: PERIODS[`${eqValue(query, 'year')}-${eqValue(query, 'month')}`] ?? null, error: null }
        }
        if (called(query, 'upsert')) {
          return { data: firstArgsOf(query, 'upsert')?.[0], error: null }
        }
        return { data: null, error: null }
      },
      payroll_month_approvals: (query) => {
        if (called(query, 'maybeSingle')) {
          if (options.sentLookupFails) return { data: null, error: { message: 'boom' } }
          const key = `${eqValue(query, 'year')}-${eqValue(query, 'month')}`
          return { data: options.sentMonths?.includes(key) ? { email_sent_at: '2026-12-01T10:00:00Z' } : null, error: null }
        }
        return { data: null, error: null }
      },
    },
  })
  mockedCreateAdminClient.mockReturnValue(db.client)
  mockedCreateClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1', email: 'manager@example.com' } }, error: null }) },
  })
  return db
}

function periodUpdates(db: ReturnType<typeof buildDatabase>) {
  return db.queries
    .filter(q => q.table === 'payroll_periods' && called(q, 'update'))
    .map(q => ({ id: eqValue(q, 'id'), patch: firstArgsOf(q, 'update')?.[0] }))
}

describe('updatePayrollPeriod keeps pay periods joined up', () => {
  beforeEach(() => vi.clearAllMocks())

  it('moves January to start on 18 December when December is cut to end on 17 December', async () => {
    const db = buildDatabase()

    const result = await updatePayrollPeriod(2026, 12, '2026-11-25', '2026-12-17')

    expect(result.success).toBe(true)
    expect(periodUpdates(db)).toEqual([{ id: 'jan', patch: { period_start: '2026-12-18' } }])
  })

  it('moves December to end on 17 December when January is set to start on 18 December', async () => {
    const db = buildDatabase()

    const result = await updatePayrollPeriod(2027, 1, '2026-12-18', '2027-01-24')

    expect(result.success).toBe(true)
    expect(periodUpdates(db)).toEqual([{ id: 'dec', patch: { period_end: '2026-12-17' } }])
  })

  it('changes no neighbour when the dates already join up', async () => {
    const db = buildDatabase()

    const result = await updatePayrollPeriod(2026, 12, '2026-11-25', '2026-12-24')

    expect(result.success).toBe(true)
    expect(periodUpdates(db)).toEqual([])
  })

  it('refuses to move a neighbouring month whose payroll has already been sent', async () => {
    const db = buildDatabase({ sentMonths: ['2026-11'] })

    const result = await updatePayrollPeriod(2026, 12, '2026-11-20', '2026-12-24')

    expect(result).toEqual({
      success: false,
      error: 'These dates would change November 2026, whose payroll has already been sent. Pick dates that still join up with it.',
    })
    expect(db.queries.some(q => q.table === 'payroll_periods' && called(q, 'upsert'))).toBe(false)
  })

  it('refuses to move a neighbour when its payroll sent status cannot be read', async () => {
    const db = buildDatabase({ sentLookupFails: true })

    const result = await updatePayrollPeriod(2026, 12, '2026-11-25', '2026-12-17')

    expect(result.success).toBe(false)
    expect(db.queries.some(q => q.table === 'payroll_periods' && (called(q, 'upsert') || called(q, 'update')))).toBe(false)
  })

  it('clears the approval of both changed months', async () => {
    const db = buildDatabase()

    await updatePayrollPeriod(2026, 12, '2026-11-25', '2026-12-17')

    const cleared = db.queries
      .filter(q => q.table === 'payroll_month_approvals' && called(q, 'delete'))
      .map(q => `${eqValue(q, 'year')}-${eqValue(q, 'month')}`)
    expect(cleared).toEqual(['2026-12', '2027-1'])
  })
})
