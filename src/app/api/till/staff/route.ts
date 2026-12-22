import { NextRequest } from 'next/server'
import { createApiResponse, createErrorResponse, withTillStaffAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { isCurrentStaff } from '@/lib/employees/current-staff'
import { SELECTABLE_EMPLOYEE_STATUSES } from '@/lib/employees/display-name'
import { TillStaffReadError, errorFields, tillRoleOf, toUtcInstant, type TillRole } from '@/lib/till/staff'
import { logger } from '@/lib/logger'

// GET /api/till/staff
//
// The till (OJ-EPOS) syncs who may sign in to it: spec part 2 section 15.4, plus `clocked_in`
// (Peter, 29 November 2026). Called server to server with the till's own key, which must hold
// `read:till_staff` by name; the '*' wildcard does not open it, because the body carries PIN
// hashes. The body is never cached and never logged.
//
// Who is listed: everyone isCurrentStaff counts as working here today, unless their till access
// is switched off (`till_staff_access.is_enabled = false`). Nothing else about a person is sent:
// no email, address, date of birth or pay, and no phone number except a manager's approval phone.

type Db = ReturnType<typeof createAdminClient>

interface EmployeeRow {
  employee_id: string
  first_name: string | null
  last_name: string | null
  preferred_name: string | null
  status: string | null
  employment_end_date: string | null
  timeclock_pin_hash: string | null
  timeclock_pin_updated_at: string | null
}

interface AccessRow {
  employee_id: string
  till_role: string | null
  is_enabled: boolean | null
  approval_phone: string | null
}

interface TillStaffMember {
  employee_id: string
  display_name: string
  first_name: string
  till_role: TillRole
  has_pin: boolean
  pin_hash: string | null
  pin_updated_at: string | null
  approval_phone: string | null
  clocked_in: boolean
}

function clean(value: string | null | undefined): string {
  return (value ?? '').trim()
}

/** `first_name` is the preferred name when set, otherwise the first name (spec 15.4). */
function tillFirstName(employee: EmployeeRow): string {
  return clean(employee.preferred_name) || clean(employee.first_name)
}

/** `display_name` is that name followed by the last name (spec 15.4). */
function tillDisplayName(employee: EmployeeRow): string {
  return [tillFirstName(employee), clean(employee.last_name)].filter(Boolean).join(' ')
}

/** Every page of a read, or a TillStaffReadError naming the table. Never a partial list. */
async function readAll<T>(
  table: string,
  runPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  let failure: { message: string } | null = null
  try {
    return await fetchAllRows<T>(
      async (from, to) => {
        const result = await runPage(from, to)
        if (result.error) failure = result.error
        return result
      },
      { label: `till staff ${table}` },
    )
  } catch (error) {
    throw new TillStaffReadError(table, failure ?? { message: error instanceof Error ? error.message : String(error) })
  }
}

async function loadStaff(db: Db): Promise<TillStaffMember[]> {
  // A failed read of any of the three is a 500: a missing access row must never read as
  // "enabled, role staff", and a missing session list must never read as "clocked out".
  const [employees, access, openSessions] = await Promise.all([
    readAll<EmployeeRow>('employees', (from, to) =>
      db
        .from('employees')
        .select(
          'employee_id, first_name, last_name, preferred_name, status, employment_end_date, timeclock_pin_hash, timeclock_pin_updated_at',
        )
        .in('status', [...SELECTABLE_EMPLOYEE_STATUSES])
        .order('employee_id', { ascending: true })
        .range(from, to),
    ),
    readAll<AccessRow>('till_staff_access', (from, to) =>
      db
        .from('till_staff_access')
        .select('employee_id, till_role, is_enabled, approval_phone')
        .order('employee_id', { ascending: true })
        .range(from, to),
    ),
    readAll<{ employee_id: string }>('timeclock_sessions', (from, to) =>
      db
        .from('timeclock_sessions')
        .select('employee_id')
        .is('clock_out_at', null)
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ])

  const accessById = new Map(access.map((row) => [row.employee_id, row]))
  const clockedIn = new Set(openSessions.map((row) => row.employee_id))

  return employees
    .filter((employee) => isCurrentStaff(employee))
    .filter((employee) => accessById.get(employee.employee_id)?.is_enabled !== false)
    // The till refuses the whole list if one person has no name, and keeps its old copy. A person
    // still onboarding with a blank name is left out and logged instead (till-ams review,
    // 19 December 2026); they appear once their name is filled in.
    .filter((employee) => {
      if (tillFirstName(employee)) return true
      logger.warn('Left a current employee off the till staff list because they have no name', {
        metadata: { employeeId: employee.employee_id },
      })
      return false
    })
    .map((employee) => {
      const row = accessById.get(employee.employee_id)
      const tillRole = tillRoleOf(row?.till_role)
      const pinHash = employee.timeclock_pin_hash || null
      return {
        employee_id: employee.employee_id,
        display_name: tillDisplayName(employee),
        first_name: tillFirstName(employee),
        till_role: tillRole,
        // The stored hash unchanged. The kiosk's phone-digits fallback is never applied here.
        has_pin: pinHash !== null,
        pin_hash: pinHash,
        pin_updated_at: pinHash ? toUtcInstant(employee.timeclock_pin_updated_at) : null,
        // Managers only, whatever is stored for anyone else (AD-23).
        approval_phone: tillRole === 'manager' ? (row?.approval_phone ?? null) : null,
        clocked_in: clockedIn.has(employee.employee_id),
      }
    })
    .sort((a, b) => a.display_name.localeCompare(b.display_name, 'en-GB') || a.employee_id.localeCompare(b.employee_id))
}

export async function GET(request: NextRequest) {
  return withTillStaffAuth(request, '/api/till/staff', 'read:till_staff', async () => {
    try {
      const staff = await loadStaff(createAdminClient())
      return createApiResponse({ generated_at: new Date().toISOString(), staff }, 200, {}, 'GET', 'private')
    } catch (error) {
      // The error's fields only: never the body, which carries PIN hashes.
      logger.error('Failed to load the till staff list', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { table: error instanceof TillStaffReadError ? error.what : undefined, ...errorFields(error) },
      })
      return createErrorResponse('Could not load the staff list', 'INTERNAL_ERROR', 500)
    }
  })
}
