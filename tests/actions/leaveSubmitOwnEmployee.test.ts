// submitLeaveRequest: who a request may be filed for.
//
// Only leave create (a manager booking for someone) may name another employee. Anyone else, a
// leave request holder or staff self-service, files for the employee their own login belongs to;
// an employeeId sent for a colleague is refused, and a missing one is taken from the session.
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/rota/settings-loader', () => ({ loadRotaSettings: vi.fn() }))
vi.mock('@/lib/portal/worker', () => ({ getPortalWorker: vi.fn() }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/rota/email-templates', () => ({
  buildHolidaySubmittedEmailHtml: vi.fn(),
  buildHolidayDecisionEmailHtml: vi.fn(),
}))
vi.mock('@/services/employee-reliability', () => ({
  recordHolidayAuditOnly: vi.fn(),
  recordHolidayReliabilityEvents: vi.fn(),
}))

import { checkUserPermission } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { loadRotaSettings as getRotaSettings } from '@/lib/rota/settings-loader'
import { getPortalWorker } from '@/lib/portal/worker'
import { submitLeaveRequest } from '@/app/actions/leave'

const OWN_EMPLOYEE = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE = '55555555-5555-4555-8555-555555555555'

type Result = { data: unknown; error: unknown }

function query(result: Result, onInsert?: (values: unknown) => void): Record<string, unknown> {
  const chain: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'neq', 'in', 'lte', 'gte', 'order', 'upsert', 'update', 'delete']) {
    chain[method] = () => chain
  }
  chain.insert = (values: unknown) => {
    onInsert?.(values)
    return chain
  }
  chain.maybeSingle = () => Promise.resolve(result)
  chain.single = () => Promise.resolve(result)
  chain.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject)
  return chain
}

let insertedRequests: Array<Record<string, unknown>>

/** The session client: the caller's own employee row, no overlapping leave, inserts succeed. */
function sessionClient(ownEmployee: string | null): void {
  ;(getPortalWorker as unknown as Mock).mockResolvedValue(ownEmployee ? { userId: 'user-1', employeeId: ownEmployee } : null)
  ;(createClient as unknown as Mock).mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }) },
    from: vi.fn((table: string) => {
      if (table === 'employees') {
        return query({
          data: ownEmployee ? { employee_id: ownEmployee, status: 'Active', employment_end_date: null, email_address: null } : null,
          error: null,
        })
      }
      if (table === 'leave_requests') {
        return query({ data: { id: 'leave-1', employee_id: OWN_EMPLOYEE, status: 'pending' }, error: null }, (values) => {
          insertedRequests.push(values as Record<string, unknown>)
        })
      }
      return query({ data: [], error: null })
    }),
  })
}

function permissions(granted: string[]): void {
  ;(checkUserPermission as unknown as Mock).mockImplementation(async (module: string, action: string) =>
    granted.includes(`${module}:${action}`))
}

beforeEach(() => {
  vi.clearAllMocks()
  insertedRequests = []
  ;(getCurrentUser as unknown as Mock).mockResolvedValue({ user: { id: 'user-1' }, error: null })
  ;(getRotaSettings as unknown as Mock).mockResolvedValue({ holidayYearStartMonth: 4, holidayYearStartDay: 1 })
  ;(createAdminClient as unknown as Mock).mockReturnValue({
    from: vi.fn(() => query({ data: { status: 'Active', employment_end_date: null }, error: null })),
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
  })
})

describe('submitLeaveRequest: whose leave', () => {
  it('refuses a self-service caller naming a colleague, and saves nothing', async () => {
    permissions([])
    sessionClient(OWN_EMPLOYEE)

    const result = await submitLeaveRequest({ employeeId: COLLEAGUE, startDate: '2099-06-07', endDate: '2099-06-08' })

    expect(result).toEqual({ success: false, error: 'Permission denied' })
    expect(insertedRequests).toEqual([])
  })

  it('refuses a leave request holder (no leave create) naming a colleague', async () => {
    permissions(['leave:request'])
    sessionClient(OWN_EMPLOYEE)

    const result = await submitLeaveRequest({ employeeId: COLLEAGUE, startDate: '2099-06-07', endDate: '2099-06-08' })

    expect(result).toEqual({ success: false, error: 'Permission denied' })
    expect(insertedRequests).toEqual([])
  })

  it('files for the caller\'s own employee when no employeeId is sent', async () => {
    permissions([])
    sessionClient(OWN_EMPLOYEE)

    const result = await submitLeaveRequest({ startDate: '2099-06-07', endDate: '2099-06-08' })

    expect(result.success).toBe(true)
    expect(insertedRequests).toHaveLength(1)
    expect(insertedRequests[0].employee_id).toBe(OWN_EMPLOYEE)
  })

  it('accepts the caller\'s own employeeId', async () => {
    permissions([])
    sessionClient(OWN_EMPLOYEE)

    const result = await submitLeaveRequest({ employeeId: OWN_EMPLOYEE, startDate: '2099-06-07', endDate: '2099-06-08' })

    expect(result.success).toBe(true)
    expect(insertedRequests[0].employee_id).toBe(OWN_EMPLOYEE)
  })

  it('refuses a caller with no linked employee', async () => {
    permissions([])
    sessionClient(null)

    const result = await submitLeaveRequest({ startDate: '2099-06-07', endDate: '2099-06-08' })

    expect(result).toEqual({ success: false, error: 'Permission denied' })
  })

  it('lets a manager with leave create file for a colleague', async () => {
    permissions(['leave:create'])
    sessionClient(OWN_EMPLOYEE)

    const result = await submitLeaveRequest({ employeeId: COLLEAGUE, startDate: '2099-06-07', endDate: '2099-06-08' })

    expect(result.success).toBe(true)
    expect(insertedRequests[0].employee_id).toBe(COLLEAGUE)
  })
})
