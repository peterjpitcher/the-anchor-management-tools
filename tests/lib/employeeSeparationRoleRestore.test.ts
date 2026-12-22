// Marking an employee as Former removes their roles before the status change. If the status
// change then fails (an error, or no row matched because their status moved on), the roles read
// beforehand are put back, so the employee is not left Active with no access at all.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { finalizeEmployeeSeparation } from '@/lib/employees/separation'
import type { createAdminClient } from '@/lib/supabase/admin'

type AdminClient = ReturnType<typeof createAdminClient>
type QueryCall = { table: string; method: string; args: unknown[] }

const EMPLOYEE_ID = '00000000-0000-4000-8000-000000000001'
const AUTH_USER_ID = '00000000-0000-4000-8000-0000000000aa'
const TODAY = '2026-10-14'
const ROLES = [
  { user_id: AUTH_USER_ID, role_id: 'role-staff', assigned_at: '2026-01-01T00:00:00Z', assigned_by: null },
]

type StatusOutcome = 'ok' | 'error' | 'empty' | 'raced'

function adminClientFor(statusOutcome: StatusOutcome, invitesFail = false) {
  const calls: QueryCall[] = []
  let employeeReads = 0

  function query(table: string) {
    const methods: string[] = []
    const chain: object = new Proxy({}, {
      get(_target, property) {
        if (property === 'then') {
          let result: unknown = { data: [], error: null }
          if (table === 'employees' && methods.includes('maybeSingle') && statusOutcome === 'raced' && employeeReads++ > 0) {
            // The re-read after the update matched no row: another run has finished the separation.
            result = { data: { status: 'Former' }, error: null }
          } else if (table === 'employees' && methods.includes('maybeSingle')) {
            result = {
              data: { auth_user_id: AUTH_USER_ID, email_address: 'alex@example.com', status: 'Active', employment_end_date: TODAY },
              error: null,
            }
          } else if (table === 'employees' && methods.includes('update') && methods.includes('select')) {
            result = statusOutcome === 'ok'
              ? { data: [{ employee_id: EMPLOYEE_ID }], error: null }
              : statusOutcome === 'error'
                ? { data: null, error: { message: 'boom', code: '500' } }
                : { data: [], error: null } // 'empty' and 'raced'
          } else if (table === 'user_roles' && methods.includes('select')) {
            result = { data: ROLES, error: null }
          } else if (table === 'employee_invite_tokens' && methods.includes('update') && invitesFail) {
            result = { data: null, error: { message: 'denied', code: '42501' } }
          }
          return (resolve: (value: unknown) => unknown) => resolve(result)
        }
        return (...args: unknown[]) => {
          calls.push({ table, method: String(property), args })
          methods.push(String(property))
          return chain
        }
      },
    })
    return chain
  }

  const client = {
    from: vi.fn((table: string) => query(table)),
    auth: { admin: { deleteUser: vi.fn().mockResolvedValue({ error: null }) } },
  }
  return { client: client as unknown as AdminClient, calls }
}

function roleInserts(calls: QueryCall[]) {
  return calls.filter(call => call.table === 'user_roles' && call.method === 'insert')
}

async function finalize(statusOutcome: StatusOutcome, invitesFail = false) {
  const { client, calls } = adminClientFor(statusOutcome, invitesFail)
  const result = await finalizeEmployeeSeparation(EMPLOYEE_ID, {
    adminClient: client,
    source: 'manual',
    todayIso: TODAY,
  })
  return { result, calls }
}

describe('finalizeEmployeeSeparation role restore', () => {
  let consoleError: MockInstance

  beforeEach(() => {
    vi.clearAllMocks()
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleError.mockRestore()
  })

  it('puts the roles back when the status update errors', async () => {
    const { result, calls } = await finalize('error')

    expect(result).toMatchObject({ success: false, code: 'status_update_failed' })
    expect(roleInserts(calls)).toHaveLength(1)
    expect(roleInserts(calls)[0].args[0]).toEqual(ROLES)
  })

  it('puts the roles back when the status update matches no row', async () => {
    const { result, calls } = await finalize('empty')

    expect(result).toMatchObject({ success: false, code: 'status_update_empty' })
    expect(roleInserts(calls)[0].args[0]).toEqual(ROLES)
  })

  it('keeps the roles removed when another run has already marked them Former', async () => {
    const { result, calls } = await finalize('raced')

    expect(result).toMatchObject({ success: false, code: 'already_former' })
    expect(roleInserts(calls)).toHaveLength(0)
  })

  it('puts the roles back when expiring the invite links fails', async () => {
    const { result, calls } = await finalize('ok', true)

    expect(result).toMatchObject({ success: false, code: 'invite_expiry_failed' })
    expect(roleInserts(calls)[0].args[0]).toEqual(ROLES)
  })

  it('does not put the roles back when the employee is marked as Former', async () => {
    const { result, calls } = await finalize('ok')

    expect(result).toMatchObject({ success: true })
    expect(roleInserts(calls)).toHaveLength(0)
    expect(calls.some(call => call.table === 'user_roles' && call.method === 'delete')).toBe(true)
  })
})
