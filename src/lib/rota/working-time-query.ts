import type { SupabaseClient } from '@supabase/supabase-js';
import { shiftIsoDate } from '@/lib/dateUtils';
import { getWorkingTimeWarnings, type WorkingTimeShift, type WorkingTimeWarning } from '@/lib/rota/working-time';

const SHIFT_COLUMNS =
  'id, employee_id, shift_date, start_time, end_time, unpaid_break_minutes, is_overnight, is_open_shift, status';

export type WorkingTimeCheck = { ok: true; warnings: WorkingTimeWarning[] } | { ok: false };

/**
 * Loads what the week's own shifts do not carry (the day either side, and dates
 * of birth) and returns the warnings. A failed read returns `ok: false` so the
 * page can say the checks did not run, rather than showing a clean week.
 *
 * Server only. The caller must have checked that the user may edit or publish
 * the rota; dates of birth never leave this function.
 */
export async function getRotaWorkingTimeCheck(
  admin: SupabaseClient,
  weekStart: string,
  weekShifts: WorkingTimeShift[],
): Promise<WorkingTimeCheck> {
  const dayBefore = shiftIsoDate(weekStart, -1);
  const dayAfter = shiftIsoDate(weekStart, 7);
  if (!dayBefore || !dayAfter) return { ok: false };

  const neighbours = await admin
    .from('rota_shifts')
    .select(SHIFT_COLUMNS)
    .in('shift_date', [dayBefore, dayAfter]);
  if (neighbours.error) {
    console.error('Rota working-time check: could not load neighbouring shifts', neighbours.error.message);
    return { ok: false };
  }

  const shifts = [...weekShifts, ...((neighbours.data ?? []) as WorkingTimeShift[])];
  const employeeIds = [...new Set(shifts.map(shift => shift.employee_id).filter((id): id is string => Boolean(id)))];
  if (employeeIds.length === 0) return { ok: true, warnings: [] };

  const employees = await admin.from('employees').select('employee_id, date_of_birth').in('employee_id', employeeIds);
  if (employees.error) {
    console.error('Rota working-time check: could not load dates of birth', employees.error.message);
    return { ok: false };
  }

  const datesOfBirth = new Map(
    ((employees.data ?? []) as Array<{ employee_id: string; date_of_birth: string | null }>).map(row => [
      row.employee_id,
      row.date_of_birth,
    ]),
  );

  return { ok: true, warnings: getWorkingTimeWarnings({ shifts, datesOfBirth, weekStart }) };
}
