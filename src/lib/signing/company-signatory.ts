import { createAdminClient } from '@/lib/supabase/admin'
import { AGREEMENT_ISSUING_MANAGER } from '@/lib/worker-agreement'
import { DESIGNATED_PREMISES_SUPERVISOR } from './dps'
import type { SigningStaffUser } from './staff'

/**
 * Who signs for the business when the app sends a staff document by itself (a new starter's
 * agreement, an 18th birthday authorisation). A document that the business signs needs a real
 * login to sign as, so each person is found at run time by their sign-in email in the auth service (not the profiles table, whose email can be empty), never by a
 * stored id (an id would go stale the day a login is recreated). Not a server action: nothing
 * here is callable from a browser or MCP.
 *
 * - Peter Pitcher signs the worker agreement and issues the 48-hour opt-out (owner decision,
 *   12 December 2026). His address is the one the agreement already names (AGREEMENT_ISSUING_MANAGER).
 * - Billy Summers, the Designated Premises Supervisor, signs the alcohol sales authorisation.
 *   He has given a standing authorisation, so no per-person approval is asked. The button on the
 *   Signing tab still needs Billy's own login (sendAlcoholSalesAuthorisation).
 *
 * A person who cannot be found comes back as null. The caller then skips that document and
 * tells the manager mailbox; it never falls back to sending with no signatory.
 */

const AUTH_PAGE_SIZE = 200
const AUTH_MAX_PAGES = 50

/**
 * The ids of every login whose sign-in email is this address, from the auth service itself. The
 * profiles table is not used: a profile's email can be empty (Billy's is) while the login is fine.
 */
async function findAuthUserIds(email: string): Promise<string[]> {
  const admin = createAdminClient()
  const wanted = email.trim().toLowerCase()
  const ids: string[] = []
  for (let page = 1; page <= AUTH_MAX_PAGES; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: AUTH_PAGE_SIZE })
    if (error) throw new Error(`Could not look up the signatory ${email}: ${error.message}`)
    const users = (data?.users ?? []) as Array<{ id: string; email?: string | null }>
    for (const user of users) {
      if (user.email?.trim().toLowerCase() === wanted) ids.push(user.id)
    }
    if (users.length < AUTH_PAGE_SIZE) break
  }
  return ids
}

async function findSignatory(email: string, fallbackName: string): Promise<SigningStaffUser | null> {
  const admin = createAdminClient()
  const matches = await findAuthUserIds(email)
  // Two logins with one address is not a person to sign as: stop rather than pick one.
  if (matches.length !== 1) return null
  const userId = matches[0]

  const { data: employee, error: employeeError } = await admin
    .from('employees')
    .select('first_name, last_name, job_title')
    .eq('auth_user_id', userId)
    .maybeSingle()
  if (employeeError) throw new Error(`Could not read the signatory's record: ${employeeError.message}`)
  const record = employee as { first_name: string | null; last_name: string | null; job_title: string | null } | null
  const name = [record?.first_name, record?.last_name].map((part) => part?.trim()).filter(Boolean).join(' ')
  return {
    id: userId,
    email,
    name: name || fallbackName,
    position: record?.job_title?.trim() || null,
  }
}

/** Peter Pitcher, who signs the worker agreement and issues the working time opt-out. */
export function getCompanySignatory(): Promise<SigningStaffUser | null> {
  return findSignatory(AGREEMENT_ISSUING_MANAGER.email, AGREEMENT_ISSUING_MANAGER.name)
}

/** Billy Summers, the DPS, who signs the alcohol sales authorisation. */
export function getDpsSignatory(): Promise<SigningStaffUser | null> {
  return findSignatory(DESIGNATED_PREMISES_SUPERVISOR.email, DESIGNATED_PREMISES_SUPERVISOR.name)
}
