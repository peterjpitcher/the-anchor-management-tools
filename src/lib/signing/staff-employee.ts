import { displayNameWithLegal } from '@/lib/employees/display-name'
import { createAdminClient } from '@/lib/supabase/admin'
import type { SigningPartyInput } from './service'

/**
 * The employee fields every staff signing send reads, and the worker as a signer. Shared by the
 * staff signing actions (src/app/actions/signing-staff.ts) and the automatic senders (new
 * starters, 18th birthdays). Not a server action: nothing here is callable from a browser.
 */
export interface StaffEmployee {
  employee_id: string
  first_name: string | null
  last_name: string | null
  preferred_name: string | null
  email_address: string | null
  date_of_birth: string | null
  status: string
  employment_end_date: string | null
  /** A parent or guardian, for a worker under 18 (the agreement is signed by them too). */
  guardian_name?: string | null
  guardian_email?: string | null
}

export const STAFF_EMPLOYEE_COLUMNS =
  'employee_id, first_name, last_name, preferred_name, email_address, date_of_birth, status, employment_end_date, guardian_name, guardian_email'

/** The legal name: what the documents print and what the signer signs as. */
export function employeeName(employee: Pick<StaffEmployee, 'first_name' | 'last_name'>): string {
  return [employee.first_name, employee.last_name].map((part) => part?.trim()).filter(Boolean).join(' ')
}

/** The name staff see on screen: the team's name with the legal name alongside where they differ. */
export function staffScreenName(employee: Pick<StaffEmployee, 'first_name' | 'last_name' | 'preferred_name'>): string {
  return displayNameWithLegal(employee, 'Unnamed')
}

export async function loadStaffEmployee(employeeId: string): Promise<StaffEmployee | null> {
  const { data, error } = await createAdminClient()
    .from('employees')
    .select(STAFF_EMPLOYEE_COLUMNS)
    .eq('employee_id', employeeId)
    .maybeSingle()
  if (error) throw new Error(`Could not read the employee: ${error.message}`)
  return (data as StaffEmployee | null) ?? null
}

/** The worker as a signer. They confirm their date of birth by link where we hold one. */
export function workerParty(employee: StaffEmployee): SigningPartyInput {
  return {
    role: 'worker',
    name: employeeName(employee),
    email: employee.email_address,
    employeeId: employee.employee_id,
    identityCheck: employee.date_of_birth ? 'date_of_birth' : 'none',
  }
}
