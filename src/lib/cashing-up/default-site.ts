// src/lib/cashing-up/default-site.ts
//
// The one site the cashing-up screens, the dashboard card, the till's cash-up and trading-days
// routes and the history import all use when no site is named: the oldest `sites` row. Every
// reader goes through here so they cannot drift onto different rows (an unordered `limit(1)`
// is free to return any row).

import type { SupabaseClient } from '@supabase/supabase-js'

export interface DefaultSite {
  id: string
  name: string
}

/**
 * The oldest site row, or null when there is none. Throws when the read fails, so a failed read
 * is never shown as "no site configured".
 */
export async function getDefaultSite(db: Pick<SupabaseClient, 'from'>): Promise<DefaultSite | null> {
  const { data, error } = await db
    .from('sites')
    .select('id, name')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  if (!data) return null
  const row = data as { id: string; name: string | null }
  return { id: row.id, name: row.name ?? '' }
}

/** The id of the oldest site row, or null when there is none. Throws when the read fails. */
export async function getDefaultSiteId(db: Pick<SupabaseClient, 'from'>): Promise<string | null> {
  return (await getDefaultSite(db))?.id ?? null
}
