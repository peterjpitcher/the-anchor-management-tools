// Rehiring a Former employee. There was no way back: a Former profile had no status actions, the
// edit form refused Former to anything else, and the email address is unique so the person could
// not be added again. rehireEmployee reuses the record with a new start date, clears the old last
// working day, and does not restore their old permissions.
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/audit-helpers', () => ({ getCurrentUser: vi.fn() }))
vi.mock('@/lib/google-calendar-birthdays', () => ({ syncBirthdayCalendarEvent: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { revalidatePath } from 'next/cache'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { getCurrentUser } from '@/lib/audit-helpers'
import { syncBirthdayCalendarEvent } from '@/lib/google-calendar-birthdays'
import { createAdminClient } from '@/lib/supabase/admin'
import { rehireEmployee } from '@/app/actions/employeeRehire'

const mockedPermission = checkUserPermission as unknown as Mock
const mockedAudit = logAuditEvent as unknown as Mock
const mockedUser = getCurrentUser as unknown as Mock
const mockedAdmin = createAdminClient as unknown as Mock
const mockedRevalidate = revalidatePath as unknown as Mock
const mockedBirthday = syncBirthdayCalendarEvent as unknown as Mock

const EMPLOYEE_ID = '00000000-0000-4000-8000-000000000001'

const FORMER = {
  status: 'Former',
  employment_start_date: '2024-03-01',
  employment_end_date: '2026-06-30',
  job_title: 'Bar Staff',
  auth_user_id: null,
  first_name: 'Sam',
  last_name: 'Rowe',
  preferred_name: null,
  date_of_birth: '1995-04-02',
  email_address: 'sam@example.com',
}

function adminFor(
  employee: Record<string, unknown> | null,
  update: { data?: unknown[] | null; error?: Record<string, unknown> | null } = { data: [{ employee_id: EMPLOYEE_ID }], error: null },
) {
  const statusFilter = vi.fn().mockReturnValue({
    select: vi.fn().mockResolvedValue({ data: update.data ?? null, error: update.error ?? null }),
  })
  const idFilter = vi.fn().mockReturnValue({ eq: statusFilter })
  const updateFn = vi.fn().mockReturnValue({ eq: idFilter })
  const noteInsert = vi.fn().mockResolvedValue({ error: null })
  const leaveOriginFilter = vi.fn().mockResolvedValue({ error: null })
  const leaveUpdate = vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ eq: leaveOriginFilter }) })
  mockedAdmin.mockReturnValue({
    from: vi.fn((table: string) => {
      if (table === 'employees') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: employee, error: null }) }),
          }),
          update: updateFn,
        }
      }
      if (table === 'employee_notes') return { insert: noteInsert }
      if (table === 'leave_requests') return { update: leaveUpdate }
      // user_roles and anything else must never be touched: old access is not restored.
      throw new Error(`Unexpected table: ${table}`)
    }),
  })
  return { updateFn, idFilter, statusFilter, noteInsert, leaveUpdate, leaveOriginFilter }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockedPermission.mockResolvedValue(true)
  mockedUser.mockResolvedValue({ user_id: 'manager-1', user_email: 'manager@example.com' })
})

describe('rehireEmployee', () => {
  it('needs permission to edit employees', async () => {
    mockedPermission.mockResolvedValue(false)
    const { updateFn } = adminFor(FORMER)

    const result = await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2027-01-05', status: 'Onboarding' })

    expect(result).toEqual({ success: false, error: 'You do not have permission to perform this action.' })
    expect(mockedPermission).toHaveBeenCalledWith('employees', 'edit')
    expect(updateFn).not.toHaveBeenCalled()
  })

  it('refuses an impossible start date and a bad id before reading anything', async () => {
    adminFor(FORMER)

    expect(await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2027-02-30', status: 'Onboarding' }))
      .toEqual({ success: false, error: 'Enter a real start date.' })
    expect(await rehireEmployee('not-a-uuid', { employmentStartDate: '2027-01-05', status: 'Onboarding' }))
      .toEqual({ success: false, error: 'Employee not found.' })
    expect(await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2027-01-05', status: 'Former' as never }))
      .toEqual(expect.objectContaining({ success: false }))
    expect(mockedAdmin).not.toHaveBeenCalled()
  })

  it('refuses anyone who is not Former', async () => {
    const { updateFn } = adminFor({ ...FORMER, status: 'Active', employment_end_date: null })

    const result = await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2027-01-05', status: 'Active' })

    expect(result).toEqual({ success: false, error: 'Only a Former employee can be rehired. Refresh the page and try again.' })
    expect(updateFn).not.toHaveBeenCalled()
    expect(mockedAudit).not.toHaveBeenCalled()
  })

  it('refuses a start date on or before the old last working day', async () => {
    const { updateFn } = adminFor(FORMER)

    const result = await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2026-06-30', status: 'Onboarding' })

    expect(result).toEqual({
      success: false,
      error: 'The new start date must be after their last working day of 30 June 2026.',
    })
    expect(updateFn).not.toHaveBeenCalled()
  })

  it('brings them back as Onboarding with a new start date, notes and audits it', async () => {
    const { updateFn, statusFilter, noteInsert } = adminFor(FORMER)

    const result = await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2027-01-05', status: 'Onboarding' })

    expect(result).toEqual({ success: true, status: 'Onboarding', hasLogin: false })
    const values = updateFn.mock.calls[0][0]
    expect(values).toEqual(expect.objectContaining({
      status: 'Onboarding',
      employment_start_date: '2027-01-05',
      employment_end_date: null,
      separation_shift_policy: null,
      separation_started_at: null,
    }))
    // No new title given, so the old one is left alone.
    expect(values).not.toHaveProperty('job_title')
    // Two managers at once cannot both rehire.
    expect(statusFilter).toHaveBeenCalledWith('status', 'Former')
    expect(noteInsert).toHaveBeenCalledWith({
      employee_id: EMPLOYEE_ID,
      created_by_user_id: 'manager-1',
      note_text: 'Rehired as Onboarding with a start date of 5 January 2027. Their previous employment ended on 30 June 2026. Their previous system permissions were not restored.',
    })
    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 'manager-1',
      operation_type: 'status_change',
      resource_type: 'employee',
      resource_id: EMPLOYEE_ID,
      operation_status: 'success',
      old_values: expect.objectContaining({ status: 'Former', employment_end_date: '2026-06-30', employment_start_date: '2024-03-01' }),
      new_values: expect.objectContaining({ status: 'Onboarding', employment_start_date: '2027-01-05', employment_end_date: null }),
      additional_info: { action: 'rehire', roles_restored: false },
    }))
    expect(mockedRevalidate).toHaveBeenCalledWith('/employees')
    expect(mockedRevalidate).toHaveBeenCalledWith(`/employees/${EMPLOYEE_ID}`)
    // Onboarding staff go back on the birthday calendar when they finish, not now.
    expect(mockedBirthday).not.toHaveBeenCalled()
  })

  it('brings them back as Active with a new job title, and says when a login is still linked', async () => {
    const { updateFn } = adminFor({ ...FORMER, auth_user_id: 'auth-old' })

    const result = await rehireEmployee(EMPLOYEE_ID, {
      employmentStartDate: '2027-01-05',
      status: 'Active',
      jobTitle: '  Supervisor  ',
    })

    expect(result).toEqual({ success: true, status: 'Active', hasLogin: true })
    expect(updateFn.mock.calls[0][0]).toEqual(expect.objectContaining({ status: 'Active', job_title: 'Supervisor' }))
    expect(mockedBirthday).toHaveBeenCalledWith(expect.objectContaining({ employee_id: EMPLOYEE_ID, job_title: 'Supervisor' }))
  })

  it('says to refresh when someone else changed them first', async () => {
    adminFor(FORMER, { data: [], error: null })

    const result = await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2027-01-05', status: 'Onboarding' })

    expect(result).toEqual({ success: false, error: 'This employee is no longer Former. Refresh the page and try again.' })
    expect(mockedAudit).not.toHaveBeenCalled()
  })

  it('explains a preferred name clash when coming back as Active', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    adminFor(FORMER, { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "employees_preferred_name_active_unique"' } })

    const result = await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2027-01-05', status: 'Active' })

    expect(result).toEqual(expect.objectContaining({ success: false }))
    expect((result as { error: string }).error).toContain('preferred name')
    expect(mockedAudit).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  it('relabels earlier hire-time leave before reopening onboarding, so a new answer cannot delete it', async () => {
    const { leaveUpdate, leaveOriginFilter } = adminFor(FORMER)
    const result = await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2027-01-05', status: 'Onboarding' })
    expect(result.success).toBe(true)
    expect(leaveUpdate).toHaveBeenCalledWith({ leave_origin: 'normal_request' })
    expect(leaveOriginFilter).toHaveBeenCalledWith('leave_origin', 'agreed_at_hire')
  })

  it('leaves earlier leave alone when they come back as Active', async () => {
    const { leaveUpdate } = adminFor(FORMER)
    await rehireEmployee(EMPLOYEE_ID, { employmentStartDate: '2027-01-05', status: 'Active' })
    expect(leaveUpdate).not.toHaveBeenCalled()
  })
})
