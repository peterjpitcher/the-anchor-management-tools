import type { HeaderNavItem } from '@/ds'
import { checkUserPermission } from '@/app/actions/rbac'
import { vouchersNavFor } from './nav'

/** The Vouchers tab row for the signed-in user (server components only): Create appears for `vouchers:create`. */
export async function getVouchersNav(): Promise<HeaderNavItem[]> {
  const canCreate = await checkUserPermission('vouchers', 'create')
  return vouchersNavFor(canCreate)
}
