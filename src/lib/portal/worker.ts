import { hasLeft, portalClosedMessage } from '@/lib/employees/current-staff'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentUser } from '@/lib/supabase/current-user'

/**
 * Who is using the staff portal. One resolver for every portal feature (shifts, holiday,
 * documents and training, and the portal's server actions), so they all share one status rule.
 * Being signed in is the identity check; everything a portal page or action reads or writes is
 * then filtered to this employee id on the server, with the admin client. An id from the URL or
 * the browser is never trusted in its place.
 */

export interface PortalWorker {
  userId: string
  employeeId: string
}

/** The worker's own employee record: the columns the portal pages and actions need. */
export interface PortalWorkerEmployee {
  employee_id: string
  first_name: string | null
  last_name: string | null
  preferred_name: string | null
  email_address: string | null
  status: string
  employment_end_date: string | null
  calendar_token_version?: number | null
}

export interface PortalWorkerOptions {
  /**
   * Turn away new starters (status Onboarding). For an action that must only be open to someone
   * already working here; reading their own pages is open to new starters.
   */
  excludeOnboarding?: boolean
}

export type PortalWorkerLookup =
  | { kind: 'signed_out' }
  /** Signed in, but the login is not linked to a current employee. */
  | { kind: 'unlinked' }
  /** On notice and past their last working day: the portal is closed, and the message says why. */
  | { kind: 'closed'; message: string }
  | { kind: 'worker'; worker: PortalWorker; employee: PortalWorkerEmployee }

/**
 * Employee statuses that can use the portal. New starters count: they sign their agreement here.
 * Someone on notice whose last working day has passed does not: they have left.
 */
const PORTAL_WORKER_STATUSES = ['Onboarding', 'Active', 'Started Separation'] as const
const WORKING_STATUSES = ['Active', 'Started Separation'] as const

/** What a portal page says when the login is not linked to a current employee. */
export const NOT_LINKED_MESSAGE = 'Your account is not linked to an employee profile. Please contact your manager.'

const EMPLOYEE_COLUMNS =
  'employee_id, first_name, last_name, preferred_name, email_address, status, employment_end_date, calendar_token_version'

/**
 * The signed-in user's own employee record, with the reason when there is none. Throws when the
 * record cannot be read, so a database fault is never answered as "not linked".
 */
export async function lookupPortalWorker(options: PortalWorkerOptions = {}): Promise<PortalWorkerLookup> {
  const { user } = await getCurrentUser()
  if (!user) return { kind: 'signed_out' }

  const statuses = options.excludeOnboarding ? WORKING_STATUSES : PORTAL_WORKER_STATUSES
  const admin = createAdminClient()
  const { data, error } = await admin
    .from('employees')
    .select(EMPLOYEE_COLUMNS)
    .eq('auth_user_id', user.id)
    .in('status', [...statuses])
    .maybeSingle()
  if (error) throw new Error(`Could not read your employee record: ${error.message}`)
  if (!data) return { kind: 'unlinked' }

  const employee = data as PortalWorkerEmployee
  if (hasLeft(employee)) {
    return { kind: 'closed', message: portalClosedMessage(employee) ?? NOT_LINKED_MESSAGE }
  }
  return { kind: 'worker', worker: { userId: user.id, employeeId: employee.employee_id }, employee }
}

/**
 * The signed-in user's own employee record, or null when nobody is signed in or the login is not
 * linked to a current employee. Throws when the record cannot be read, so a database fault is
 * never answered as "not linked".
 */
export async function getPortalWorker(options: PortalWorkerOptions = {}): Promise<PortalWorker | null> {
  const found = await lookupPortalWorker(options)
  return found.kind === 'worker' ? found.worker : null
}

/**
 * The worker's name as a record snapshot (for example the actor on a training event): first and
 * last name, or null when the record has neither. Reads only the two name columns.
 */
export async function getPortalWorkerName(employeeId: string): Promise<string | null> {
  const admin = createAdminClient()
  const { data, error } = await admin
    .from('employees')
    .select('first_name, last_name')
    .eq('employee_id', employeeId)
    .maybeSingle()
  if (error) throw new Error(`Could not read your name: ${error.message}`)
  const name = [data?.first_name, data?.last_name]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .map((part) => part.trim())
    .join(' ')
  return name || null
}
