/**
 * The database calls the FOH walk-in and management override make: the visit length
 * (table_booking_turn_minutes), the booking function's own table picker
 * (find_table_allocation_candidates, a pre-check), and since the review of 19 December 2026 the
 * locked assign (assign_walk_in_tables_v01), which here takes the first table. Returns null for any
 * other function, so a test's own rpc mock carries on as before.
 */
export const WALK_IN_TURN = { duration_minutes: 120, turnaround_minutes: 15 }

export type PickerTable = { id: string; name: string; capacity: number }

export function walkInOverridePickerRpc(
  fn: string,
  tables: PickerTable[] = [{ id: 'table-1', name: 'A', capacity: 4 }]
): { data: unknown; error: null } | null {
  if (fn === 'table_booking_turn_minutes') {
    return { data: [WALK_IN_TURN], error: null }
  }
  if (fn === 'find_table_allocation_candidates') {
    return {
      data: tables.map((table, index) => ({
        rank: index + 1,
        table_ids: [table.id],
        table_names: [table.name],
        total_capacity: table.capacity,
        table_count: 1,
        worst_priority: 1,
        reason_code: null,
      })),
      error: null,
    }
  }
  if (fn === 'assign_walk_in_tables_v01') {
    const first = tables[0]
    return first
      ? { data: { state: 'assigned', table_ids: [first.id], table_names: [first.name], preferred_tables_applied: false }, error: null }
      : { data: { state: 'blocked', reason: 'no_table' }, error: null }
  }
  return null
}
