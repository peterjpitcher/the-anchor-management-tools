// The New Employee page's single save: one permission check, every section checked before the
// employee exists, each step audited as its own action would, and one revalidate at the end.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/audit-helpers', () => ({ getCurrentUser: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))

vi.mock('@/services/employees', async () => {
  const actual = await vi.importActual<typeof import('@/services/employees')>('@/services/employees')
  return {
    ...actual,
    EmployeeService: {
      createEmployee: vi.fn(),
      addEmergencyContact: vi.fn(),
      upsertRightToWork: vi.fn(),
      updateOnboardingChecklist: vi.fn(),
    },
  }
})

import { revalidatePath } from 'next/cache'
import { checkUserPermission } from '@/app/actions/rbac'
import { getCurrentUser } from '@/lib/audit-helpers'
import { logAuditEvent } from '@/app/actions/audit'
import { EmployeeService } from '@/services/employees'
import { createEmployeeWithSetup } from '@/app/actions/employeeActions'
import type { NewEmployeeSetupInput } from '@/lib/employees/new-employee-setup'

const permission = checkUserPermission as unknown as Mock
const service = EmployeeService as unknown as Record<string, Mock>
const EMPLOYEE_ID = '11111111-1111-4111-8111-111111111111'

function employeeForm(): FormData {
  const form = new FormData()
  form.append('first_name', 'Jo')
  form.append('last_name', 'Bloggs')
  form.append('email_address', 'jo@example.com')
  form.append('job_title', 'Bar')
  form.append('employment_start_date', '2026-11-10')
  form.append('status', 'Active')
  form.append('keyholder_status', 'false')
  form.append('has_allergies', 'false')
  return form
}

const fullSetup: NewEmployeeSetupInput = {
  contacts: [
    { priority: 'Primary', name: 'Alex Rowe', relationship: 'Partner', phone_number: null, mobile_number: '07561 773635', address: null },
  ],
  rightToWork: {
    document_type: 'Passport',
    check_method: 'manual',
    document_reference: null,
    document_details: null,
    verification_date: '2026-11-02',
    document_expiry_date: null,
    follow_up_date: null,
  },
  checklist: ['till_system_setup'],
}

describe('createEmployeeWithSetup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    permission.mockResolvedValue(true)
    ;(getCurrentUser as Mock).mockResolvedValue({ user_id: 'user-1', user_email: 'user@example.com' })
    service.createEmployee.mockResolvedValue({
      employee_id: EMPLOYEE_ID,
      first_name: 'Jo',
      last_name: 'Bloggs',
      job_title: 'Bar',
      status: 'Active',
    })
    service.addEmergencyContact.mockResolvedValue(undefined)
    service.upsertRightToWork.mockResolvedValue(undefined)
    service.updateOnboardingChecklist.mockResolvedValue(undefined)
  })

  it('creates the employee and every section, audits each step and revalidates once', async () => {
    const result = await createEmployeeWithSetup(employeeForm(), fullSetup)

    expect(result).toEqual({ type: 'success', employeeId: EMPLOYEE_ID, followUpErrors: [] })
    expect(permission).toHaveBeenCalledTimes(2)
    expect(permission).toHaveBeenCalledWith('employees', 'create')
    expect(permission).toHaveBeenCalledWith('employees', 'edit')
    expect(service.addEmergencyContact).toHaveBeenCalledWith(expect.objectContaining({ employee_id: EMPLOYEE_ID, name: 'Alex Rowe', priority: 'Primary' }))
    expect(service.upsertRightToWork).toHaveBeenCalledWith(EMPLOYEE_ID, expect.objectContaining({ document_type: 'Passport' }), 'user-1', null)
    expect(service.updateOnboardingChecklist).toHaveBeenCalledWith(EMPLOYEE_ID, 'till_system_setup', true)

    const actions = (logAuditEvent as Mock).mock.calls.map(([event]) => event.additional_info?.action ?? event.operation_type)
    expect(actions).toEqual(['create', 'add_emergency_contact', 'update_right_to_work', 'update_onboarding_checklist'])
    expect(revalidatePath).toHaveBeenCalledWith('/employees')
    expect(revalidatePath).toHaveBeenCalledWith(`/employees/${EMPLOYEE_ID}`)
    expect(revalidatePath).toHaveBeenCalledTimes(2)
  })

  it('creates nobody when a section would be refused', async () => {
    const result = await createEmployeeWithSetup(employeeForm(), {
      ...fullSetup,
      contacts: [{ priority: 'Primary', name: 'Alex', relationship: null, phone_number: null, mobile_number: null, address: null }],
    })

    expect(result.type).toBe('error')
    expect(result.type === 'error' && result.message).toContain('Nothing has been saved')
    expect(service.createEmployee).not.toHaveBeenCalled()
  })

  it('refuses before saving anything without edit permission for the extra sections', async () => {
    permission.mockImplementation(async (_module: string, action: string) => action === 'create')

    const result = await createEmployeeWithSetup(employeeForm(), fullSetup)

    expect(result.type).toBe('error')
    expect(service.createEmployee).not.toHaveBeenCalled()
  })

  it('needs only create permission when there is nothing else to save', async () => {
    permission.mockImplementation(async (_module: string, action: string) => action === 'create')

    const result = await createEmployeeWithSetup(employeeForm(), { contacts: [], rightToWork: null, checklist: [] })

    expect(result).toEqual({ type: 'success', employeeId: EMPLOYEE_ID, followUpErrors: [] })
  })

  it('keeps the employee and names a step that failed on the server', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    service.updateOnboardingChecklist.mockRejectedValue(new Error('boom'))

    const result = await createEmployeeWithSetup(employeeForm(), fullSetup)

    expect(result.type).toBe('success')
    expect(result.type === 'success' && result.followUpErrors).toEqual(['Checklist "Till System Setup": it could not be ticked'])
  })

  it('never ticks the signed agreement by hand', async () => {
    await createEmployeeWithSetup(employeeForm(), {
      contacts: [],
      rightToWork: null,
      checklist: ['employee_agreement_accepted' as never, 'team_whatsapp_added'],
    })
    expect(service.updateOnboardingChecklist).toHaveBeenCalledTimes(1)
    expect(service.updateOnboardingChecklist).toHaveBeenCalledWith(EMPLOYEE_ID, 'team_whatsapp_added', true)
  })
})
