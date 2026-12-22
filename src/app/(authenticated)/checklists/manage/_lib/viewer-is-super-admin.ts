import 'server-only'

import { cache } from 'react'
import { getCurrentUser } from '@/lib/audit-helpers'
import { PermissionService } from '@/services/permission'

/**
 * Whether the signed-in user is a super-admin, for the Checklists management chrome: which tabs
 * show and where /checklists/manage lands. A failed lookup reads as no, so the super-admin-only
 * tabs hide rather than show. This only shapes navigation; the actions behind those tabs re-check
 * the role themselves. Cached per request so the layout and the page share one lookup.
 */
export const viewerIsChecklistsSuperAdmin = cache(async (): Promise<boolean> => {
  const { user_id } = await getCurrentUser()
  if (!user_id) return false
  try {
    return await PermissionService.isSuperAdmin(user_id)
  } catch {
    return false
  }
})
