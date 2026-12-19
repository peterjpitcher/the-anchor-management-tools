import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * One number can sit on more than one customer row (legacy duplicates from before the unique
 * index on mobile_e164, or a legacy mobile_number beside a canonical one). Every lookup by
 * phone must pick the same row, or the website's lookup and the app's duplicate check name
 * different people for the same number. The rule: the OLDEST record wins, with id breaking a
 * tie, because that is the record merges keep and the one bookings were first made against.
 */
export interface FindCustomerByPhoneOptions {
  /** Columns to select. */
  select: string
  /** Canonical E.164 values to match against mobile_e164. */
  e164Values: string[]
  /** Raw variants to match against the legacy mobile_number column when nothing canonical matched. */
  legacyValues: string[]
  /** Leave this customer out (the record being edited). */
  excludeCustomerId?: string
}

export async function findOldestCustomerByPhone<Row>(
  db: SupabaseClient,
  options: FindCustomerByPhoneOptions
): Promise<Row | null> {
  const e164Values = Array.from(new Set(options.e164Values.filter((value) => value.trim().length > 0)))
  const legacyValues = Array.from(new Set(options.legacyValues.filter((value) => value.trim().length > 0)))

  const lookups: Array<{ column: 'mobile_e164' | 'mobile_number'; values: string[] }> = [
    { column: 'mobile_e164', values: e164Values },
    { column: 'mobile_number', values: legacyValues },
  ]

  for (const { column, values } of lookups) {
    if (values.length === 0) continue

    let query = db
      .from('customers')
      .select(options.select)
      .in(column, values)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(1)

    if (options.excludeCustomerId) {
      query = query.neq('id', options.excludeCustomerId)
    }

    const { data, error } = await query
    if (error) throw error

    const row = (data ?? [])[0]
    if (row) return row as Row
  }

  return null
}
