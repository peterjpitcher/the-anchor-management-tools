import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * One number can sit on more than one customer row (legacy duplicates from before the unique
 * index on mobile_e164, or a legacy mobile_number beside a canonical one). Every lookup by
 * phone must pick the same row, or the website's lookup and the app's duplicate check name
 * different people for the same number. The rule: the OLDEST record wins, with id breaking a
 * tie, because that is the record merges keep and the one bookings were first made against.
 */
export interface CustomerPhoneMatch {
  id: string
  first_name: string | null
  last_name: string | null
  email: string | null
  mobile_number: string | null
  mobile_e164: string | null
  created_at: string | null
}

export interface FindCustomerByPhoneOptions {
  /** Canonical E.164 values to match against mobile_e164. */
  e164Values: string[]
  /** Raw variants to match against the legacy mobile_number column when nothing canonical matched. */
  legacyValues: string[]
  /** Leave this customer out (the record being edited). */
  excludeCustomerId?: string
}

export async function findOldestCustomerByPhone(
  db: SupabaseClient,
  options: FindCustomerByPhoneOptions
): Promise<CustomerPhoneMatch | null> {
  const e164Values = Array.from(new Set(options.e164Values.filter((value) => value.trim().length > 0)))
  const legacyValues = Array.from(new Set(options.legacyValues.filter((value) => value.trim().length > 0)))

  // Written out twice, column by column, so the query-columns guard can read both chains.
  if (e164Values.length > 0) {
    let canonicalQuery = db
      .from('customers')
      .select('id, first_name, last_name, email, mobile_number, mobile_e164, created_at')
      .in('mobile_e164', e164Values)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(1)
    if (options.excludeCustomerId) {
      canonicalQuery = canonicalQuery.neq('id', options.excludeCustomerId)
    }
    const { data, error } = await canonicalQuery
    if (error) throw error
    const row = (data ?? [])[0]
    if (row) return row as CustomerPhoneMatch
  }

  if (legacyValues.length > 0) {
    let legacyQuery = db
      .from('customers')
      .select('id, first_name, last_name, email, mobile_number, mobile_e164, created_at')
      .in('mobile_number', legacyValues)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(1)
    if (options.excludeCustomerId) {
      legacyQuery = legacyQuery.neq('id', options.excludeCustomerId)
    }
    const { data, error } = await legacyQuery
    if (error) throw error
    const row = (data ?? [])[0]
    if (row) return row as CustomerPhoneMatch
  }

  return null
}
