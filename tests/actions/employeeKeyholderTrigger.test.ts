// @vitest-environment node
// Ticking keyholder on an employee sends the agreement, and only on a change from not-a-keyholder
// to keyholder. The save stands when the send fails, with a visible warning.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  permission: vi.fn(),
  currentUser: vi.fn(),
  audit: vi.fn(),
  sendKeyholder: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  before: { keyholder_status: false as boolean | null, date_of_birth: '1990-05-01' as string | null },
  readError: null as { message: string } | null,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: mocks.permission }))
vi.mock('@/lib/audit-helpers', () => ({ getCurrentUser: mocks.currentUser }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.audit }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/app/actions/signing-staff', () => ({ sendKeyholderAgreement: mocks.sendKeyholder }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: mocks.readError ? null : mocks.before, error: mocks.readError }),
        }),
      }),
    }),
  }),
}))
vi.mock('@/services/employees', async () => {
  const actual = await vi.importActual<typeof import('@/services/employees')>('@/services/employees')
  return { ...actual, EmployeeService: { updateEmployee: mocks.update, createEmployee: mocks.create } }
})

import { addEmployee, updateEmployee } from '@/app/actions/employeeActions'

const ID = '11111111-1111-4111-8111-111111111111'

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  const base: Record<string, string> = {
    employee_id: ID,
    first_name: 'Sam',
    last_name: 'Example',
    email_address: 'sam@example.com',
    job_title: 'Bar staff',
    employment_start_date: '2026-01-05',
    status: 'Active',
    date_of_birth: '1990-05-01',
    ...fields,
  }
  for (const [key, value] of Object.entries(base)) data.set(key, value)
  return data
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.before = { keyholder_status: false, date_of_birth: '1990-05-01' }
  mocks.readError = null
  mocks.permission.mockResolvedValue(true)
  mocks.currentUser.mockResolvedValue({ user_id: 'u1', user_email: 'billy@example.test' })
  mocks.audit.mockResolvedValue(undefined)
  mocks.update.mockResolvedValue({ updatedEmployee: { employee_id: ID }, oldEmployee: { employee_id: ID }, onboardingLinks: null, loginEmail: null })
  mocks.create.mockResolvedValue({ employee_id: ID, first_name: 'Sam', last_name: 'Example', job_title: 'Bar staff', status: 'Active' })
  mocks.sendKeyholder.mockResolvedValue({ success: true, data: { documentId: 'd', deliveries: [] } })
})

describe('ticking keyholder on an existing employee', () => {
  it('sends the agreement when keyholder goes from false to true', async () => {
    const result = await updateEmployee(null, form({ keyholder_status: 'true' }))
    expect(mocks.sendKeyholder).toHaveBeenCalledWith({ employeeId: ID, onlyIfNone: true })
    expect(result).toMatchObject({ type: 'success' })
    expect(result?.message).toContain('The keyholder agreement has been sent for signing.')
    expect(result?.warning).toBeUndefined()
  })

  it('sends it when keyholder was null', async () => {
    mocks.before = { keyholder_status: null, date_of_birth: '1990-05-01' }
    await updateEmployee(null, form({ keyholder_status: 'true' }))
    expect(mocks.sendKeyholder).toHaveBeenCalledTimes(1)
  })

  it('does not send when they were already a keyholder, or the box is not ticked, or the field is absent', async () => {
    mocks.before = { keyholder_status: true, date_of_birth: '1990-05-01' }
    await updateEmployee(null, form({ keyholder_status: 'true' }))
    mocks.before = { keyholder_status: false, date_of_birth: '1990-05-01' }
    await updateEmployee(null, form({ keyholder_status: 'false' }))
    await updateEmployee(null, form({}))
    expect(mocks.sendKeyholder).not.toHaveBeenCalled()
  })

  it('refuses the tick for someone under 18 and saves nothing', async () => {
    const result = await updateEmployee(null, form({ keyholder_status: 'true', date_of_birth: '2011-03-01' }))
    expect(result).toMatchObject({ type: 'error', message: 'Keyholders must be 18 or over.' })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.sendKeyholder).not.toHaveBeenCalled()
  })

  it('uses the stored date of birth when the form does not carry one', async () => {
    mocks.before = { keyholder_status: false, date_of_birth: '2011-03-01' }
    const data = form({ keyholder_status: 'true' })
    data.delete('date_of_birth')
    const result = await updateEmployee(null, data)
    expect(result).toMatchObject({ type: 'error', message: 'Keyholders must be 18 or over.' })
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('keeps the save and warns when the send is refused', async () => {
    mocks.sendKeyholder.mockResolvedValue({ error: 'Add these to the employee record first, so the agreement has no blanks: home address and post code.' })
    const result = await updateEmployee(null, form({ keyholder_status: 'true' }))
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ type: 'success', warning: true })
    expect(result?.message).toContain('The keyholder agreement was not sent')
    expect(result?.message).toContain('home address and post code')
  })

  it('keeps the save and warns when the send throws', async () => {
    mocks.sendKeyholder.mockRejectedValue(new Error('createSigningRequest failed'))
    const result = await updateEmployee(null, form({ keyholder_status: 'true' }))
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ type: 'success', warning: true })
    expect(result?.message).toContain('The keyholder agreement was not sent')
    expect(result?.message).not.toContain('createSigningRequest failed')
  })

  it('warns when the request was created but the link email did not go', async () => {
    mocks.sendKeyholder.mockResolvedValue({ success: true, data: { documentId: 'd', deliveries: [] }, deliveryWarning: 'There is no email address on their record, so use "Sign in Person" on the Signing tab.' })
    const result = await updateEmployee(null, form({ keyholder_status: 'true' }))
    expect(result).toMatchObject({ type: 'success', warning: true })
    expect(result?.message).toContain('Sign in Person')
  })

  it('says nothing about it when one is already out or signed', async () => {
    mocks.sendKeyholder.mockResolvedValue({ success: true, skipped: true })
    const result = await updateEmployee(null, form({ keyholder_status: 'true' }))
    expect(result).toEqual({ type: 'success', message: 'Employee updated successfully.', employeeId: ID })
  })

  it('does not save when the earlier state cannot be read', async () => {
    mocks.readError = { message: 'db down' }
    const result = await updateEmployee(null, form({ keyholder_status: 'true' }))
    expect(result?.type).toBe('error')
    expect(mocks.update).not.toHaveBeenCalled()
  })
})

describe('adding a keyholder', () => {
  it('sends the agreement for a new keyholder and keeps the employee when it fails', async () => {
    mocks.sendKeyholder.mockResolvedValue({ error: 'Add these to the employee record first, so the agreement has no blanks: date of birth.' })
    const result = await addEmployee(null, form({ keyholder_status: 'true' }))
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.sendKeyholder).toHaveBeenCalledWith({ employeeId: ID, onlyIfNone: true })
    expect(result).toMatchObject({ type: 'success', warning: true, employeeId: ID })
    expect(result?.followUpError).toContain('The keyholder agreement was not sent')
  })

  it('refuses a new keyholder under 18 before creating anyone', async () => {
    const result = await addEmployee(null, form({ keyholder_status: 'true', date_of_birth: '2011-03-01' }))
    expect(result).toMatchObject({ type: 'error', message: 'Keyholders must be 18 or over.' })
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('sends nothing for someone who is not a keyholder', async () => {
    const result = await addEmployee(null, form({ keyholder_status: 'false' }))
    expect(mocks.sendKeyholder).not.toHaveBeenCalled()
    expect(result).toMatchObject({ type: 'success' })
  })
})
