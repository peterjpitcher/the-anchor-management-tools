import { createAdminClient } from '@/lib/supabase/admin'
import { AGREEMENT_ISSUING_MANAGER } from '@/lib/worker-agreement'
import { DESIGNATED_PREMISES_SUPERVISOR } from './dps'
import type { SigningStaffUser } from './staff'

/**
 * Who signs for the business when the app sends a staff document by itself (a new starter's
 * agreement, an 18th birthday authorisation). A document that the business signs needs a real
 * login to sign as, so each person is found at run time by their sign-in email, never by a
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

async function findSignatory(email: string, fallbackName: string): Promise<SigningStaffUser | null> {
  const admin = createAdminClient()
  const { data: profile, error: profileError } = await admin
    .from('profiles')
    .select('id, email')
    .ilike('email', email.trim())
    .limit(2)
  if (profileError) throw new Error(`Could not look up the signatory ${email}: ${profileError.message}`)
  const matches = ((profile ?? []) as Array<{ id: string; email: string | null }>).filter(
    (row) => row.email?.trim().toLowerCase() === email.trim().toLowerCase()
  )
  // Two logins with one address is not a person to sign as: stop rather than pick one.
  if (matches.length !== 1) return null
  const userId = matches[0].id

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
