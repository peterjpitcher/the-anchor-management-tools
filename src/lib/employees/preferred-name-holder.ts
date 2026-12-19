import type { createAdminClient } from '@/lib/supabase/admin';
import { legalName, preferredNameKey, SELECTABLE_EMPLOYEE_STATUSES } from '@/lib/employees/display-name';

type AdminClient = ReturnType<typeof createAdminClient>;

export type PreferredNameHolderResult =
  | { ok: true; holder: { employeeId: string; legalName: string } | null }
  | { ok: false };

type PreferredNameRow = {
  employee_id: string;
  first_name: string | null;
  last_name: string | null;
  preferred_name: string | null;
};

/**
 * Who, if anyone, among current staff already answers to this preferred name.
 *
 * The real guard is the partial unique index employees_preferred_name_active_unique, which only
 * covers SELECTABLE_EMPLOYEE_STATUSES. Matching happens in JS on the normalised key so it lines up
 * exactly with the index (lower(btrim(...))), so a name containing % or _ is not treated as an
 * ilike wildcard, and so two existing holders cannot make a single-row read fail.
 *
 * Returns ok: false when the look-up itself failed, so each caller decides whether to block.
 */
export async function findPreferredNameHolder(
  adminClient: AdminClient,
  preferredName: string,
  excludeEmployeeId?: string,
): Promise<PreferredNameHolderResult> {
  const key = preferredNameKey(preferredName);
  if (!key) return { ok: true, holder: null };

  const { data, error } = await adminClient
    .from('employees')
    .select('employee_id, first_name, last_name, preferred_name')
    // Same scope as the unique index: anyone still on a picker must be tellable apart, and staff
    // working their notice are still on every one of them.
    .in('status', [...SELECTABLE_EMPLOYEE_STATUSES])
    .not('preferred_name', 'is', null);

  if (error) {
    console.error('Preferred name clash check failed:', error);
    return { ok: false };
  }

  const clash = ((data ?? []) as PreferredNameRow[]).find((row) =>
    row.employee_id !== excludeEmployeeId && preferredNameKey(row.preferred_name) === key
  );

  return {
    ok: true,
    holder: clash ? { employeeId: clash.employee_id, legalName: legalName(clash) } : null,
  };
}
