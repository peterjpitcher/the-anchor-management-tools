import { createAdminClient } from '@/lib/supabase/admin';
import { reportWriteError, settleWrite } from '@/lib/supabase/settle-write';
import { reportCronFailure } from '@/lib/cron/alerting';
import { clearPayrollApprovalsForDate } from '@/lib/rota/payroll-approval-invalidation';
import { formatInTimeZone } from 'date-fns-tz';
import { revalidatePath } from 'next/cache';
import { logAuditEvent } from '@/app/actions/audit';
import { isCurrentStaff } from '@/lib/employees/current-staff';
import { RIGHT_TO_WORK_KIOSK_MESSAGE } from '@/lib/employees/right-to-work';
import { loadRightToWorkVerdictsByIds } from '@/lib/employees/right-to-work-loader';
import type { OpenSessionSummary } from '@/app/actions/timeclock';
import { shiftIsoDate } from '@/lib/dateUtils';
import { resolveShiftWindowInstants } from '@/lib/rota/pay-math';
import { ALREADY_CLOCKED_IN_MESSAGE, NO_OPEN_SESSION_MESSAGE } from '@/lib/timeclock/messages';

/**
 * The one clock in and clock out, shared by the public kiosk (`clockIn` and `clockOut` in
 * src/app/actions/timeclock.ts) and the till (POST /api/till/staff/{id}/clock).
 *
 * This is a plain module on purpose. src/app/actions/timeclock.ts is a 'use server' file, so
 * anything it exports is a callable action on the public kiosk; a clock with no PIN check must
 * never be one. Who the person is gets proved by the caller and passed in as `identity`, which is
 * required: there is no default that skips the check.
 *
 * The payroll side effects (linking the session to its shift, clearing the month's payroll
 * approval, alerting the owner when either fails) are the same for every caller.
 */

const TIMEZONE = 'Europe/London';

/** Columns the kiosk and the till may see of a session. See OPEN_SESSION_COLUMNS in timeclock.ts. */
const OPEN_SESSION_COLUMNS = 'id, employee_id, clock_in_at';

/** The employee fields the identity check may need. */
interface ClockEmployee {
  timeclock_pin_hash?: string | null;
  mobile_number?: string | null;
  phone_number?: string | null;
}

export type ClockIdentity =
  /** The kiosk: the caller checks the PIN, or the signed-in user, against the employee row. */
  | { kind: 'verify'; verify: (employee: ClockEmployee) => Promise<{ ok: true } | { ok: false; error: string }> }
  /** The till: it checked the PIN on its side, and its API key held the clock scope by name. */
  | { kind: 'till'; deviceId: string };

export type ClockOutcome =
  | { kind: 'done'; session: OpenSessionSummary; at: string }
  /** A refusal the person can act on, in the kiosk's own words. */
  | { kind: 'refused'; message: string }
  /**
   * The database failed. `message` is what the kiosk has always shown for it; a route must not
   * pass it on, because it can carry Postgres text.
   */
  | { kind: 'failed'; message: string; cause?: { code?: string; message?: string } };

/** Extra audit fields for a till clock event; none for the kiosk, whose audit rows are unchanged. */
function tillAuditInfo(identity: ClockIdentity): Record<string, unknown> {
  return identity.kind === 'till' ? { source: 'till', device_id: identity.deviceId } : {};
}

async function checkIdentity(
  identity: ClockIdentity,
  employee: ClockEmployee,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (identity.kind === 'till') return { ok: true };
  return identity.verify(employee);
}

/**
 * Tells the owner, through the cron alert inbox, about a clock event whose payroll side did not
 * save. The person clocking is never shown it: the clock in or out itself worked, and they can do
 * nothing about payroll. The error-level log written when the write failed is the record; this is
 * the nudge. Never throws.
 */
async function alertKioskPayrollProblem(what: string, context: Record<string, unknown>): Promise<void> {
  try {
    await reportCronFailure(`timeclock: ${what}`, new Error(what), context);
  } catch {
    // The error-level log of the failed write is the record.
  }
}

export async function performClockIn(employeeId: string, identity: ClockIdentity): Promise<ClockOutcome> {
  const supabase = createAdminClient();

  const { data: employee, error: employeeError } = await supabase
    .from('employees')
    .select('employee_id, status, employment_end_date, mobile_number, phone_number, timeclock_pin_hash')
    .eq('employee_id', employeeId)
    .single();
  if (!employee) {
    // No row comes back as PGRST116; anything else is the database, which the kiosk has always
    // shown as "not found" too.
    if (employeeError && employeeError.code !== 'PGRST116') {
      return { kind: 'failed', message: 'Employee not found', cause: employeeError };
    }
    return { kind: 'refused', message: 'Employee not found' };
  }
  // Someone on notice cannot clock in after their last working day: they have left. The same
  // words as for a former employee, so the public kiosk never shows anyone's leaving date.
  if (!isCurrentStaff(employee)) return { kind: 'refused', message: 'Employee is not active' };

  const identityResult = await checkIdentity(identity, employee as ClockEmployee);
  if (!identityResult.ok) return { kind: 'refused', message: identityResult.error };

  // Nobody without a recorded right to work check clocks in (owner decision, 12 December 2026).
  // Checked after the identity, so the kiosk says nothing about anyone who has not proved who they
  // are, and before anything is written, so a refusal leaves no session behind. The words are
  // plain on purpose: the public kiosk never says why. Clock-out is never gated (performClockOut),
  // so someone already clocked in can always finish. A read that fails refuses too: a clock-in
  // that cannot be checked is not recorded.
  const rightToWork = await loadRightToWorkVerdictsByIds(supabase, [employeeId]);
  if (!rightToWork.ok) {
    return { kind: 'failed', message: 'Clocking in is not available right now. Please see a manager.' };
  }
  if (rightToWork.verdicts.get(employeeId)?.blocked) {
    return { kind: 'refused', message: RIGHT_TO_WORK_KIOSK_MESSAGE };
  }

  // Prevent double clock-in. The explicit null check narrows the race window; the unique index on
  // open sessions closes it (the 23505 below).
  const { data: openSession } = await supabase
    .from('timeclock_sessions')
    .select('id')
    .eq('employee_id', employeeId)
    .is('clock_out_at', null)
    .limit(1)
    .maybeSingle();

  if (openSession) {
    return { kind: 'refused', message: ALREADY_CLOCKED_IN_MESSAGE };
  }

  const nowUtc = new Date();
  const workDate = formatInTimeZone(nowUtc, TIMEZONE, 'yyyy-MM-dd');

  const { data, error } = await supabase
    .from('timeclock_sessions')
    .insert({
      employee_id: employeeId,
      clock_in_at: nowUtc.toISOString(),
      work_date: workDate,
    })
    .select(OPEN_SESSION_COLUMNS)
    .single();

  if (error) {
    if (error.code === '23505') {
      return { kind: 'refused', message: ALREADY_CLOCKED_IN_MESSAGE };
    }
    return { kind: 'failed', message: error.message, cause: error };
  }

  // Attempt to link to a scheduled shift (within 2 hours of its start, either side of midnight)
  const linked = await linkSessionToShift(data.id, employeeId, workDate, nowUtc);

  void logAuditEvent({
    operation_type: 'clock_in',
    resource_type: 'timeclock_session',
    resource_id: data.id,
    operation_status: 'success',
    additional_info: { employee_id: employeeId, work_date: workDate, ...tillAuditInfo(identity) },
  });

  const approvalsCleared = await clearPayrollApprovalsForDate(supabase, workDate, { sessionId: data.id });

  // The clock-in stands either way and the employee is not told: the owner is.
  if (!linked) {
    await alertKioskPayrollProblem('a clock-in could not be linked to its shift', {
      sessionId: data.id,
      employeeId,
      workDate,
      effect: 'Without the link this session pays no shift premium in payroll. Check the session on the timeclock review screen.',
    });
  }
  if (!approvalsCleared) {
    await alertKioskPayrollProblem('a clock-in could not clear the payroll approval', {
      sessionId: data.id,
      workDate,
      effect: 'The approved payroll figures for that month are out of date. Re-approve payroll for that month.',
    });
  }

  revalidatePath('/timeclock');
  revalidatePath('/rota/timeclock');
  const session = data as OpenSessionSummary;
  return { kind: 'done', session, at: session.clock_in_at };
}

export async function performClockOut(employeeId: string, identity: ClockIdentity): Promise<ClockOutcome> {
  const supabase = createAdminClient();

  const { data: employee, error: employeeError } = await supabase
    .from('employees')
    .select('employee_id, status, mobile_number, phone_number, timeclock_pin_hash')
    .eq('employee_id', employeeId)
    .single();
  if (!employee) {
    if (employeeError && employeeError.code !== 'PGRST116') {
      return { kind: 'failed', message: 'Employee not found', cause: employeeError };
    }
    return { kind: 'refused', message: 'Employee not found' };
  }
  // Status only, not the last working day: clocking out lets nobody in. Someone on notice can
  // finish a shift from their last working day after midnight, and a session is never left
  // without an end time for a manager to guess.
  if (!['Active', 'Started Separation'].includes(employee.status)) return { kind: 'refused', message: 'Employee is not active' };

  const identityResult = await checkIdentity(identity, employee as ClockEmployee);
  if (!identityResult.ok) return { kind: 'refused', message: identityResult.error };

  const { data: openSession, error: findError } = await supabase
    .from('timeclock_sessions')
    .select('id, work_date')
    .eq('employee_id', employeeId)
    .is('clock_out_at', null)
    .limit(1)
    .maybeSingle();

  if (findError) {
    return { kind: 'failed', message: NO_OPEN_SESSION_MESSAGE, cause: findError };
  }
  if (!openSession) {
    return { kind: 'refused', message: NO_OPEN_SESSION_MESSAGE };
  }

  const nowUtc = new Date();

  const { data, error } = await supabase
    .from('timeclock_sessions')
    .update({ clock_out_at: nowUtc.toISOString() })
    .eq('id', openSession.id)
    .is('clock_out_at', null)
    .select(OPEN_SESSION_COLUMNS)
    .maybeSingle();

  if (error) return { kind: 'failed', message: error.message, cause: error };
  if (!data) return { kind: 'refused', message: NO_OPEN_SESSION_MESSAGE };

  void logAuditEvent({
    operation_type: 'clock_out',
    resource_type: 'timeclock_session',
    resource_id: data.id,
    operation_status: 'success',
    additional_info: { employee_id: employeeId, clock_out_at: nowUtc.toISOString(), ...tillAuditInfo(identity) },
  });

  const clockOutWorkDate = openSession.work_date as string;
  const approvalsCleared = await clearPayrollApprovalsForDate(supabase, clockOutWorkDate, { sessionId: data.id });
  // The clock-out stands either way and the employee is not told: the owner is.
  if (!approvalsCleared) {
    await alertKioskPayrollProblem('a clock-out could not clear the payroll approval', {
      sessionId: data.id,
      workDate: clockOutWorkDate,
      effect: 'The approved payroll figures for that month are out of date. Re-approve payroll for that month.',
    });
  }

  revalidatePath('/timeclock');
  revalidatePath('/rota/timeclock');
  return { kind: 'done', session: data as OpenSessionSummary, at: nowUtc.toISOString() };
}

/** A scheduled shift row shape used when linking a session to it. */
export type LinkableShift = {
  id: string;
  start_time: string;
  end_time: string;
  shift_date: string;
  is_overnight: boolean | null;
};

/** How far a clock-in may be from a shift's start and still count as that shift. */
const LINK_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * The scheduled shift a clock-in belongs to: the employee's shift whose start is closest to the
 * clock-in, within 2 hours either side.
 *
 * Compared as real instants, and shifts on the London dates either side of the work date are
 * looked at too, so a clock-in just after midnight finds the late shift that started the evening
 * before, and one just before midnight finds a shift starting just after it. Each shift's start is
 * read in London time on its own date (resolveShiftWindowInstants), so the clock-change nights
 * are handled the same way payroll reads them.
 */
export function pickShiftForClockIn(shifts: LinkableShift[], clockInAt: Date): LinkableShift | null {
  let best: LinkableShift | null = null;
  let bestDiff = Infinity;
  for (const shift of shifts) {
    let startAt: Date;
    try {
      ({ startAt } = resolveShiftWindowInstants(
        shift.shift_date,
        shift.start_time,
        shift.end_time,
        shift.is_overnight === true,
        null,
        null,
      ));
    } catch {
      continue;
    }
    const diff = Math.abs(clockInAt.getTime() - startAt.getTime());
    if (diff < LINK_WINDOW_MS && diff < bestDiff) {
      bestDiff = diff;
      best = shift;
    }
  }
  return best;
}

/**
 * Looks up the scheduled shift for a clock-in (see pickShiftForClockIn). `ok: false` when the
 * lookup failed (logged at error level): not knowing the shifts is not the same as having none.
 */
export async function findShiftForClockIn(
  employeeId: string,
  workDate: string,
  clockInAt: Date,
  context: { sessionId?: string } = {},
): Promise<{ ok: true; shift: LinkableShift | null } | { ok: false }> {
  const supabase = createAdminClient();
  const fromDate = shiftIsoDate(workDate, -1) ?? workDate;
  const toDate = shiftIsoDate(workDate, 1) ?? workDate;

  const { data, error } = await supabase
    .from('rota_shifts')
    .select('id, start_time, end_time, shift_date, is_overnight')
    .eq('employee_id', employeeId)
    .gte('shift_date', fromDate)
    .lte('shift_date', toDate)
    .eq('status', 'scheduled');

  if (error) {
    reportWriteError(error, {
      table: 'rota_shifts',
      what: 'Finding the shift to link the session to',
      ids: { sessionId: context.sessionId ?? null, employeeId },
      note: 'the session was not linked to any shift',
    });
    return { ok: false };
  }

  return { ok: true, shift: pickShiftForClockIn((data ?? []) as unknown as LinkableShift[], clockInAt) };
}

/**
 * Links a new timeclock session to its scheduled shift (findShiftForClockIn), or marks it
 * unscheduled when there is none.
 *
 * Returns false when a shift may exist but the session was not linked to it (the shift lookup or
 * the link write failed, both logged at error level). With no link the session pays no shift
 * premium in payroll. True when it was linked, or there was genuinely no shift to link.
 */
async function linkSessionToShift(
  sessionId: string,
  employeeId: string,
  workDate: string,
  clockInAt: Date,
): Promise<boolean> {
  const found = await findShiftForClockIn(employeeId, workDate, clockInAt, { sessionId });
  if (!found.ok) return false;

  const supabase = createAdminClient();

  if (found.shift) {
    // Link only. We deliberately do NOT copy the shift's premium onto the
    // session: the session premium columns represent an EXPLICIT manager
    // override, and un-overridden sessions resolve their premium LIVE from the
    // linked shift (payroll/portal both do this via resolveSessionPremium).
    // Copying at clock-in caused stale premiums (shift edited later) and
    // inherited-promotion bugs (a shift premium looked like a manual override).
    return settleWrite(
      supabase
        .from('timeclock_sessions')
        .update({ linked_shift_id: found.shift.id })
        .eq('id', sessionId),
      { table: 'timeclock_sessions', what: 'Linking the session to its shift', ids: { sessionId, shiftId: found.shift.id } },
    );
  }

  await settleWrite(
    supabase
      .from('timeclock_sessions')
      .update({ is_unscheduled: true })
      .eq('id', sessionId),
    { table: 'timeclock_sessions', what: 'Marking the session as unscheduled', ids: { sessionId } },
  );
  return true;
}
