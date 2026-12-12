import type { createAdminClient } from '@/lib/supabase/admin'
import { displayName } from '@/lib/employees/display-name'
import { rightToWorkPublishRefusalMessage } from '@/lib/employees/right-to-work'
import { loadRightToWorkVerdictsByIds } from '@/lib/employees/right-to-work-loader'

/**
 * Nobody without a recorded right to work check is put on the rota (owner decision, 12 December
 * 2026). The rule is in src/lib/employees/right-to-work.ts: no valid check AND (a new starter
 * since the release, or the enforce-for-everyone switch is on). Existing staff are not refused
 * here; the rota shows them a warning badge instead.
 *
 * Open shifts, cancelling, marking someone sick and deleting never go through this: a blocked
 * person can always be taken off the rota.
 */

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * A refusal a manager can act on, naming everyone blocked, or null when all are fine. A failed
 * read refuses too: an assignment that cannot be checked is not written.
 */
export async function shiftWithoutRightToWorkRefusal(
  admin: AdminClient,
  employeeIds: Array<string | null | undefined>,
): Promise<string | null> {
  const ids = employeeIds.filter((id): id is string => Boolean(id))
  if (ids.length === 0) return null
  const loaded = await loadRightToWorkVerdictsByIds(admin, ids)
  if (!loaded.ok) return `${loaded.error} Nothing was saved.`
  const names: string[] = []
  for (const [id, verdict] of loaded.verdicts) {
    if (verdict.blocked) names.push(displayName(loaded.people.get(id) ?? {}, 'That employee'))
  }
  return names.length > 0 ? rightToWorkPublishRefusalMessage(names) : null
}
