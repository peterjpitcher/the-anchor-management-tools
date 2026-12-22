'use server';

import { createAdminClient } from '@/lib/supabase/admin';
import {
  clearPayrollApprovalsForDate,
  payrollApprovalNotClearedWarning,
} from '@/lib/rota/payroll-approval-invalidation';
import { getCurrentUser } from '@/lib/supabase/current-user';
import { toZonedTime, formatInTimeZone } from 'date-fns-tz';
import { revalidatePath } from 'next/cache';
import { logAuditEvent } from '@/app/actions/audit';
import { checkUserPermission } from '@/app/actions/rbac';
import { normalizeTimeclockPin, phoneLastFourMatchesPin, verifyTimeclockPin } from '@/lib/timeclock/pin';
import { isPinEntryLocked, PIN_LOCKED_MESSAGE, recordWrongPin } from '@/lib/timeclock/pin-attempts';
import { loadOpenSessions, type OpenSessionWithName } from '@/lib/timeclock/open-sessions';
import { hasPremium } from '@/lib/rota/pay-calculator';
import { isValidIsoDate } from '@/lib/dateUtils';
import {
  keepStoredTimeWhenUnchanged,
  londonWallClockToInstant,
  resolveClockOutInstant,
} from '@/lib/timeclock/session-times';
// Timeclock names are shown on the kiosk and the manager review screen, never on
// payroll or contract paperwork, so they use the preferred (display) name.
import { displayName } from '@/lib/employees/display-name';
import {
  findShiftForClockIn,
  performClockIn,
  performClockOut,
  type ClockIdentity,
  type ClockOutcome,
  type LinkableShift,
} from '@/lib/timeclock/clock-core';

const TIMEZONE = 'Europe/London';
const MANAGER_IPAD_EMAIL = 'manager@the-anchor.pub';

/**
 * PostgREST returns `numeric` columns as STRINGS ("1.50"), which breaks strict
 * equality checks (=== 1.5) downstream. Coerce a premium multiplier/override to
 * a finite number, or null when absent/blank/NaN.
 */
function coercePremiumNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

async function canManageTimeclock(options?: { allowPayrollApprove?: boolean }): Promise<boolean> {
  const canEdit = await checkUserPermission('timeclock', 'edit');
  if (canEdit) return true;
  if (options?.allowPayrollApprove) {
    return checkUserPermission('payroll', 'approve');
  }
  return false;
}

async function canUseAuthenticatedTimeclock(): Promise<boolean> {
  const [canClock, canEdit] = await Promise.all([
    checkUserPermission('timeclock', 'clock'),
    checkUserPermission('timeclock', 'edit'),
  ]);
  if (canClock || canEdit) {
    return true;
  }

  return canUseManagerFohKioskTimeclock();
}

async function canUseManagerFohKioskTimeclock(): Promise<boolean> {
  const { user } = await getCurrentUser();

  if (!user?.id || user.email?.toLowerCase() !== MANAGER_IPAD_EMAIL) {
    return false;
  }

  return checkUserPermission('table_bookings', 'view', user.id);
}

/** Shown for any wrong PIN, whoever is chosen: it says nothing about the employee's record. */
const WRONG_PIN_MESSAGE = 'That PIN is not right. Try again, or ask a manager.';

async function verifyClockIdentity(
  employeeId: string,
  employee: {
    timeclock_pin_hash?: string | null;
    mobile_number?: string | null;
    phone_number?: string | null;
  },
  pin?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const normalizedPin = normalizeTimeclockPin(pin);

  if (normalizedPin) {
    if (await isPinEntryLocked(employeeId)) {
      return { ok: false, error: PIN_LOCKED_MESSAGE };
    }

    // No PIN set: the last four digits of the employee's phone still work, by owner decision
    // (22 Dec 2026), until every member of staff has a PIN. Wrong guesses count towards the same
    // lockout as a set PIN.
    const matches = employee.timeclock_pin_hash
      ? verifyTimeclockPin(normalizedPin, employee.timeclock_pin_hash)
      : phoneLastFourMatchesPin(normalizedPin, employee.mobile_number, employee.phone_number);

    if (matches) {
      return { ok: true };
    }

    await recordWrongPin(employeeId);
    return { ok: false, error: WRONG_PIN_MESSAGE };
  }

  if (await canUseAuthenticatedTimeclock()) {
    return { ok: true };
  }

  return { ok: false, error: 'Enter your timeclock PIN.' };
}

export type TimeclockSession = {
  id: string;
  employee_id: string;
  work_date: string;
  clock_in_at: string;
  clock_out_at: string | null;
  linked_shift_id: string | null;
  is_unscheduled: boolean;
  is_auto_close: boolean;
  auto_close_reason: string | null;
  is_reviewed: boolean;
  notes: string | null;
  manager_note: string | null;
  // Premium hourly rate (time-and-a-half / double-time / bespoke). NULL multiplier
  // AND NULL override => no premium (×1.0). rate_override wins over rate_multiplier.
  // NULL window (start/end) with a premium set => premium applies to the whole session.
  // Window is stored as timestamptz so overlap across midnight is unambiguous.
  rate_multiplier: number | null;
  rate_override: number | null;
  premium_reason: string | null;
  premium_start_at: string | null;
  premium_end_at: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * The five session premium fields a manager may set/override on a timeclock
 * entry. Passed as camelCase and mapped to snake_case columns on write.
 *
 * Semantics: NULL multiplier AND NULL override => clear any premium (×1.0).
 * rateOverride wins over rateMultiplier. NULL window (start/end) with a premium
 * set => whole session. Window values are ISO timestamptz strings.
 */
export type SessionPremiumInput = {
  rateMultiplier: number | null;
  rateOverride: number | null;
  premiumReason: string | null;
  premiumStartAt: string | null;
  premiumEndAt: string | null;
};

// Columns selected for a timeclock session row, including premium fields.
const SESSION_COLUMNS =
  'id, employee_id, work_date, clock_in_at, clock_out_at, linked_shift_id, ' +
  'is_unscheduled, is_auto_close, auto_close_reason, is_reviewed, notes, ' +
  'manager_note, rate_multiplier, rate_override, premium_reason, ' +
  'premium_start_at, premium_end_at, created_at, updated_at';

/**
 * What the public kiosk and the "who is on shift" displays are allowed to see.
 *
 * /timeclock is an unauthenticated route, so anything clockIn, clockOut or
 * getOpenSessions returns is serialised into a response the browser on a shared
 * iPad receives, whether or not the component renders it. A full session row
 * carries manager_note and the premium pay fields (rate_multiplier,
 * rate_override, premium_reason and its window), which are manager-only, so
 * those are never selected on these three paths.
 *
 * Nothing on the kiosk, the FOH clock widget or the checklist attribution list
 * reads more than these three columns. Widen this only with a column that is
 * safe to hand to whoever is standing at the kiosk.
 *
 * The authenticated manager screens keep using SESSION_COLUMNS above.
 */
export type OpenSessionSummary = {
  id: string;
  employee_id: string;
  clock_in_at: string;
};

// The column list itself lives with the reader, in src/lib/timeclock/open-sessions.ts.

// ---------------------------------------------------------------------------
// Clock in and clock out
// The work is done by performClockIn and performClockOut in src/lib/timeclock/clock-core.ts,
// shared with the till. Here the kiosk proves who is clocking (PIN, or a signed-in user allowed
// to clock people) and gets back exactly the answers it always has.
// Uses the service-role (admin) client: the public kiosk has no auth session.
// ---------------------------------------------------------------------------

function kioskIdentity(employeeId: string, pin?: string): ClockIdentity {
  return { kind: 'verify', verify: (employee) => verifyClockIdentity(employeeId, employee, pin) };
}

function toKioskResult(
  outcome: ClockOutcome,
): { success: true; data: OpenSessionSummary } | { success: false; error: string } {
  if (outcome.kind === 'done') return { success: true, data: outcome.session };
  return { success: false, error: outcome.message };
}

export async function clockIn(employeeId: string, pin?: string): Promise<
  { success: true; data: OpenSessionSummary } | { success: false; error: string }
> {
  return toKioskResult(await performClockIn(employeeId, kioskIdentity(employeeId, pin)));
}

export async function clockOut(employeeId: string, pin?: string): Promise<
  { success: true; data: OpenSessionSummary } | { success: false; error: string }
> {
  return toKioskResult(await performClockOut(employeeId, kioskIdentity(employeeId, pin)));
}

// ---------------------------------------------------------------------------
// Get currently clocked-in sessions (for the FOH display)
// ---------------------------------------------------------------------------

/**
 * Who is clocked in now, for the signed-in front-of-house screens and checklists. Needs a signed-in
 * user: as a server action it is callable from any browser. The public kiosk page reads the same
 * list on the server through loadOpenSessions, so nothing about it crosses to a signed-out caller.
 */
export async function getOpenSessions(): Promise<
  { success: true; data: OpenSessionWithName[] } | { success: false; error: string }
> {
  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Unauthorized' };
  return loadOpenSessions();
}

/**
 * Clamp a premium window (timestamptz instants) to a session's worked interval.
 * A NULL bound stays NULL (open-ended: start=NULL means "from clock-in",
 * end=NULL means "to clock-out"), so a whole-session premium (both NULL) is
 * preserved. When clockOut is not yet known, the end bound is left unclamped.
 */
function clampPremiumWindow(
  premiumStartAt: Date | null,
  premiumEndAt: Date | null,
  clockInAt: Date,
  clockOutAt: Date | null,
): { startAt: string | null; endAt: string | null } {
  const inMs = clockInAt.getTime();
  const outMs = clockOutAt ? clockOutAt.getTime() : null;

  let startAt: string | null = null;
  if (premiumStartAt) {
    let ms = Math.max(premiumStartAt.getTime(), inMs);
    if (outMs != null) ms = Math.min(ms, outMs);
    startAt = new Date(ms).toISOString();
  }

  let endAt: string | null = null;
  if (premiumEndAt) {
    let ms = Math.max(premiumEndAt.getTime(), inMs);
    if (outMs != null) ms = Math.min(ms, outMs);
    endAt = new Date(ms).toISOString();
  }

  return { startAt, endAt };
}

// ---------------------------------------------------------------------------
// Get timeclock sessions for a date range (manager review)
// ---------------------------------------------------------------------------

export type TimeclockSessionWithEmployee = TimeclockSession & {
  employee_name: string;
  clock_in_local: string;      // HH:MM Europe/London
  clock_out_local: string | null;
  planned_start: string | null; // HH:MM from linked rota_shift
  planned_end: string | null;   // HH:MM from linked rota_shift
  // Premium as scheduled on the linked shift, so the manager review UI can offer
  // the shift default and show whether the session already differs from it.
  shift_rate_multiplier: number | null;
  shift_rate_override: number | null;
  shift_premium_reason: string | null;
  shift_premium_start_time: string | null; // HH:MM local, NULL = whole shift
  shift_premium_end_time: string | null;   // HH:MM local, NULL = whole shift
  premium_start_local: string | null;      // HH:MM Europe/London, NULL = whole session
  premium_end_local: string | null;        // HH:MM Europe/London, NULL = whole session
};

export async function getTimeclockSessionsForWeek(
  weekStart: string,
  weekEnd: string,
): Promise<{ success: true; data: TimeclockSessionWithEmployee[] } | { success: false; error: string }> {
  const canView = await checkUserPermission('timeclock', 'view');
  if (!canView) return { success: false, error: 'Permission denied' };

  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from('timeclock_sessions')
    .select(`
      ${SESSION_COLUMNS},
      employees!timeclock_sessions_employee_id_fkey(first_name, last_name, preferred_name),
      rota_shifts!linked_shift_id(start_time, end_time, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time)
    `)
    .gte('work_date', weekStart)
    .lte('work_date', weekEnd)
    .order('work_date')
    .order('clock_in_at');

  if (error) return { success: false, error: error.message };

  const result = (data ?? []).map((row: Record<string, unknown>) => {
    const emp = row.employees as {
      first_name: string | null;
      last_name: string | null;
      preferred_name: string | null;
    } | null;
    const shift = row.rota_shifts as {
      start_time: string;
      end_time: string;
      rate_multiplier: number | null;
      rate_override: number | null;
      premium_reason: string | null;
      premium_start_time: string | null;
      premium_end_time: string | null;
    } | null;
    const clockIn = new Date(row.clock_in_at as string);
    const clockOut = row.clock_out_at ? new Date(row.clock_out_at as string) : null;
    const premiumStart = row.premium_start_at ? new Date(row.premium_start_at as string) : null;
    const premiumEnd = row.premium_end_at ? new Date(row.premium_end_at as string) : null;

    const fmt = (d: Date) => formatInTimeZone(d, TIMEZONE, 'HH:mm');

    return {
      ...(row as TimeclockSession),
      // PostgREST returns `numeric` columns as STRINGS. Coerce every premium
      // multiplier/override to a real number so the UI's `=== 1.5 / === 2`
      // choice detection doesn't silently fall through to 'none' and wipe it.
      rate_multiplier: coercePremiumNumber(row.rate_multiplier),
      rate_override: coercePremiumNumber(row.rate_override),
      employee_name: displayName(emp ?? {}, 'Unknown'),
      clock_in_local: fmt(clockIn),
      clock_out_local: clockOut ? fmt(clockOut) : null,
      planned_start: shift?.start_time?.slice(0, 5) ?? null,
      planned_end: shift?.end_time?.slice(0, 5) ?? null,
      shift_rate_multiplier: coercePremiumNumber(shift?.rate_multiplier),
      shift_rate_override: coercePremiumNumber(shift?.rate_override),
      shift_premium_reason: shift?.premium_reason ?? null,
      shift_premium_start_time: shift?.premium_start_time ? shift.premium_start_time.slice(0, 5) : null,
      shift_premium_end_time: shift?.premium_end_time ? shift.premium_end_time.slice(0, 5) : null,
      premium_start_local: premiumStart ? fmt(premiumStart) : null,
      premium_end_local: premiumEnd ? fmt(premiumEnd) : null,
    };
  });

  return { success: true, data: result as TimeclockSessionWithEmployee[] };
}

// ---------------------------------------------------------------------------
// Manual entry helpers
// ---------------------------------------------------------------------------

/** The signed-in manager, for the audit trail. Never blocks the write it describes. */
async function auditActor(): Promise<{ user_id?: string; user_email?: string }> {
  try {
    const { user } = await getCurrentUser();
    if (!user?.id) return {};
    return { user_id: user.id, ...(user.email ? { user_email: user.email } : {}) };
  } catch {
    return {};
  }
}

const OVERLAP_COLUMNS = 'id, clock_in_at, clock_out_at';

/**
 * Another session for the same person whose worked time overlaps [start, end). An open session
 * (no clock-out) runs on to now and beyond, so it overlaps anything that ends after it began; a
 * new entry with no clock-out overlaps anything still open or ending after its start.
 */
async function findOverlappingSession(
  supabase: ReturnType<typeof createAdminClient>,
  employeeId: string,
  start: Date,
  end: Date | null,
  excludeSessionId?: string,
): Promise<
  | { ok: true; overlap: { id: string; clock_in_at: string; clock_out_at: string | null } | null }
  | { ok: false }
> {
  let query = supabase
    .from('timeclock_sessions')
    .select(OVERLAP_COLUMNS)
    .eq('employee_id', employeeId)
    .or(`clock_out_at.is.null,clock_out_at.gt.${start.toISOString()}`);
  if (end) query = query.lt('clock_in_at', end.toISOString());
  if (excludeSessionId) query = query.neq('id', excludeSessionId);

  const { data, error } = await query.order('clock_in_at').limit(1);
  if (error) {
    console.error('[timeclock] Overlap check failed:', error.code, error.message);
    return { ok: false };
  }
  const rows = (data ?? []) as unknown as { id: string; clock_in_at: string; clock_out_at: string | null }[];
  return { ok: true, overlap: rows[0] ?? null };
}

function overlapMessage(overlap: { clock_in_at: string; clock_out_at: string | null }): string {
  const day = formatInTimeZone(new Date(overlap.clock_in_at), TIMEZONE, 'EEE d MMM');
  const from = formatInTimeZone(new Date(overlap.clock_in_at), TIMEZONE, 'HH:mm');
  const span = overlap.clock_out_at
    ? `${from} to ${formatInTimeZone(new Date(overlap.clock_out_at), TIMEZONE, 'HH:mm')}`
    : `${from}, still clocked in`;
  return `These times overlap another session for this person (${day}, ${span}). Change the times or edit that session instead.`;
}

const OVERLAP_CHECK_FAILED = 'Could not check this person\'s other sessions. Nothing was saved; please try again.';
const SECOND_OPEN_SESSION = 'This person already has a session with no clock-out. Add a clock-out time, or close that session first.';

function sameInstant(a: Date | null, storedIso: string | null | undefined): boolean {
  if (!a) return !storedIso;
  if (!storedIso) return false;
  return a.getTime() === new Date(storedIso).getTime();
}

// ---------------------------------------------------------------------------
// Create a timeclock session manually (manager adding missed clock-in)
// ---------------------------------------------------------------------------

export async function createTimeclockSession(
  employeeId: string,
  workDate: string,            // YYYY-MM-DD
  clockInTime: string,         // HH:MM local
  clockOutTime: string | null, // HH:MM local or null
  notes?: string | null,
  options?: { allowPayrollApprove?: boolean; premium?: SessionPremiumInput | null },
): Promise<{ success: true; data: TimeclockSessionWithEmployee; warning?: string } | { success: false; error: string }> {
  const canManage = await canManageTimeclock(options);
  if (!canManage) return { success: false, error: 'Permission denied' };

  if (!/^\d{2}:\d{2}$/.test(clockInTime)) {
    return { success: false, error: 'Invalid clock-in time' };
  }
  if (clockOutTime !== null && !/^\d{2}:\d{2}$/.test(clockOutTime)) {
    return { success: false, error: 'Invalid clock-out time' };
  }
  if (!isValidIsoDate(workDate)) {
    return { success: false, error: 'Invalid work date' };
  }

  // London wall-clock times on the work date. A clock-out not after the clock-in is an
  // overnight shift and lands on the next London calendar date (see session-times.ts for why
  // that is never "plus 24 hours", and how the clock-change hours are read).
  const clockInUtc = londonWallClockToInstant(workDate, clockInTime);
  if (!clockInUtc) return { success: false, error: 'Invalid clock-in time' };
  const clockOutUtc = clockOutTime ? resolveClockOutInstant(workDate, clockOutTime, clockInUtc) : null;
  if (clockOutTime && !clockOutUtc) return { success: false, error: 'Invalid clock-out time' };

  const premiumValidation = validateSessionPremium(options?.premium);
  if (!premiumValidation.ok) return { success: false, error: premiumValidation.error };

  // Persist premium clamped to the new worked interval when the caller supplies it.
  const premiumColumns = options?.premium
    ? normalizeSessionPremiumColumns(options.premium, clockInUtc, clockOutUtc)
    : {};

  const supabase = createAdminClient();

  // One person cannot be in two places: refuse an entry that overlaps one they already have.
  const overlapCheck = await findOverlappingSession(supabase, employeeId, clockInUtc, clockOutUtc);
  if (!overlapCheck.ok) return { success: false, error: OVERLAP_CHECK_FAILED };
  if (overlapCheck.overlap) return { success: false, error: overlapMessage(overlapCheck.overlap) };

  // Linked to its rota shift the same way a kiosk clock-in is (clock-core findShiftForClockIn),
  // so payroll pays it against the shift. When the lookup fails the entry is saved unlinked, as
  // before, and the failure is logged at error level.
  const shiftLookup = await findShiftForClockIn(employeeId, workDate, clockInUtc);
  const linkedShift: LinkableShift | null = shiftLookup.ok ? shiftLookup.shift : null;
  const linkColumns = shiftLookup.ok
    ? { linked_shift_id: linkedShift?.id ?? null, is_unscheduled: !linkedShift }
    : {};

  const { data, error } = await supabase
    .from('timeclock_sessions')
    .insert({
      employee_id: employeeId,
      work_date: workDate,
      clock_in_at: clockInUtc.toISOString(),
      clock_out_at: clockOutUtc?.toISOString() ?? null,
      is_reviewed: false,
      notes: notes ?? null,
      ...linkColumns,
      ...premiumColumns,
    })
    .select(`${SESSION_COLUMNS}, employees!timeclock_sessions_employee_id_fkey(first_name, last_name, preferred_name)`)
    .single();

  if (error) {
    // The unique index on open sessions: a race with the check above, or a kiosk clock-in.
    if (error.code === '23505') return { success: false, error: SECOND_OPEN_SESSION };
    return { success: false, error: error.message };
  }

  const row = data as Record<string, unknown>;
  const emp = row.employees as {
    first_name: string | null;
    last_name: string | null;
    preferred_name: string | null;
  } | null;
  const fmt = (d: Date) => formatInTimeZone(d, TIMEZONE, 'HH:mm');
  const premiumStart = row.premium_start_at ? new Date(row.premium_start_at as string) : null;
  const premiumEnd = row.premium_end_at ? new Date(row.premium_end_at as string) : null;

  const session: TimeclockSessionWithEmployee = {
    ...(row as TimeclockSession),
    // Coerce PostgREST numeric strings back to numbers (see coercePremiumNumber).
    rate_multiplier: coercePremiumNumber(row.rate_multiplier),
    rate_override: coercePremiumNumber(row.rate_override),
    employee_name: displayName(emp ?? {}, 'Unknown'),
    clock_in_local: fmt(clockInUtc),
    clock_out_local: clockOutUtc ? fmt(clockOutUtc) : null,
    planned_start: linkedShift?.start_time?.slice(0, 5) ?? null,
    planned_end: linkedShift?.end_time?.slice(0, 5) ?? null,
    shift_rate_multiplier: null,
    shift_rate_override: null,
    shift_premium_reason: null,
    shift_premium_start_time: null,
    shift_premium_end_time: null,
    premium_start_local: premiumStart ? fmt(premiumStart) : null,
    premium_end_local: premiumEnd ? fmt(premiumEnd) : null,
  };

  void logAuditEvent({
    ...(await auditActor()),
    operation_type: 'create',
    resource_type: 'timeclock_session',
    resource_id: data.id,
    operation_status: 'success',
    new_values: {
      employee_id: employeeId,
      work_date: workDate,
      clock_in_at: clockInUtc.toISOString(),
      clock_out_at: clockOutUtc?.toISOString() ?? null,
      linked_shift_id: linkedShift?.id ?? null,
    },
    additional_info: {
      employee_id: employeeId,
      work_date: workDate,
      manual: true,
      ...(options?.premium ? { premium: premiumColumns } : {}),
    },
  });

  // Saved either way; a manager is warned when the payroll approval could not be cleared.
  const approvalsCleared = await clearPayrollApprovalsForDate(supabase, workDate, { sessionId: data.id });

  revalidatePath('/rota/timeclock');
  if (!approvalsCleared) {
    return { success: true, data: session, warning: payrollApprovalNotClearedWarning('The clock times were saved', workDate) };
  }
  return { success: true, data: session };
}

// ---------------------------------------------------------------------------
// Update a timeclock session (manager correction)
// Times are supplied as HH:MM in Europe/London local time for the work_date.
// Omit `notes` to leave the stored notes as they are; pass null to clear them.
// ---------------------------------------------------------------------------

export async function updateTimeclockSession(
  sessionId: string,
  workDate: string,
  clockInTime: string,        // HH:MM local
  clockOutTime: string | null, // HH:MM local or null
  notes?: string | null,
  options?: { allowPayrollApprove?: boolean; premium?: SessionPremiumInput | null },
): Promise<{ success: true; data: TimeclockSession; warning?: string } | { success: false; error: string }> {
  const canManage = await canManageTimeclock(options);
  if (!canManage) return { success: false, error: 'Permission denied' };

  if (!/^\d{2}:\d{2}$/.test(clockInTime)) {
    return { success: false, error: 'Invalid clock-in time' };
  }
  if (clockOutTime !== null && !/^\d{2}:\d{2}$/.test(clockOutTime)) {
    return { success: false, error: 'Invalid clock-out time' };
  }
  if (!isValidIsoDate(workDate)) {
    return { success: false, error: 'Invalid work date' };
  }

  // Checked before any database work; the clock-out is placed against the final clock-in below.
  const typedClockIn = londonWallClockToInstant(workDate, clockInTime);
  if (!typedClockIn) return { success: false, error: 'Invalid clock-in time' };
  if (clockOutTime !== null && !londonWallClockToInstant(workDate, clockOutTime)) {
    return { success: false, error: 'Invalid clock-out time' };
  }

  const premiumValidation = validateSessionPremium(options?.premium);
  if (!premiumValidation.ok) return { success: false, error: premiumValidation.error };

  const supabase = createAdminClient();

  // Read the current row: its times, so a time the manager did not change keeps exactly what
  // was stored, and its premium, so we can PRESERVE it across a pure time/notes edit and
  // re-clamp its stored window to the (possibly moved) worked interval.
  const { data: existing, error: existingError } = await supabase
    .from('timeclock_sessions')
    .select('employee_id, clock_in_at, clock_out_at, is_reviewed, rate_multiplier, rate_override, premium_reason, premium_start_at, premium_end_at')
    .eq('id', sessionId)
    .single();
  if (!existing) {
    if (existingError && existingError.code !== 'PGRST116') {
      return { success: false, error: 'Could not load the session. Please try again.' };
    }
    return { success: false, error: 'Session not found' };
  }

  // The edit forms send both times back as HH:mm on every save, and HH:mm cannot say which
  // 01:30 it means on the night the clocks go back, so an unchanged time keeps its instant.
  // A clock-out not after the clock-in is an overnight shift on the next London date.
  const clockInUtc = keepStoredTimeWhenUnchanged(typedClockIn, existing?.clock_in_at);
  const typedClockOut = clockOutTime ? resolveClockOutInstant(workDate, clockOutTime, clockInUtc) : null;
  if (clockOutTime && !typedClockOut) return { success: false, error: 'Invalid clock-out time' };
  const keptClockOut = typedClockOut ? keepStoredTimeWhenUnchanged(typedClockOut, existing?.clock_out_at) : null;
  // A stored clock-out is only kept while it is still after the (possibly new) clock-in.
  const clockOutUtc = keptClockOut && keptClockOut > clockInUtc ? keptClockOut : typedClockOut;

  const oldPremium = {
    rate_multiplier: existing?.rate_multiplier ?? null,
    rate_override: existing?.rate_override ?? null,
    premium_reason: existing?.premium_reason ?? null,
    premium_start_at: existing?.premium_start_at ?? null,
    premium_end_at: existing?.premium_end_at ?? null,
  };

  // Premium is only changed when explicitly provided by the caller. On a
  // times/notes-only edit we keep whatever premium is already on the session,
  // re-clamping its window to the new interval so a time move doesn't leave the
  // premium window outside the worked hours.
  const premiumColumns = options?.premium
    ? normalizeSessionPremiumColumns(options.premium, clockInUtc, clockOutUtc)
    : reclampExistingPremiumColumns(oldPremium, clockInUtc, clockOutUtc);

  const clockInChanged = !sameInstant(clockInUtc, existing.clock_in_at);
  const clockOutChanged = !sameInstant(clockOutUtc, existing.clock_out_at);
  const timesChanged = clockInChanged || clockOutChanged;

  if (timesChanged) {
    const overlapCheck = await findOverlappingSession(
      supabase,
      existing.employee_id as string,
      clockInUtc,
      clockOutUtc,
      sessionId,
    );
    if (!overlapCheck.ok) return { success: false, error: OVERLAP_CHECK_FAILED };
    if (overlapCheck.overlap) return { success: false, error: overlapMessage(overlapCheck.overlap) };
  }

  // A moved clock-in may now belong to a different shift (or none): link it again the way a
  // kiosk clock-in is linked. A failed lookup keeps the link it had.
  let linkColumns: { linked_shift_id: string | null; is_unscheduled: boolean } | Record<string, never> = {};
  if (clockInChanged) {
    const shiftLookup = await findShiftForClockIn(existing.employee_id as string, workDate, clockInUtc, { sessionId });
    if (shiftLookup.ok) {
      linkColumns = { linked_shift_id: shiftLookup.shift?.id ?? null, is_unscheduled: !shiftLookup.shift };
    }
  }

  const { data, error } = await supabase
    .from('timeclock_sessions')
    .update({
      clock_in_at: clockInUtc.toISOString(),
      clock_out_at: clockOutUtc?.toISOString() ?? null,
      // A clock-out the manager actually changed is theirs, not the nightly auto-close's. A save
      // that leaves the auto-closed time as it was keeps the flag, so payroll still shows it.
      ...(clockOutChanged ? { is_auto_close: false, auto_close_reason: null } : {}),
      // Times that were checked and have now changed need checking again.
      ...(timesChanged && existing.is_reviewed ? { is_reviewed: false, reviewed_at: null, reviewed_by: null } : {}),
      ...linkColumns,
      // Notes are only written when the caller sends them. The payroll screen edits times
      // alone and passes none, so leaving them out keeps what is stored; an explicit null
      // (the timeclock form with its notes field emptied) still clears them.
      ...(notes !== undefined ? { notes } : {}),
      ...premiumColumns,
    })
    .eq('id', sessionId)
    .select(SESSION_COLUMNS)
    .single();

  if (error) {
    if (error.code === '23505') return { success: false, error: SECOND_OPEN_SESSION };
    return { success: false, error: error.message };
  }

  void logAuditEvent({
    ...(await auditActor()),
    operation_type: 'update',
    resource_type: 'timeclock_session',
    resource_id: sessionId,
    operation_status: 'success',
    old_values: {
      clock_in_at: existing.clock_in_at,
      clock_out_at: existing.clock_out_at,
    },
    new_values: {
      clock_in_at: clockInUtc.toISOString(),
      clock_out_at: clockOutUtc?.toISOString() ?? null,
      ...('linked_shift_id' in linkColumns ? { linked_shift_id: linkColumns.linked_shift_id } : {}),
    },
    additional_info: {
      work_date: workDate,
      ...(timesChanged && existing.is_reviewed ? { review_cleared: true } : {}),
      ...(options?.premium
        ? { premium_old: oldPremium, premium_new: premiumColumns }
        : {}),
    },
  });

  // Saved either way; a manager is warned when the payroll approval could not be cleared.
  const approvalsCleared = await clearPayrollApprovalsForDate(supabase, workDate, { sessionId });

  revalidatePath('/rota/timeclock');
  if (!approvalsCleared) {
    return {
      success: true,
      data: data as unknown as TimeclockSession,
      warning: payrollApprovalNotClearedWarning('The clock times were saved', workDate),
    };
  }
  return { success: true, data: data as unknown as TimeclockSession };
}

// ---------------------------------------------------------------------------
// Premium helpers (session write path)
// ---------------------------------------------------------------------------

/** A £/hr override is capped so a fat-fingered rate can't slip past. */
const RATE_OVERRIDE_MAX = 100;
/** Free-text reason length cap (mirrors the sensible bound on the shift path). */
const PREMIUM_REASON_MAX = 200;

/**
 * Validate a caller-supplied session premium. Mirrors the DB CHECK constraints
 * so a bad value is rejected with a clear message before hitting the database.
 * Numeric fields may arrive as PostgREST strings, so coerce before comparing.
 */
function validateSessionPremium(
  premium: SessionPremiumInput | null | undefined,
): { ok: true } | { ok: false; error: string } {
  if (!premium) return { ok: true };

  const rateMultiplier = premium.rateMultiplier == null ? null : Number(premium.rateMultiplier);
  const rateOverride = premium.rateOverride == null ? null : Number(premium.rateOverride);

  if (rateMultiplier != null && (Number.isNaN(rateMultiplier) || rateMultiplier < 1 || rateMultiplier > 3)) {
    return { ok: false, error: 'Rate multiplier must be between 1.0 and 3.0' };
  }
  if (rateOverride != null && (Number.isNaN(rateOverride) || rateOverride <= 0 || rateOverride > RATE_OVERRIDE_MAX)) {
    return { ok: false, error: `Rate override must be greater than £0 and at most £${RATE_OVERRIDE_MAX.toFixed(2)}/hr` };
  }

  // A window with both bounds must run forwards. NULL bounds are open-ended
  // (start=NULL from clock-in, end=NULL to clock-out) so they never reverse.
  if (premium.premiumStartAt && premium.premiumEndAt) {
    const startMs = new Date(premium.premiumStartAt).getTime();
    const endMs = new Date(premium.premiumEndAt).getTime();
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      return { ok: false, error: 'Premium time window is invalid' };
    }
    if (endMs <= startMs) {
      return { ok: false, error: 'The premium end time must be after the premium start time' };
    }
  }

  return { ok: true };
}

/**
 * Convert a caller-supplied premium into the DB columns to write, clamping the
 * window to the worked interval. When neither multiplier nor override is set the
 * premium is cleared entirely (all five columns NULL => ×1.0).
 */
function normalizeSessionPremiumColumns(
  premium: SessionPremiumInput,
  clockInUtc: Date,
  clockOutUtc: Date | null,
): {
  rate_multiplier: number | null;
  rate_override: number | null;
  premium_reason: string | null;
  premium_start_at: string | null;
  premium_end_at: string | null;
} {
  if (!hasPremium({ rateMultiplier: premium.rateMultiplier, rateOverride: premium.rateOverride })) {
    return {
      rate_multiplier: null,
      rate_override: null,
      premium_reason: null,
      premium_start_at: null,
      premium_end_at: null,
    };
  }

  const startAt = premium.premiumStartAt ? new Date(premium.premiumStartAt) : null;
  const endAt = premium.premiumEndAt ? new Date(premium.premiumEndAt) : null;
  const clamped = clampPremiumWindow(startAt, endAt, clockInUtc, clockOutUtc);

  const trimmedReason = premium.premiumReason?.trim() || null;

  return {
    // Coerce in case the caller passed a PostgREST string ("1.50").
    rate_multiplier: premium.rateMultiplier == null ? null : Number(premium.rateMultiplier),
    rate_override: premium.rateOverride == null ? null : Number(premium.rateOverride),
    premium_reason: trimmedReason ? trimmedReason.slice(0, PREMIUM_REASON_MAX) : null,
    premium_start_at: clamped.startAt,
    premium_end_at: clamped.endAt,
  };
}

/**
 * Re-clamp a session's already-stored premium window to a (possibly moved)
 * worked interval, preserving the rate/reason untouched. Used on times-only
 * edits so a clock-time move keeps the premium window inside the worked hours.
 */
function reclampExistingPremiumColumns(
  existing: {
    rate_multiplier: number | null;
    rate_override: number | null;
    premium_reason: string | null;
    premium_start_at: string | null;
    premium_end_at: string | null;
  },
  clockInUtc: Date,
  clockOutUtc: Date | null,
): {
  premium_start_at: string | null;
  premium_end_at: string | null;
} {
  // No premium on the session: nothing to re-clamp (leave columns as-is).
  if (!hasPremium({ rateMultiplier: existing.rate_multiplier, rateOverride: existing.rate_override })) {
    return { premium_start_at: null, premium_end_at: null };
  }

  const startAt = existing.premium_start_at ? new Date(existing.premium_start_at) : null;
  const endAt = existing.premium_end_at ? new Date(existing.premium_end_at) : null;
  const clamped = clampPremiumWindow(startAt, endAt, clockInUtc, clockOutUtc);
  return { premium_start_at: clamped.startAt, premium_end_at: clamped.endAt };
}

// ---------------------------------------------------------------------------
// Approve a timeclock session (manager sign-off)
// ---------------------------------------------------------------------------

export async function approveTimeclockSession(
  sessionId: string,
  options?: { allowPayrollApprove?: boolean },
): Promise<{ success: true } | { success: false; error: string }> {
  const canManage = await canManageTimeclock(options);
  if (!canManage) return { success: false, error: 'Permission denied' };

  const supabase = createAdminClient();

  const actor = await auditActor();

  // Approving is the manager agreeing these clock times, so they are what gets paid,
  // including any time before the rota start or after the rota end. A clock-in that is
  // still open has no finish time to agree, so it cannot be approved: otherwise whatever
  // clock-out came later would be paid without anyone checking it.
  const { data: approved, error } = await supabase
    .from('timeclock_sessions')
    .update({
      is_reviewed: true,
      pay_outside_rota: true,
      reviewed_at: new Date().toISOString(),
      reviewed_by: actor.user_id ?? null,
    })
    .eq('id', sessionId)
    .not('clock_out_at', 'is', null)
    .select('id');

  if (error) return { success: false, error: error.message };
  if (!approved || approved.length === 0) {
    return { success: false, error: 'This clock-in has no clock-out yet. Add the clock-out time, then approve it.' };
  }

  void logAuditEvent({
    ...actor,
    operation_type: 'approve',
    resource_type: 'timeclock_session',
    resource_id: sessionId,
    operation_status: 'success',
  });

  revalidatePath('/rota/timeclock');
  return { success: true };
}

// ---------------------------------------------------------------------------
// Delete a timeclock session (manager only)
// ---------------------------------------------------------------------------

export async function deleteTimeclockSession(
  sessionId: string,
  options?: { allowPayrollApprove?: boolean },
): Promise<{ success: true; warning?: string } | { success: false; error: string }> {
  const canManage = await canManageTimeclock(options);
  if (!canManage) return { success: false, error: 'Permission denied' };

  const supabase = createAdminClient();

  const { data: existing } = await supabase
    .from('timeclock_sessions')
    .select('employee_id, work_date, clock_in_at, clock_out_at, linked_shift_id, is_reviewed, notes')
    .eq('id', sessionId)
    .single();

  const { error } = await supabase
    .from('timeclock_sessions')
    .delete()
    .eq('id', sessionId);

  if (error) return { success: false, error: error.message };

  void logAuditEvent({
    ...(await auditActor()),
    operation_type: 'delete',
    resource_type: 'timeclock_session',
    resource_id: sessionId,
    operation_status: 'success',
    ...(existing ? { old_values: existing as Record<string, unknown> } : {}),
  });

  // Deleted either way; a manager is warned when the payroll approval could not be cleared.
  let warning: string | undefined;
  if (existing?.work_date) {
    const deletedWorkDate = existing.work_date as string;
    const approvalsCleared = await clearPayrollApprovalsForDate(supabase, deletedWorkDate, { sessionId });
    if (!approvalsCleared) {
      warning = payrollApprovalNotClearedWarning('The session was deleted', deletedWorkDate);
    }
  }

  revalidatePath('/rota/timeclock');
  return warning ? { success: true, warning } : { success: true };
}
