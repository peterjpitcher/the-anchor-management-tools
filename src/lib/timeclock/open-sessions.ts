import { createAdminClient } from '@/lib/supabase/admin'
// Timeclock names are shown on the kiosk and front-of-house screens, never on payroll paperwork,
// so they use the preferred (display) name.
import { displayName } from '@/lib/employees/display-name'
import type { OpenSessionSummary } from '@/app/actions/timeclock'

/** Kiosk-safe columns only: see OpenSessionSummary in src/app/actions/timeclock.ts. */
const OPEN_SESSION_COLUMNS = 'id, employee_id, clock_in_at'

export type OpenSessionWithName = OpenSessionSummary & { employee_name: string }

/**
 * Who is clocked in now. A plain server module, not an action: the public kiosk page reads it on
 * the server, and the signed-in `getOpenSessions` action wraps it with a session check. Uses the
 * service-role client because the kiosk has no Supabase session.
 */
export async function loadOpenSessions(): Promise<
  { success: true; data: OpenSessionWithName[] } | { success: false; error: string }
> {
  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('timeclock_sessions')
    .select(`
      ${OPEN_SESSION_COLUMNS},
      employees!timeclock_sessions_employee_id_fkey(first_name, last_name, preferred_name)
    `)
    .is('clock_out_at', null)
    .order('clock_in_at', { ascending: true })

  if (error) return { success: false, error: error.message }

  const result = (data ?? []).map((row: Record<string, unknown>) => {
    const emp = row.employees as {
      first_name: string | null
      last_name: string | null
      preferred_name: string | null
    } | null
    return {
      id: row.id as string,
      employee_id: row.employee_id as string,
      clock_in_at: row.clock_in_at as string,
      // `?? {}` keeps the old behaviour when the join returns no employee row:
      // displayName then falls through to the 'Unknown' fallback.
      employee_name: displayName(emp ?? {}, 'Unknown'),
    }
  })

  return { success: true, data: result }
}
