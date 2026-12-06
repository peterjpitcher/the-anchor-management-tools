import { redirect } from 'next/navigation'
import { PermissionService } from '@/services/permission'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { logger } from '@/lib/logger'

/**
 * The one check for the "Documents to Sign" section: a signed-in super admin, nobody else.
 * Every server action, staff route and page in the section calls it. Hiding the menu entry is a
 * courtesy and never the boundary (owner decision, 4 December 2026: super admins only).
 *
 * The role comes from PermissionService.isSuperAdmin (cached for 60 seconds, the same rule as the
 * SQL is_super_admin function). A failed lookup throws there and is never cached as "no"; here it
 * is treated as a refusal, so an unverifiable role is not a permitted one.
 */
export interface SigningUploadsAdmin {
  userId: string
  email: string | null
}

type AdminCheck =
  | { ok: true; admin: SigningUploadsAdmin }
  | { ok: false; reason: 'Unauthorized' | 'Insufficient permissions' }

async function checkSigningUploadsAdmin(): Promise<AdminCheck> {
  const { user } = await getCurrentUser()
  if (!user) return { ok: false, reason: 'Unauthorized' }

  let isSuperAdmin: boolean
  try {
    isSuperAdmin = await PermissionService.isSuperAdmin(user.id)
  } catch (error) {
    logger.error('[Signing uploads] Could not verify the caller role', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { userId: user.id },
    })
    return { ok: false, reason: 'Insufficient permissions' }
  }
  if (isSuperAdmin !== true) return { ok: false, reason: 'Insufficient permissions' }
  return { ok: true, admin: { userId: user.id, email: user.email ?? null } }
}

/**
 * Action and route form. Throws `Unauthorized` when nobody is signed in and `Insufficient
 * permissions` for anyone who is not a super admin, the wording every action in this app uses.
 */
export async function requireSigningUploadsAdmin(): Promise<SigningUploadsAdmin> {
  const result = await checkSigningUploadsAdmin()
  if (!result.ok) throw new Error(result.reason)
  return result.admin
}

/** Page form. Sends anyone else to /unauthorized (as the maintenance page does) and returns the admin. */
export async function assertSigningUploadsAdminForPage(): Promise<SigningUploadsAdmin> {
  const result = await checkSigningUploadsAdmin()
  if (!result.ok) redirect('/unauthorized')
  return result.admin
}
