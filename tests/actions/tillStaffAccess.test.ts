import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The Till panel's server actions (src/app/actions/till-staff-access.ts): who may use them, how
 * the approval phone is checked, and that a database failure comes back as a visible error,
 * never as success or as the defaults.
 */

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/audit-helpers', () => ({ getCurrentUser: vi.fn(async () => ({ user_id: 'user-1', user_email: 'manager@example.com' })) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { getTillStaffAccess, updateTillStaffAccess } from '@/app/actions/till-staff-access'

type Result = { data: unknown; error: unknown }
const EMPLOYEE = '00000000-0000-4000-8000-000000000001'
const DB_FAILURE = { code: '42501', message: 'permission denied for table till_staff_access' }

const upserts: Array<{ row: Record<string, unknown>; options: unknown }> = []

function fakeDb(opts: { read?: Result; upsert?: Result } = {}) {
  vi.mocked(createAdminClient).mockReturnValue({
    from: (table: string) => {
      if (table !== 'till_staff_access') throw new Error(`Unexpected table: ${table}`)
      const c: Record<string, unknown> = {}
      c.select = () => c
      c.eq = () => c
      c.maybeSingle = async () => opts.read ?? { data: null, error: null }
      c.upsert = async (row: Record<string, unknown>, options: unknown) => {
        upserts.push({ row, options })
        return opts.upsert ?? { data: null, error: null }
      }
      return c
    },
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  upserts.length = 0
  vi.mocked(checkUserPermission).mockResolvedValue(true)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('getTillStaffAccess', () => {
  it('shows the defaults when no row exists', async () => {
    fakeDb()
    await expect(getTillStaffAccess(EMPLOYEE)).resolves.toEqual({
      success: true,
      data: { tillRole: 'staff', isEnabled: true, approvalPhone: null, saved: false },
    })
    expect(checkUserPermission).toHaveBeenCalledWith('employees', 'edit')
  })

  it('returns an error, not the defaults, when the read fails', async () => {
    fakeDb({ read: { data: null, error: DB_FAILURE } })
    const result = await getTillStaffAccess(EMPLOYEE)
    expect(result.success).toBeUndefined()
    expect(result.data).toBeUndefined()
    expect(result.error).toBe('Could not load till access. Refresh the page to try again.')
  })

  it('refuses someone who may not edit employees', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(false)
    fakeDb()
    await expect(getTillStaffAccess(EMPLOYEE)).resolves.toEqual({ error: 'You do not have permission to change till access.' })
  })
})

describe('updateTillStaffAccess', () => {
  it('saves a manager with the approval phone in E.164, and who changed it', async () => {
    fakeDb()

    const result = await updateTillStaffAccess({ employeeId: EMPLOYEE, tillRole: 'manager', isEnabled: true, approvalPhone: '07700 900123' })

    expect(result).toEqual({ success: true })
    expect(upserts).toHaveLength(1)
    expect(upserts[0].row).toMatchObject({
      employee_id: EMPLOYEE,
      till_role: 'manager',
      is_enabled: true,
      approval_phone: '+447700900123',
      updated_by: 'user-1',
    })
    expect(upserts[0].options).toEqual({ onConflict: 'employee_id' })
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_type: 'update_till_access',
        new_values: { till_role: 'manager', is_enabled: true, approval_phone_set: true },
      }),
    )
    // The phone itself never goes into the audit trail.
    expect(JSON.stringify(vi.mocked(logAuditEvent).mock.calls)).not.toContain('7700')
  })

  it('clears the approval phone for anyone who is not a manager', async () => {
    fakeDb()
    await updateTillStaffAccess({ employeeId: EMPLOYEE, tillRole: 'supervisor', isEnabled: false, approvalPhone: '07700 900123' })
    expect(upserts[0].row).toMatchObject({ till_role: 'supervisor', is_enabled: false, approval_phone: null })
  })

  it('refuses an approval phone that is not a phone number', async () => {
    fakeDb()
    const result = await updateTillStaffAccess({ employeeId: EMPLOYEE, tillRole: 'manager', isEnabled: true, approvalPhone: '12' })
    expect(result.error).toMatch(/full mobile number/)
    expect(upserts).toHaveLength(0)
  })

  it('refuses a role the till does not have', async () => {
    fakeDb()
    const result = await updateTillStaffAccess({ employeeId: EMPLOYEE, tillRole: 'owner' as never, isEnabled: true })
    expect(result.error).toBeTruthy()
    expect(upserts).toHaveLength(0)
  })

  it('refuses someone who may not edit employees', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(false)
    fakeDb()
    const result = await updateTillStaffAccess({ employeeId: EMPLOYEE, tillRole: 'staff', isEnabled: true })
    expect(result).toEqual({ error: 'You do not have permission to change till access.' })
    expect(upserts).toHaveLength(0)
  })

  it('returns a visible error, not success, when the database refuses the save', async () => {
    fakeDb({ upsert: { data: null, error: DB_FAILURE } })
    const result = await updateTillStaffAccess({ employeeId: EMPLOYEE, tillRole: 'staff', isEnabled: true })
    expect(result).toEqual({ error: 'Could not save till access. Please try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('returns a visible error when the row before the change cannot be read', async () => {
    fakeDb({ read: { data: null, error: DB_FAILURE } })
    const result = await updateTillStaffAccess({ employeeId: EMPLOYEE, tillRole: 'staff', isEnabled: true })
    expect(result).toEqual({ error: 'Could not save till access. Please try again.' })
    expect(upserts).toHaveLength(0)
  })
})
