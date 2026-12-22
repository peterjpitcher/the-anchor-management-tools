import { createAdminClient } from '@/lib/supabase/admin';
// Timeclock names are shown on the kiosk and the FOH screens, never on payroll or contract
// paperwork, so they use the preferred (display) name.
import { displayName } from '@/lib/employees/display-name';
import type { OpenSessionSummary } from '@/app/actions/timeclock';

/** Columns a kiosk-reachable read may select. See OPEN_SESSION_COLUMNS in timeclock.ts. */
const OPEN_SESSION_COLUMNS = 'id, employee_id, clock_in_at';

export type OpenSessionWithName = OpenSessionSummary & { employee_name: string };

/**
 * Who is clocked in right now, with their display name.
 *
 * A plain module, not a server action: the public /timeclock page reads it on the server, so
 * nothing about who is on shift is callable from an anonymous browser. Signed-in screens use the
 * getOpenSessions action, which checks for a user first.
 */
export async function loadOpenSessions(): Promise<
  { success: true; data: OpenSessionWithName[] } | { success: false; error: string }
> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from('timeclock_sessions')
    .select(`
      ${OPEN_SESSION_COLUMNS},
      employees!timeclock_sessions_employee_id_fkey(first_name, last_name, preferred_name)
    `)
    .is('clock_out_at', null)
    .order('clock_in_at', { ascending: true });

  if (error) return { success: false, error: error.message };

  const result = (data ?? []).map((row: Record<string, unknown>) => {
    const emp = row.employees as {
      first_name: string | null;
      last_name: string | null;
      preferred_name: string | null;
    } | null;
    return {
      id: row.id as string,
      employee_id: row.employee_id as string,
      clock_in_at: row.clock_in_at as string,
      // `?? {}` keeps the old behaviour when the join returns no employee row:
      // displayName then falls through to the 'Unknown' fallback.
      employee_name: displayName(emp ?? {}, 'Unknown'),
    };
  });

  return { success: true, data: result };
}
