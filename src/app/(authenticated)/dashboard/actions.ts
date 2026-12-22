'use server'

import { revalidateTag } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { dashboardUserTag } from './dashboard-data'

/**
 * The dashboard's Refresh button. The snapshot is cached per user, so only the caller's own entry
 * is cleared; clearing the shared 'dashboard' tag made one person's refresh rebuild everyone's.
 */
export async function refreshDashboard() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return

  revalidateTag(dashboardUserTag(user.id), { expire: 0 })
}
