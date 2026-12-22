'use server';

import { after } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getCurrentUser } from '@/lib/supabase/current-user';
import { createAdminClient } from '@/lib/supabase/admin';
import { settleWrite } from '@/lib/supabase/settle-write';
import { getAppUrl } from '@/lib/env';
import { checkUserPermission } from '@/app/actions/rbac';
import { revalidatePath, revalidateTag } from 'next/cache';
import { z } from 'zod';
import { logAuditEvent } from '@/app/actions/audit';
import { sendRotaWeekEmails, sendRotaWeekChangeEmails, type DiffShiftRow } from '@/lib/rota/send-rota-emails';
import { loadRotaSettings } from '@/lib/rota/settings-loader';
import { sendEmail } from '@/lib/email/emailService';
import { formatDate, formatDateInLondon, parseLondonDateTimeLocal } from '@/lib/dateUtils';
import { hasPremium } from '@/lib/rota/pay-calculator';
import { clearPayrollApprovalsForDate, payrollApprovalNotClearedWarning } from '@/lib/rota/payroll-approval-invalidation';
import { isInsideAcceptanceCutoff, isInsideLatePublishGrace } from '@/lib/rota/acceptance-cutoff';
import { resolveRotaManagerEmail } from '@/lib/rota/manager-email';
import {
  buildOpenShiftRequestManagerEmailHtml,
  buildShiftRejectedManagerEmailHtml,
  type OpenShiftRequestDayContext,
  type PortalShiftEmailSummary,
} from '@/lib/rota/email-templates';
import { createOpenShiftApprovalToken } from '@/lib/rota/open-shift-request-token';
import {
  recordCouldntWorkReliabilityEvent,
  recordShiftReliabilityEvent,
} from '@/services/employee-reliability';
import {
  buildRotaSummary,
  dayOfWeekForIsoDate,
  resolveSalesTargets,
  type RotaCashupActualRow,
  type RotaDaySummaryTotal,
  type RotaRateContext,
  type RotaSummary,
  type RotaSummaryPayrollPeriod,
  type RotaSummaryShift,
} from '@/lib/rota/summary';
import { validateShiftRejectionReason } from '@/lib/rota/shift-rejection-validation';
import { settleRotaEmailLogWrite } from '@/lib/rota/email-log';
import { displayName } from '@/lib/employees/display-name';
import { isCurrentStaff, isPastLastWorkingDay } from '@/lib/employees/current-staff';
import { shiftAfterLastWorkingDayRefusal } from '@/lib/rota/last-working-day-guard';
import { shiftWithoutRightToWorkRefusal } from '@/lib/rota/right-to-work-guard';
import { loadRightToWorkVerdicts, loadRightToWorkVerdictsByIds } from '@/lib/employees/right-to-work-loader';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RotaWeek = {
  id: string;
  week_start: string;
  status: 'draft' | 'published';
  published_at: string | null;
  published_by: string | null;
  has_unpublished_changes: boolean;
  created_at: string;
  updated_at: string;
};

export type RotaShift = {
  id: string;
  week_id: string;
  employee_id: string | null;
  template_id: string | null;
  shift_date: string;
  start_time: string;
  end_time: string;
  unpaid_break_minutes: number;
  department: string;
  status: 'scheduled' | 'sick' | 'cancelled';
  sick_reason: string | null;
  notes: string | null;
  is_overnight: boolean;
  is_open_shift: boolean;
  name: string | null;
  reassigned_from_id: string | null;
  reassigned_at: string | null;
  reassigned_by: string | null;
  reassignment_reason: string | null;
  acceptance_status: ShiftAcceptanceStatus | null;
  acceptance_decided_at: string | null;
  acceptance_decided_by: string | null;
  acceptance_note: string | null;
  auto_accept_reason: string | null;
  auto_accept_warning_sent_at: string | null;
  rate_multiplier: number | null;
  rate_override: number | null;
  premium_reason: string | null;
  premium_start_time: string | null;
  premium_end_time: string | null;
  created_at: string;
  updated_at: string;
};

export type ShiftAcceptanceStatus = 'pending' | 'accepted' | 'rejected' | 'auto_accepted';

export type OpenShiftRequest = {
  id: string;
  shift_id: string;
  employee_id: string;
  note: string | null;
  status: 'pending' | 'approved' | 'declined' | 'cancelled';
  requested_at: string;
  decided_at: string | null;
  decided_by: string | null;
  manager_note: string | null;
  created_at: string;
  updated_at: string;
};

export type OpenShiftRequestSummary = {
  id: string;
  shift_id: string;
  employee_id: string;
  employee_name: string;
  note: string | null;
  status: 'pending' | 'approved' | 'declined' | 'cancelled';
  requested_at: string;
};

export type ShiftAuditTrailEntry = {
  id: string;
  shift_id: string;
  created_at: string;
  user_email: string | null;
  user_id: string | null;
  user_name?: string | null;
  operation_type: string;
  old_values: Record<string, unknown> | null;
  new_values: Record<string, unknown> | null;
  additional_info: Record<string, unknown> | null;
};

export type RejectedShiftRecord = {
  id: string;
  shift_id: string;
  employee_id: string;
  week_id: string | null;
  shift_date: string;
  start_time: string;
  end_time: string;
  unpaid_break_minutes: number;
  department: string;
  notes: string | null;
  is_overnight: boolean;
  name: string | null;
  rejection_note: string | null;
  rejected_at: string;
  rejected_by: string | null;
  created_at: string;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getMondayOfWeek(date: Date): Date {
  const d = new Date(date);
  const day = d.getUTCDay(); // 0=Sun,1=Mon,...
  const diff = day === 0 ? -6 : 1 - day; // adjust so Mon=0
  d.setUTCDate(d.getUTCDate() + diff);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function toIsoDate(d: Date): string {
  return d.toISOString().split('T')[0];
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split('T')[0];
}

const SHIFT_AUTO_ACCEPT_POLICY_NOTE =
  'In line with our policy, all shifts must be accepted or rejected no less than two weeks before the shift.';

// The cutoff itself lives in @/lib/rota/acceptance-cutoff, which is the one
// definition shared by this file, the staff portal, the rota grid and the
// acceptance cron. It used to be declared in all four with two different
// meanings (spec F14, decision D12), so do not re-derive it here.

// Decision D13: publishing inside the cutoff is allowed but must never
// auto-accept on the employee's behalf. A shift first published to somebody
// inside the cutoff instead gets 48 hours from that publish in which they may
// still turn it down. That window is decided by isInsideLatePublishGrace() in
// @/lib/rota/acceptance-cutoff, shared with the staff portal and the acceptance
// cron. It is deliberately not re-derived here: this file once granted the
// window to shifts that were published in good time, so a shift the portal and
// the cron both treated as auto-accepted could still be rejected through the
// server action.

/** The three fields the shared grace helper reads off a published shift row. */
type LatePublishGraceShift = {
  shift_date: string;
  start_time: string;
  first_published_at: string | null;
};

const ACCEPTANCE_RESET_FIELDS = new Set([
  'start_time',
  'end_time',
  'unpaid_break_minutes',
  'status',
  'is_overnight',
  'department',
  'shift_date',
  'employee_id',
]);

// Premium (time-and-a-half / double-time / bespoke) columns carried through the
// rota write path, publish snapshot and cost estimate. See premium-rate-spec §4.
const PREMIUM_SHIFT_COLUMNS = [
  'rate_multiplier',
  'rate_override',
  'premium_reason',
  'premium_start_time',
  'premium_end_time',
] as const;

/** "HH:mm" or "HH:mm:ss" → minutes since midnight. */
function timeToMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

/**
 * A shift whose end time is at or before its start time finishes the next day.
 * The server sets is_overnight from the times on every write, so the flag can
 * never disagree with them (the SQL leave and overlap checks use the same rule:
 * `is_overnight OR end_time <= start_time`).
 */
function overnightFromTimes(startTime: string, endTime: string): boolean {
  return timeToMinutes(endTime) <= timeToMinutes(startTime);
}

type PremiumWindowInput = {
  rateMultiplier?: number | null;
  rateOverride?: number | null;
  premiumStartTime?: string | null;
  premiumEndTime?: string | null;
};

/**
 * Validate a premium time window against the shift's own start/end.
 * Rules (spec §6a):
 *  - a window needs both bounds, and a rate (multiplier or override) to mean anything;
 *  - end must be after start (an overnight window is allowed — it wraps past midnight);
 *  - the window must sit within the shift times.
 * Returns an error message, or null when valid.
 */
function validatePremiumWindow(
  premium: PremiumWindowInput,
  startTime: string,
  endTime: string,
  isOvernight: boolean,
): string | null {
  const { premiumStartTime, premiumEndTime } = premium;
  const hasWindow = premiumStartTime != null || premiumEndTime != null;
  const premiumSet = premium.rateMultiplier != null || premium.rateOverride != null;

  if (!hasWindow) return null; // whole-shift premium (or no premium at all)

  if (premiumStartTime == null || premiumEndTime == null) {
    return 'A premium time window needs both a start and an end time';
  }
  if (!premiumSet) {
    return 'Set a premium rate before choosing a time window';
  }

  // Resolve everything to minutes on a single overnight-aware timeline so an
  // "after 00:00" window lands on the correct side of midnight.
  const shiftStart = timeToMinutes(startTime);
  const overnight = isOvernight || timeToMinutes(endTime) < shiftStart;
  const shiftEnd = overnight ? timeToMinutes(endTime) + 24 * 60 : timeToMinutes(endTime);

  const onTimeline = (time: string): number => {
    const mins = timeToMinutes(time);
    // Only times STRICTLY before the shift start wrap to the next day. A window
    // that begins exactly at the shift start (e.g. 18:00 on an 18:00→02:00 shift)
    // stays on day 0 — using `<=` here wrongly pushed it to day+1 and blocked the save.
    return overnight && mins < shiftStart ? mins + 24 * 60 : mins;
  };
  const winStart = onTimeline(premiumStartTime);
  const winEnd = onTimeline(premiumEndTime);

  if (winEnd <= winStart) {
    return 'The premium end time must be after the premium start time';
  }
  if (winStart < shiftStart || winEnd > shiftEnd) {
    return 'The premium time window must sit within the shift times';
  }
  return null;
}

type PremiumShiftColumns = {
  rate_multiplier: number | null;
  rate_override: number | null;
  premium_reason: string | null;
  premium_start_time: string | null;
  premium_end_time: string | null;
};

/**
 * Map the parsed camelCase premium fields to snake_case DB columns. When no
 * premium is set (neither multiplier nor override) the reason and window are
 * cleared too, so a stray reason or window can never linger without a rate.
 */
function normaliseShiftPremium(input: PremiumWindowInput & { premiumReason?: string | null }): PremiumShiftColumns {
  const rateMultiplier = input.rateMultiplier ?? null;
  const rateOverride = input.rateOverride ?? null;
  if (!hasPremium({ rateMultiplier, rateOverride })) {
    return {
      rate_multiplier: null,
      rate_override: null,
      premium_reason: null,
      premium_start_time: null,
      premium_end_time: null,
    };
  }
  return {
    rate_multiplier: rateMultiplier,
    rate_override: rateOverride,
    premium_reason: input.premiumReason?.trim() || null,
    premium_start_time: input.premiumStartTime ?? null,
    premium_end_time: input.premiumEndTime ?? null,
  };
}

function initialAcceptanceForShift(input: {
  employee_id?: string | null;
  is_open_shift?: boolean | null;
  status?: string | null;
  shift_date: string;
  start_time: string;
}, now: Date = new Date()): {
  acceptance_status: ShiftAcceptanceStatus | null;
  acceptance_decided_at: string | null;
  acceptance_decided_by: string | null;
  acceptance_note: string | null;
  auto_accept_reason: string | null;
  auto_accept_warning_sent_at: string | null;
} {
  if (input.is_open_shift || !input.employee_id || input.status === 'sick' || input.status === 'cancelled') {
    return {
      acceptance_status: null,
      acceptance_decided_at: null,
      acceptance_decided_by: null,
      acceptance_note: null,
      auto_accept_reason: null,
      auto_accept_warning_sent_at: null,
    };
  }

  if (isInsideAcceptanceCutoff(input.shift_date, input.start_time, now)) {
    return {
      acceptance_status: 'auto_accepted',
      acceptance_decided_at: now.toISOString(),
      acceptance_decided_by: input.employee_id,
      acceptance_note: null,
      auto_accept_reason: SHIFT_AUTO_ACCEPT_POLICY_NOTE,
      auto_accept_warning_sent_at: null,
    };
  }

  return {
    acceptance_status: 'pending',
    acceptance_decided_at: null,
    acceptance_decided_by: null,
    acceptance_note: null,
    auto_accept_reason: null,
    auto_accept_warning_sent_at: null,
  };
}

// Rota alerts go to the duty manager, who knows the team by the name they are
// called on the floor, so these use the preferred name. Payroll, contracts and
// other official records keep the legal name.
function employeeDisplayName(
  employee: { first_name?: string | null; last_name?: string | null; preferred_name?: string | null } | null | undefined,
): string {
  return displayName(employee ?? {}, 'Unknown staff member');
}

function shiftEmailSummary(shift: {
  shift_date: string;
  start_time: string;
  end_time: string;
  department: string;
  name?: string | null;
}, employeeName?: string): PortalShiftEmailSummary {
  return {
    employeeName,
    date: shift.shift_date,
    startTime: shift.start_time,
    endTime: shift.end_time,
    department: shift.department,
    templateName: shift.name ?? null,
  };
}

// ---------------------------------------------------------------------------
// Approved leave and rota shifts (spec F2, decisions D1, D7, D8)
//
// Approved leave is an absolute bar on being rostered. There is no override and
// no permission that skips it. The check and the write happen together inside
// write_rota_shifts_with_leave_guard, under row locks, so a leave approval
// landing at the same moment as a shift assignment cannot slip between them: an
// application-side preflight query could not close that gap.
//
// Every rota write path goes through writeShiftsWithLeaveGuard below. It is a
// batch by design, so the bulk paths can show a manager every clash at once
// instead of failing on the first bad row, and nothing is written unless the
// whole set is clear.
// ---------------------------------------------------------------------------

// Not exported: a 'use server' module may only export async functions.
const SHIFT_CHANGED_BY_SOMEONE_ELSE = 'This shift was changed by someone else. Refresh to see the latest version.';

type GuardedShiftWrite = {
  /** Caller key, echoed back, so a batch can match new ids to the rows it sent. */
  ref: string;
  /** Absent or null inserts a new shift; a shift id updates that shift. */
  shiftId?: string | null;
  /** snake_case rota_shifts columns to set. */
  values: Record<string, unknown>;
  /**
   * Optimistic concurrency for an update: the shift's updated_at as the caller
   * last saw it. The RPC refuses the write (status 'stale', reason 'shift_changed')
   * when the row has moved on since, so two managers cannot overwrite each other.
   */
  expectedUpdatedAt?: string | null;
};

type LeaveConflictRow = {
  ref: string;
  shift_id: string | null;
  employee_id: string | null;
  shift_date: string;
  conflict_date: string;
  leave_request_id: string | null;
};

type GuardedWriteOutcome =
  | { success: true; shiftIdsByRef: Map<string, string> }
  | { success: false; error: string };

type EmployeeNameRow = {
  employee_id: string;
  first_name: string | null;
  last_name: string | null;
  preferred_name: string | null;
};

/** "22 August", or "22 August and 23 August" when a shift straddles midnight. */
function formatLeaveConflictDates(dates: string[]): string {
  const labels = [...new Set(dates)]
    .sort()
    .map(date => formatDateInLondon(date, { day: 'numeric', month: 'long' }));

  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/**
 * Turn the function's structured refusal into something a manager can act on:
 * who is on leave, and which day or days are in the way.
 */
async function describeLeaveConflicts(
  admin: ReturnType<typeof createAdminClient>,
  conflicts: LeaveConflictRow[],
): Promise<string> {
  const datesByEmployee = new Map<string, string[]>();
  for (const conflict of conflicts) {
    if (!conflict.employee_id) continue;
    const dates = datesByEmployee.get(conflict.employee_id) ?? [];
    dates.push(conflict.conflict_date);
    datesByEmployee.set(conflict.employee_id, dates);
  }

  if (datesByEmployee.size === 0) {
    return 'That clashes with approved leave.';
  }

  const { data } = await admin
    .from('employees')
    .select('employee_id, first_name, last_name, preferred_name')
    .in('employee_id', [...datesByEmployee.keys()]);

  const nameById = new Map<string, string>(
    ((data ?? []) as EmployeeNameRow[]).map(row => [row.employee_id, employeeDisplayName(row)]),
  );

  const sentences = [...datesByEmployee.entries()]
    .map(([employeeId, dates]) =>
      `${nameById.get(employeeId) ?? 'That employee'} has approved leave on ${formatLeaveConflictDates(dates)}`,
    )
    .sort();

  return `${sentences.join('. ')}.`;
}

/**
 * Write one or more rota shifts through the leave guard. All or nothing: if any
 * row would put somebody on shift during approved leave, nothing is written and
 * every clash comes back in one refusal.
 *
 * The function also sets `has_unpublished_changes` on any affected published
 * week, in the same transaction, so callers must NOT repeat that update. Doing
 * it separately is what let a saved edit leave a week looking clean (spec F17).
 */
async function writeShiftsWithLeaveGuard(
  admin: ReturnType<typeof createAdminClient>,
  entries: GuardedShiftWrite[],
): Promise<GuardedWriteOutcome> {
  // Someone on notice cannot be given a shift after their last working day
  // (src/lib/rota/last-working-day-guard.ts). Every path that puts a person on a
  // date sends both together: create and the template paths insert whole rows,
  // and moveShift sends the person and the date. updateShift cannot change
  // either, so editing a shift's times or notes is not checked.
  const lastDayRefusal = await shiftAfterLastWorkingDayRefusal(admin, entries.map(entry => ({
    employeeId: entry.values.employee_id as string | null | undefined,
    shiftDate: entry.values.shift_date as string | null | undefined,
  })));
  if (lastDayRefusal) return { success: false, error: lastDayRefusal };

  // Nobody without a recorded right to work check is put on the rota. Only entries that name a
  // person are checked: open shifts, and any write that takes a person off a shift, always pass.
  // The template paths open a blocked person's row before they get here
  // (openTemplateRowsWithoutRightToWork), so this is the backstop for every other path.
  const rightToWorkRefusal = await shiftWithoutRightToWorkRefusal(
    admin,
    entries.map(entry => entry.values.employee_id as string | null | undefined),
  );
  if (rightToWorkRefusal) return { success: false, error: rightToWorkRefusal };

  const { data, error } = await admin.rpc('write_rota_shifts_with_leave_guard', {
    p_shifts: entries.map(entry => ({
      ref: entry.ref,
      shift_id: entry.shiftId ?? null,
      expected_updated_at: entry.expectedUpdatedAt ?? null,
      values: entry.values,
    })),
  });

  if (error) return { success: false, error: error.message };

  const result = (data ?? null) as {
    status?: string;
    shifts?: Array<{ ref: string; shift_id: string }>;
    conflicts?: LeaveConflictRow[];
    reason?: string | null;
  } | null;

  if (!result?.status) return { success: false, error: 'The shift could not be saved' };

  if (result.status === 'leave_conflict') {
    return { success: false, error: await describeLeaveConflicts(admin, result.conflicts ?? []) };
  }

  if (result.status === 'stale') {
    return {
      success: false,
      error: result.reason === 'shift_missing'
        ? 'Shift not found'
        : SHIFT_CHANGED_BY_SOMEONE_ELSE,
    };
  }

  if (result.status !== 'written') {
    return { success: false, error: 'The shift could not be saved' };
  }

  return {
    success: true,
    shiftIdsByRef: new Map((result.shifts ?? []).map(row => [row.ref, row.shift_id])),
  };
}

/**
 * Approved leave bars a PERSON from a shift, not the shift itself.
 *
 * The guard is all-or-nothing with no override (D1), so one person's holiday used to
 * take a whole template population down with it and the cover that shift represents
 * vanished from the week. On the template paths the answer is not to force the
 * assignment through, it is to drop the name: the row is written as an open shift, so
 * the rota still shows the cover and a manager can offer it to somebody else.
 *
 * Only the template paths do this. A manager naming a person by hand, on create, edit
 * or drag, is making a deliberate choice and still gets the refusal.
 *
 * The dry run goes through check_rota_leave_conflicts, the same SQL rule the guarded
 * write applies, so the two cannot drift. The guarded write stays the backstop: if
 * leave is approved in the gap between the two calls, the write refuses the batch
 * rather than rostering somebody on holiday.
 */
async function openTemplateRowsClashingWithLeave(
  admin: ReturnType<typeof createAdminClient>,
  payload: Record<string, unknown>[],
): Promise<{ payload: Record<string, unknown>[]; opened: number } | { error: string }> {
  // Only a real assignment can clash, which is the same positive rule the SQL uses.
  const probe = payload
    .map((values, index) => ({ values, index }))
    .filter(({ values }) => Boolean(values.employee_id) && values.is_open_shift !== true)
    .map(({ values, index }) => ({
      ref: String(index),
      employee_id: values.employee_id,
      shift_date: values.shift_date,
      start_time: values.start_time,
      end_time: values.end_time,
      is_overnight: values.is_overnight ?? false,
      status: values.status ?? 'scheduled',
      is_open_shift: false,
    }));

  if (probe.length === 0) return { payload, opened: 0 };

  const { data, error } = await admin.rpc('check_rota_leave_conflicts', { p_shifts: probe });
  if (error) return { error: error.message };

  // One row can come back twice when an overnight shift straddles two leave days, so
  // the set counts people-shifts opened, not conflict rows.
  const clashing = new Set(
    (Array.isArray(data) ? (data as LeaveConflictRow[]) : []).map(row => row.ref),
  );

  if (clashing.size === 0) return { payload, opened: 0 };

  const adjusted = payload.map((values, index) => {
    if (!clashing.has(String(index))) return values;
    return {
      ...values,
      employee_id: null,
      is_open_shift: true,
      // An open shift has nobody to accept it, so the acceptance columns must be
      // cleared alongside the name rather than left on the row.
      ...initialAcceptanceForShift({
        employee_id: null,
        is_open_shift: true,
        status: (values.status as string | undefined) ?? 'scheduled',
        shift_date: values.shift_date as string,
        start_time: values.start_time as string,
      }),
    };
  });

  return { payload: adjusted, opened: clashing.size };
}

/**
 * No valid right to work check also bars a PERSON from a shift, not the shift itself, on the
 * template paths: the row is written as an open shift, so the cover still shows and a manager
 * can fix the record or offer it to somebody else. A manager naming a person by hand is refused
 * (writeShiftsWithLeaveGuard).
 */
async function openTemplateRowsWithoutRightToWork(
  admin: ReturnType<typeof createAdminClient>,
  payload: Record<string, unknown>[],
): Promise<{ payload: Record<string, unknown>[]; opened: number } | { error: string }> {
  const ids = payload
    .filter(values => Boolean(values.employee_id) && values.is_open_shift !== true)
    .map(values => values.employee_id as string);
  if (ids.length === 0) return { payload, opened: 0 };

  const loaded = await loadRightToWorkVerdictsByIds(admin, ids);
  if (!loaded.ok) return { error: loaded.error };

  const blocked = new Set([...loaded.verdicts].filter(([, verdict]) => verdict.blocked).map(([id]) => id));
  if (blocked.size === 0) return { payload, opened: 0 };

  let opened = 0;
  const adjusted = payload.map(values => {
    if (values.is_open_shift === true || !blocked.has(values.employee_id as string)) return values;
    opened += 1;
    return {
      ...values,
      employee_id: null,
      is_open_shift: true,
      ...initialAcceptanceForShift({
        employee_id: null,
        is_open_shift: true,
        status: (values.status as string | undefined) ?? 'scheduled',
        shift_date: values.shift_date as string,
        start_time: values.start_time as string,
      }),
    };
  });
  return { payload: adjusted, opened };
}

/**
 * Send one manager alert and record it in the rota email log.
 *
 * The address comes from the single resolver (spec F8, decision D15): the Rota
 * Settings value, then the environment variable, then nothing. There is
 * deliberately no fallback address. When none is configured the failure is
 * logged, both to the console and to rota_email_log, and the email is skipped:
 * a configuration gap must never break the staff-facing action behind it.
 */
async function sendRotaManagerAlert(
  admin: ReturnType<typeof createAdminClient>,
  alert: {
    emailType: string;
    entityType: string;
    entityId: string;
    subject: string;
    html: string;
    sentBy: string | null;
  },
): Promise<void> {
  const resolved = await resolveRotaManagerEmail(admin);

  if ('error' in resolved) {
    console.error('[rota] Manager alert not sent:', alert.subject, resolved.error);
    await settleRotaEmailLogWrite(
      admin.from('rota_email_log').insert({
        email_type: alert.emailType,
        entity_type: alert.entityType,
        entity_id: alert.entityId,
        to_addresses: [],
        subject: alert.subject,
        status: 'failed',
        error_message: resolved.error,
        sent_by: alert.sentBy,
      }),
      { type: alert.emailType, entityId: alert.entityId },
    );
    return;
  }

  let status: 'sent' | 'failed' = 'failed';
  let errorMessage: string | null = null;
  try {
    const emailResult = await sendEmail({ to: resolved.email, subject: alert.subject, html: alert.html });
    status = emailResult.success ? 'sent' : 'failed';
    errorMessage = emailResult.success ? null : emailResult.error ?? null;
  } catch (sendError) {
    status = 'failed';
    errorMessage = sendError instanceof Error ? sendError.message : String(sendError);
  }

  await settleRotaEmailLogWrite(
    admin.from('rota_email_log').insert({
      email_type: alert.emailType,
      entity_type: alert.entityType,
      entity_id: alert.entityId,
      to_addresses: [resolved.email],
      subject: alert.subject,
      status,
      error_message: errorMessage,
      sent_by: alert.sentBy,
    }),
    { type: alert.emailType, entityId: alert.entityId },
  );
}

type OpenShiftRequestContextRow = {
  employee_id: string | null;
  shift_date: string;
  start_time: string;
  end_time: string;
  department: string;
  name: string | null;
  is_open_shift: boolean;
  status: string;
  employees:
    | { first_name: string | null; last_name: string | null; preferred_name: string | null; job_title: string | null }
    | { first_name: string | null; last_name: string | null; preferred_name: string | null; job_title: string | null }[]
    | null;
};

async function getOpenShiftRequestDayContext(
  admin: ReturnType<typeof createAdminClient>,
  shiftDate: string,
): Promise<OpenShiftRequestDayContext[]> {
  const startDate = addDaysIso(shiftDate, -1);
  const endDate = addDaysIso(shiftDate, 1);
  const dates = [startDate, shiftDate, endDate];

  const { data } = await admin
    .from('rota_published_shifts')
    .select('employee_id, shift_date, start_time, end_time, department, name, is_open_shift, status, employees(first_name, last_name, preferred_name, job_title)')
    .gte('shift_date', startDate)
    .lte('shift_date', endDate)
    .eq('status', 'scheduled')
    .order('shift_date', { ascending: true })
    .order('start_time', { ascending: true });

  const rows = (data ?? []) as OpenShiftRequestContextRow[];
  return dates.map(date => ({
    date,
    shifts: rows
      .filter(row => row.shift_date === date)
      .map(row => {
        const employee = Array.isArray(row.employees) ? row.employees[0] : row.employees;
        return {
          employeeName: row.is_open_shift ? 'Open shift' : employeeDisplayName(employee),
          jobTitle: employee?.job_title ?? null,
          startTime: String(row.start_time).slice(0, 5),
          endTime: String(row.end_time).slice(0, 5),
          department: row.department,
          templateName: row.name,
          isOpenShift: row.is_open_shift,
        };
      }),
  }));
}

type OwnPortalEmployee = {
  employee_id: string;
  first_name: string | null;
  last_name: string | null;
  preferred_name: string | null;
  email_address: string | null;
  status: string;
  employment_end_date: string | null;
};

/**
 * The signed-in member of staff, or null. Someone on notice whose last working day has
 * passed has left, so the portal's shift actions refuse them as they would a former employee.
 */
async function getOwnPortalEmployee(supabase: Awaited<ReturnType<typeof createClient>>, employeeId?: string): Promise<OwnPortalEmployee | null> {
  const { user } = await getCurrentUser();
  if (!user) return null;

  let query = supabase
    .from('employees')
    .select('employee_id, first_name, last_name, preferred_name, email_address, status, employment_end_date')
    .eq('auth_user_id', user.id)
    .in('status', ['Active', 'Started Separation']);

  if (employeeId) query = query.eq('employee_id', employeeId);

  const { data } = await query.maybeSingle();
  const employee = data as OwnPortalEmployee | null;
  return employee && isCurrentStaff(employee) ? employee : null;
}

async function recordCalendarCancellation(
  admin: ReturnType<typeof createAdminClient>,
  shift: {
    id: string;
    employee_id: string | null;
    week_id: string;
    shift_date: string;
    start_time: string;
    end_time: string;
    unpaid_break_minutes?: number | null;
    department: string;
    notes?: string | null;
    is_overnight?: boolean | null;
    name?: string | null;
  },
  reason: string,
): Promise<void> {
  if (!shift.employee_id) return;
  await settleWrite(
    admin
      .from('rota_shift_calendar_cancellations')
      .upsert({
        shift_id: shift.id,
        employee_id: shift.employee_id,
        week_id: shift.week_id,
        shift_date: shift.shift_date,
        start_time: shift.start_time,
        end_time: shift.end_time,
        unpaid_break_minutes: shift.unpaid_break_minutes ?? 0,
        department: shift.department,
        notes: shift.notes ?? null,
        is_overnight: Boolean(shift.is_overnight),
        name: shift.name ?? null,
        cancelled_at: new Date().toISOString(),
        reason,
      }, { onConflict: 'shift_id,employee_id' }),
    { table: 'rota_shift_calendar_cancellations', what: 'Recording the shift calendar cancellation', ids: { shiftId: shift.id, employeeId: shift.employee_id } },
  );
}

async function recordShiftRejection(
  admin: ReturnType<typeof createAdminClient>,
  shift: {
    id: string;
    employee_id: string | null;
    week_id: string | null;
    shift_date: string;
    start_time: string;
    end_time: string;
    unpaid_break_minutes?: number | null;
    department: string;
    notes?: string | null;
    is_overnight?: boolean | null;
    name?: string | null;
  },
  rejection: {
    employeeId: string;
    rejectedAt: string;
    rejectedBy: string;
    note: string | null;
  },
): Promise<void> {
  await settleWrite(
    admin
      .from('rota_shift_rejections')
      .insert({
        shift_id: shift.id,
        employee_id: rejection.employeeId,
        week_id: shift.week_id ?? null,
        shift_date: shift.shift_date,
        start_time: shift.start_time,
        end_time: shift.end_time,
        unpaid_break_minutes: shift.unpaid_break_minutes ?? 0,
        department: shift.department,
        notes: shift.notes ?? null,
        is_overnight: Boolean(shift.is_overnight),
        name: shift.name ?? null,
        rejection_note: rejection.note,
        rejected_at: rejection.rejectedAt,
        rejected_by: rejection.rejectedBy,
      }),
    { table: 'rota_shift_rejections', what: 'Recording the shift rejection', ids: { shiftId: shift.id, employeeId: rejection.employeeId } },
  );
}

function pickChangedValues(source: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map(key => [key, source[key] ?? null]));
}

function formatMonthLabel(year: number, month: number): string {
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function defaultPayrollPeriodForDate(anchorDate: string): RotaSummaryPayrollPeriod {
  const [year, month, day] = anchorDate.split('-').map(Number);
  let periodYear = year;
  let periodMonth = month;

  if (day >= 25) {
    periodMonth += 1;
    if (periodMonth === 13) {
      periodMonth = 1;
      periodYear += 1;
    }
  }

  const end = new Date(Date.UTC(periodYear, periodMonth - 1, 24));
  const start = new Date(Date.UTC(periodYear, periodMonth - 2, 25));

  return {
    year: periodYear,
    month: periodMonth,
    start: start.toISOString().split('T')[0],
    end: end.toISOString().split('T')[0],
    label: formatMonthLabel(periodYear, periodMonth),
  };
}

async function getPayrollPeriodForDate(anchorDate: string): Promise<RotaSummaryPayrollPeriod> {
  const admin = createAdminClient();
  const { data } = await admin
    .from('payroll_periods')
    .select('year, month, period_start, period_end')
    .lte('period_start', anchorDate)
    .gte('period_end', anchorDate)
    .order('period_start', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (data) {
    return {
      year: data.year as number,
      month: data.month as number,
      start: data.period_start as string,
      end: data.period_end as string,
      label: formatMonthLabel(data.year as number, data.month as number),
    };
  }

  return defaultPayrollPeriodForDate(anchorDate);
}

// ---------------------------------------------------------------------------
// Get or create a rota week row
// ---------------------------------------------------------------------------

export async function getOrCreateRotaWeek(weekStart: string): Promise<
  { success: true; data: RotaWeek } | { success: false; error: string }
> {
  const canView = await checkUserPermission('rota', 'view');
  if (!canView) return { success: false, error: 'Permission denied' };

  // Validate that weekStart is a Monday (UTC day-of-week = 1)
  const dayOfWeek = new Date(weekStart + 'T00:00:00Z').getUTCDay();
  if (dayOfWeek !== 1) return { success: false, error: 'weekStart must be a Monday' };

  const supabase = await createClient();

  const WEEK_SELECT = 'id, week_start, status, published_at, published_by, has_unpublished_changes, created_at, updated_at';

  // Read first: the week almost always exists already, so a view costs one read and no failed
  // write. Only a week nobody has opened before is inserted, and only by an editor.
  const { data: found, error: findError } = await supabase
    .from('rota_weeks')
    .select(WEEK_SELECT)
    .eq('week_start', weekStart)
    .maybeSingle();

  if (findError) return { success: false, error: findError.message };
  if (found) return { success: true, data: found as RotaWeek };

  // Require edit permission before attempting insert
  const canCreate = await checkUserPermission('rota', 'edit');
  if (!canCreate) return { success: false, error: 'Permission denied' };

  const { data: created, error: insertError } = await supabase
    .from('rota_weeks')
    .insert({ week_start: weekStart })
    .select(WEEK_SELECT)
    .single();

  if (!insertError) return { success: true, data: created as RotaWeek };

  // code 23505 = unique_violation: another request created the week between our read and our
  // insert, so read the row it wrote.
  if (insertError.code === '23505') {
    const { data: existing, error: selectError } = await supabase
      .from('rota_weeks')
      .select(WEEK_SELECT)
      .eq('week_start', weekStart)
      .single();

    if (selectError || !existing) {
      return { success: false, error: selectError?.message ?? 'Rota week not found' };
    }
    return { success: true, data: existing as RotaWeek };
  }

  return { success: false, error: insertError.message };
}

// ---------------------------------------------------------------------------
// Audit history for one shift (loaded when the shift modal opens)
// ---------------------------------------------------------------------------

/** Fields in a shift audit row that hold an employee id, labelled with the employee's name. */
const SHIFT_AUDIT_EMPLOYEE_FIELDS = ['employee_id', 'acceptance_decided_by'] as const;

const ShiftAuditTrailInputSchema = z.string().uuid();

/**
 * The change history of one rota shift, newest first, for the "Shift Audit Trail" card in the
 * shift modal. Read-only. Needs rota view, the same permission as the rota page. Returns the
 * entries plus `valueLabels`, a map from each employee id named in them to that person's name,
 * so the modal can show names instead of ids.
 */
export async function getShiftAuditTrail(shiftId: string): Promise<
  | { success: true; data: { entries: ShiftAuditTrailEntry[]; valueLabels: Record<string, string> } }
  | { success: false; error: string }
> {
  const canView = await checkUserPermission('rota', 'view');
  if (!canView) return { success: false, error: 'Permission denied' };

  const parsedId = ShiftAuditTrailInputSchema.safeParse(shiftId);
  if (!parsedId.success) return { success: false, error: 'Invalid shift id' };

  const admin = createAdminClient();
  const { data: auditRows, error: auditError } = await admin
    .from('audit_logs')
    .select('id, created_at, user_email, user_id, operation_type, resource_id, old_values, new_values, additional_info')
    .eq('resource_type', 'rota_shift')
    .eq('operation_status', 'success')
    .eq('resource_id', parsedId.data)
    .order('created_at', { ascending: false })
    .limit(500);

  if (auditError) return { success: false, error: auditError.message };

  type AuditRow = {
    id: string;
    created_at: string;
    user_email: string | null;
    user_id: string | null;
    operation_type: string;
    resource_id: string | null;
    old_values: Record<string, unknown> | null;
    new_values: Record<string, unknown> | null;
    additional_info: Record<string, unknown> | null;
  };
  const rows = ((auditRows ?? []) as AuditRow[]).filter(row => Boolean(row.resource_id));

  const employeeIds = new Set<string>();
  rows.forEach(row => {
    [row.old_values, row.new_values].forEach(values => {
      if (!values) return;
      SHIFT_AUDIT_EMPLOYEE_FIELDS.forEach(field => {
        const value = values[field];
        if (typeof value === 'string' && value.length > 0) employeeIds.add(value);
      });
    });
  });
  const userIds = [...new Set(rows.map(row => row.user_id).filter((id): id is string => Boolean(id)))];

  // Names are a nicety: a failed lookup shows ids rather than failing the history.
  const [employeesResult, profilesResult] = await Promise.all([
    employeeIds.size > 0
      ? admin
          .from('employees')
          .select('employee_id, first_name, last_name, preferred_name')
          .in('employee_id', [...employeeIds])
      : Promise.resolve({ data: [] as Array<{ employee_id: string; first_name: string | null; last_name: string | null; preferred_name: string | null }> }),
    userIds.length > 0
      ? admin
          .from('profiles')
          .select('id, full_name, email')
          .in('id', userIds)
      : Promise.resolve({ data: [] as Array<{ id: string; full_name: string | null; email: string | null }> }),
  ]);

  const valueLabels: Record<string, string> = {};
  (employeesResult.data ?? []).forEach(employee => {
    valueLabels[employee.employee_id] = displayName(employee, 'Unknown staff member');
  });

  const userNames: Record<string, string> = {};
  (profilesResult.data ?? []).forEach(profile => {
    const name = profile.full_name || profile.email;
    if (name) userNames[profile.id] = name;
  });

  const entries: ShiftAuditTrailEntry[] = rows.map(row => ({
    id: row.id,
    shift_id: row.resource_id!,
    created_at: row.created_at,
    user_email: row.user_email,
    user_id: row.user_id,
    user_name: row.user_id ? (userNames[row.user_id] ?? null) : null,
    operation_type: row.operation_type,
    old_values: row.old_values,
    new_values: row.new_values,
    additional_info: row.additional_info,
  }));

  return { success: true, data: { entries, valueLabels } };
}

// ---------------------------------------------------------------------------
// Load a week's shifts with employee data
// ---------------------------------------------------------------------------

export async function getWeekShifts(weekStart: string): Promise<
  { success: true; data: RotaShift[] } | { success: false; error: string }
> {
  // The user is always resolved from the session here. This is a server action, so
  // a caller-supplied user id could be anyone's and would bypass the check.
  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Permission denied' };
  const userId = user.id;
  const canView = await checkUserPermission('rota', 'view', userId);
  if (!canView) return { success: false, error: 'Permission denied' };

  const supabase = createAdminClient();

  const sundayIso = addDaysIso(weekStart, 6);

  // Explicit column list matching RotaShift type — avoids fetching unnecessary columns
  const rotaShiftColumns = 'id, week_id, employee_id, template_id, shift_date, start_time, end_time, unpaid_break_minutes, department, status, sick_reason, notes, is_overnight, is_open_shift, name, reassigned_from_id, reassigned_at, reassigned_by, reassignment_reason, acceptance_status, acceptance_decided_at, acceptance_decided_by, acceptance_note, auto_accept_reason, auto_accept_warning_sent_at, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time, created_at, updated_at' as const;
  const rotaShiftColumnsWithoutSickReason = 'id, week_id, employee_id, template_id, shift_date, start_time, end_time, unpaid_break_minutes, department, status, notes, is_overnight, is_open_shift, name, reassigned_from_id, reassigned_at, reassigned_by, reassignment_reason, acceptance_status, acceptance_decided_at, acceptance_decided_by, acceptance_note, auto_accept_reason, auto_accept_warning_sent_at, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time, created_at, updated_at' as const;
  const rotaShiftColumnsWithoutAcceptance = 'id, week_id, employee_id, template_id, shift_date, start_time, end_time, unpaid_break_minutes, department, status, sick_reason, notes, is_overnight, is_open_shift, name, reassigned_from_id, reassigned_at, reassigned_by, reassignment_reason, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time, created_at, updated_at' as const;
  const rotaShiftColumnsWithoutSickReasonOrAcceptance = 'id, week_id, employee_id, template_id, shift_date, start_time, end_time, unpaid_break_minutes, department, status, notes, is_overnight, is_open_shift, name, reassigned_from_id, reassigned_at, reassigned_by, reassignment_reason, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time, created_at, updated_at' as const;

  type RotaShiftQueryResult = {
    data: Array<Partial<RotaShift>> | null;
    error: { code?: string; message: string } | null;
  };

  const loadShifts = async (columns: string): Promise<RotaShiftQueryResult> => {
    const result = await supabase
      .from('rota_shifts')
      .select(columns)
      .gte('shift_date', weekStart)
      .lte('shift_date', sundayIso)
      .order('shift_date')
      .order('start_time');
    return result as unknown as RotaShiftQueryResult;
  };

  let { data, error } = await loadShifts(rotaShiftColumns);

  if (error && isMissingSickReasonColumn(error)) {
    const fallback = await loadShifts(rotaShiftColumnsWithoutSickReason);
    data = fallback.data?.map(shift => ({ ...shift, sick_reason: null })) ?? null;
    error = fallback.error;
  }

  if (error && isMissingAcceptanceColumn(error)) {
    const fallback = await loadShifts(rotaShiftColumnsWithoutAcceptance);
    data = ((fallback.data ?? []) as Partial<RotaShift>[]).map(withEmptyAcceptanceFields);
    error = fallback.error;
  }

  if (error && isMissingSickReasonColumn(error)) {
    const fallback = await loadShifts(rotaShiftColumnsWithoutSickReasonOrAcceptance);
    data = fallback.data?.map(shift => withEmptyAcceptanceFields({ ...shift, sick_reason: null })) ?? null;
    error = fallback.error;
  }

  if (error) return { success: false, error: error.message };

  const liveRows = (data ?? []) as RotaShift[];
  const hasLiveScheduledShifts = liveRows.some(shift => !shift.status || shift.status === 'scheduled');
  if (hasLiveScheduledShifts) return { success: true, data: liveRows };

  const publishedShiftColumns = 'id, week_id, employee_id, shift_date, start_time, end_time, unpaid_break_minutes, department, status, notes, is_overnight, is_open_shift, name, acceptance_status, acceptance_decided_at, acceptance_decided_by, acceptance_note, auto_accept_reason, auto_accept_warning_sent_at, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time, published_at' as const;
  const publishedShiftColumnsWithoutAcceptance = 'id, week_id, employee_id, shift_date, start_time, end_time, unpaid_break_minutes, department, status, notes, is_overnight, is_open_shift, name, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time, published_at' as const;
  type PublishedShiftQueryResult = {
    data: Array<Partial<RotaShift> & { published_at?: string | null }> | null;
    error: { code?: string; message: string } | null;
  };
  const loadPublishedShifts = async (columns: string): Promise<PublishedShiftQueryResult> => {
    const result = await supabase
      .from('rota_published_shifts')
      .select(columns)
      .gte('shift_date', weekStart)
      .lte('shift_date', sundayIso)
      .order('shift_date')
      .order('start_time');
    return result as unknown as PublishedShiftQueryResult;
  };

  let { data: publishedRows, error: publishedError } = await loadPublishedShifts(publishedShiftColumns);
  if (publishedError && isMissingAcceptanceColumn(publishedError)) {
    const fallback = await loadPublishedShifts(publishedShiftColumnsWithoutAcceptance);
    publishedRows = ((fallback.data ?? []) as Partial<RotaShift>[]).map(withEmptyAcceptanceFields);
    publishedError = fallback.error;
  }

  if (publishedError) return { success: false, error: publishedError.message };

  type PublishedShiftRow = Omit<Partial<RotaShift>, 'created_at' | 'updated_at'> & {
    id: string;
    week_id: string;
    shift_date: string;
    start_time: string;
    end_time: string;
    unpaid_break_minutes: number;
    department: string;
    status: RotaShift['status'];
    is_overnight: boolean;
    is_open_shift: boolean;
    published_at: string | null;
  };

  const restoredShifts: RotaShift[] = ((publishedRows ?? []) as unknown as PublishedShiftRow[]).map(row => {
    const timestamp = row.published_at ?? new Date().toISOString();
    return {
      id: row.id,
      week_id: row.week_id,
      employee_id: row.employee_id ?? null,
      template_id: null,
      shift_date: row.shift_date,
      start_time: row.start_time,
      end_time: row.end_time,
      unpaid_break_minutes: row.unpaid_break_minutes ?? 0,
      department: row.department,
      status: row.status ?? 'scheduled',
      sick_reason: null,
      notes: row.notes ?? null,
      is_overnight: Boolean(row.is_overnight),
      is_open_shift: Boolean(row.is_open_shift),
      name: row.name ?? null,
      reassigned_from_id: null,
      reassigned_at: null,
      reassigned_by: null,
      reassignment_reason: null,
      acceptance_status: row.acceptance_status ?? null,
      acceptance_decided_at: row.acceptance_decided_at ?? null,
      acceptance_decided_by: row.acceptance_decided_by ?? null,
      acceptance_note: row.acceptance_note ?? null,
      auto_accept_reason: row.auto_accept_reason ?? null,
      auto_accept_warning_sent_at: row.auto_accept_warning_sent_at ?? null,
      rate_multiplier: row.rate_multiplier ?? null,
      rate_override: row.rate_override ?? null,
      premium_reason: row.premium_reason ?? null,
      premium_start_time: row.premium_start_time ?? null,
      premium_end_time: row.premium_end_time ?? null,
      created_at: timestamp,
      updated_at: timestamp,
    };
  });

  if (restoredShifts.length === 0) return { success: true, data: liveRows };

  const canEdit = await checkUserPermission('rota', 'edit', userId);
  if (canEdit && restoredShifts.length > 0) {
    const admin = createAdminClient();
    await settleWrite(
      admin
        .from('rota_shifts')
        .upsert(restoredShifts.map(shift => ({
          id: shift.id,
          week_id: shift.week_id,
          employee_id: shift.employee_id,
          template_id: shift.template_id,
          shift_date: shift.shift_date,
          start_time: shift.start_time,
          end_time: shift.end_time,
          unpaid_break_minutes: shift.unpaid_break_minutes,
          department: shift.department,
          status: shift.status,
          sick_reason: shift.sick_reason,
          notes: shift.notes,
          is_overnight: shift.is_overnight,
          is_open_shift: shift.is_open_shift,
          name: shift.name,
          reassigned_from_id: shift.reassigned_from_id,
          reassigned_at: shift.reassigned_at,
          reassigned_by: shift.reassigned_by,
          reassignment_reason: shift.reassignment_reason,
          acceptance_status: shift.acceptance_status,
          acceptance_decided_at: shift.acceptance_decided_at,
          acceptance_decided_by: shift.acceptance_decided_by,
          acceptance_note: shift.acceptance_note,
          auto_accept_reason: shift.auto_accept_reason,
          auto_accept_warning_sent_at: shift.auto_accept_warning_sent_at,
          rate_multiplier: shift.rate_multiplier,
          rate_override: shift.rate_override,
          premium_reason: shift.premium_reason,
          premium_start_time: shift.premium_start_time,
          premium_end_time: shift.premium_end_time,
          created_at: shift.created_at,
          updated_at: shift.updated_at,
        })), { onConflict: 'id' }),
      { table: 'rota_shifts', what: 'Restoring live shifts from the published snapshot', ids: { weekStart, count: restoredShifts.length } },
    );
  }

  const restoredIds = new Set(restoredShifts.map(shift => shift.id));
  const liveRowsNotInSnapshot = liveRows.filter(shift => !restoredIds.has(shift.id));
  return { success: true, data: [...liveRowsNotInSnapshot, ...restoredShifts] };
}

function isMissingSickReasonColumn(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const message = error.message?.toLowerCase() ?? '';
  return (error.code === '42703' && message.includes('sick_reason')) || (
    message.includes('sick_reason') &&
    (message.includes('does not exist') || message.includes('could not find'))
  );
}

function isUniqueConstraintViolation(error: { code?: string } | null | undefined): boolean {
  return error?.code === '23505';
}

function isMissingAcceptanceColumn(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const message = error.message?.toLowerCase() ?? '';
  const missingColumn = message.includes('does not exist') || message.includes('could not find');
  return (error.code === '42703' && message.includes('acceptance_')) || (
    missingColumn &&
    (
      message.includes('acceptance_status') ||
      message.includes('acceptance_decided_at') ||
      message.includes('acceptance_decided_by') ||
      message.includes('acceptance_note') ||
      message.includes('auto_accept_reason') ||
      message.includes('auto_accept_warning_sent_at')
    )
  );
}

function withEmptyAcceptanceFields<T extends Partial<RotaShift>>(shift: T): T & Pick<
  RotaShift,
  'acceptance_status' |
  'acceptance_decided_at' |
  'acceptance_decided_by' |
  'acceptance_note' |
  'auto_accept_reason' |
  'auto_accept_warning_sent_at'
> {
  return {
    ...shift,
    acceptance_status: null,
    acceptance_decided_at: null,
    acceptance_decided_by: null,
    acceptance_note: null,
    auto_accept_reason: null,
    auto_accept_warning_sent_at: null,
  };
}

// ---------------------------------------------------------------------------
// Rota labour cost + sales target summary
// ---------------------------------------------------------------------------

function hiddenSalesTargets(days: string[]) {
  return Object.fromEntries(days.map(day => [day, {
    salesTarget: null,
    salesTargetSource: 'hidden' as const,
    salesTargetReason: null,
  }])) as Record<string, Pick<RotaDaySummaryTotal, 'salesTarget' | 'salesTargetSource' | 'salesTargetReason'>>;
}

function isMissingOptionalTargetOverridesRelation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const message = error.message?.toLowerCase() ?? '';
  return error.code === '42P01' || error.code === 'PGRST205' || message.includes('cashup_target_overrides');
}

export async function getRotaSummaryForWeek(
  weekStart: string,
  days: string[],
  employees: RotaEmployee[],
): Promise<{ success: true; data: RotaSummary; canViewSpend: boolean; canViewSalesTargets: boolean; canEditSalesTargets: boolean } | { success: false; error: string }> {
  const canView = await checkUserPermission('rota', 'view');
  if (!canView) return { success: false, error: 'Permission denied' };

  if (!days.length) return { success: false, error: 'No visible rota days provided' };

  const [canViewSpend, canViewSalesTargets, canEditSalesTargets, settings, payrollPeriod] = await Promise.all([
    checkUserPermission('payroll', 'view'),
    checkUserPermission('cashing_up', 'view'),
    checkUserPermission('cashing_up', 'edit'),
    loadRotaSettings(),
    getPayrollPeriodForDate(weekStart),
  ]);

  const supabase = await createClient();
  const summaryStart = [payrollPeriod.start, days[0]].sort()[0];
  const summaryEnd = [payrollPeriod.end, days[days.length - 1]].sort().at(-1)!;

  const { data: summaryShifts, error: shiftsError } = await supabase
    .from('rota_shifts')
    .select('employee_id, shift_date, start_time, end_time, unpaid_break_minutes, is_overnight, is_open_shift, status, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time')
    .gte('shift_date', summaryStart)
    .lte('shift_date', summaryEnd);

  if (shiftsError) return { success: false, error: shiftsError.message };

  let site: { id: string; name: string | null } | null = null;
  let salesTargets: Record<string, Pick<RotaDaySummaryTotal, 'salesTarget' | 'salesTargetSource' | 'salesTargetReason'>> = hiddenSalesTargets(days);

  if (canViewSalesTargets) {
    const { data: siteRow } = await supabase
      .from('sites')
      .select('id, name')
      .limit(1)
      .maybeSingle();

    if (siteRow?.id) {
      site = { id: siteRow.id, name: siteRow.name ?? null };
      const dayOfWeeks = [...new Set(days.map(dayOfWeekForIsoDate))];
      const [defaultTargetResult, overrideResult, actualResult] = await Promise.all([
        supabase
          .from('cashup_targets')
          .select('day_of_week, target_amount, effective_from')
          .eq('site_id', siteRow.id)
          .in('day_of_week', dayOfWeeks)
          .lte('effective_from', days[days.length - 1])
          .order('effective_from', { ascending: false }),
        supabase
          .from('cashup_target_overrides')
          .select('target_date, target_amount, reason')
          .eq('site_id', siteRow.id)
          .gte('target_date', days[0])
          .lte('target_date', days[days.length - 1]),
        supabase
          .from('cashup_sessions')
          .select('session_date, total_counted_amount, status')
          .eq('site_id', siteRow.id)
          // A voided cash-up is out of every total (BK-219).
          .is('voided_at', null)
          .gte('session_date', days[0])
          .lte('session_date', days[days.length - 1]),
      ]);

      if (defaultTargetResult.error) return { success: false, error: defaultTargetResult.error.message };
      if (overrideResult.error && !isMissingOptionalTargetOverridesRelation(overrideResult.error)) {
        return { success: false, error: overrideResult.error.message };
      }
      if (actualResult.error) return { success: false, error: actualResult.error.message };

      salesTargets = resolveSalesTargets(
        days,
        (defaultTargetResult.data ?? []).map(row => ({
          day_of_week: row.day_of_week,
          target_amount: row.target_amount,
          effective_from: row.effective_from,
        })),
        (overrideResult.error ? [] : (overrideResult.data ?? [])).map(row => ({
          target_date: row.target_date,
          target_amount: row.target_amount,
          reason: row.reason ?? null,
        })),
        (actualResult.data ?? []) as RotaCashupActualRow[],
      );
    }
  }

  let rateContext: RotaRateContext | null = null;

  if (canViewSpend) {
    const admin = createAdminClient();
    const employeeIds = [
      ...new Set(
        ((summaryShifts ?? []) as RotaSummaryShift[])
          .map(shift => shift.employee_id)
          .filter((employeeId): employeeId is string => Boolean(employeeId)),
      ),
    ];

    const [
      paySettingsResult,
      rateOverridesResult,
      ageBandsResult,
      bandRatesResult,
      employeesResult,
    ] = await Promise.all([
      employeeIds.length
        ? admin.from('employee_pay_settings').select('employee_id, pay_type').in('employee_id', employeeIds)
        : Promise.resolve({ data: [], error: null }),
      employeeIds.length
        ? admin
            .from('employee_rate_overrides')
            .select('employee_id, hourly_rate, effective_from')
            .in('employee_id', employeeIds)
            .order('employee_id')
            .order('effective_from', { ascending: false })
        : Promise.resolve({ data: [], error: null }),
      admin.from('pay_age_bands').select('id, min_age, max_age').eq('is_active', true),
      admin
        .from('pay_band_rates')
        .select('band_id, hourly_rate, effective_from')
        .order('band_id')
        .order('effective_from', { ascending: false }),
      employeeIds.length
        ? admin.from('employees').select('employee_id, date_of_birth').in('employee_id', employeeIds)
        : Promise.resolve({ data: [], error: null }),
    ]);

    const failedRateLoad = [paySettingsResult, rateOverridesResult, ageBandsResult, bandRatesResult, employeesResult]
      .find(result => result.error);
    if (failedRateLoad?.error) return { success: false, error: failedRateLoad.error.message };

    const salaryEmployeeIds = new Set(
      (paySettingsResult.data ?? [])
        .filter(row => row.pay_type === 'salaried')
        .map(row => row.employee_id),
    );
    const dobMap = new Map<string, string>();
    for (const row of employeesResult.data ?? []) {
      if (row.date_of_birth) dobMap.set(row.employee_id, row.date_of_birth);
    }

    rateContext = {
      salaryEmployeeIds,
      dobMap,
      rateOverrides: (rateOverridesResult.data ?? []) as RotaRateContext['rateOverrides'],
      ageBands: (ageBandsResult.data ?? []) as RotaRateContext['ageBands'],
      bandRates: (bandRatesResult.data ?? []) as RotaRateContext['bandRates'],
    };
  }

  const summary = buildRotaSummary({
    site,
    payrollPeriod,
    weekDays: days,
    periodShifts: (summaryShifts ?? []) as RotaSummaryShift[],
    employees,
    salesTargets,
    targetPercent: settings.wageTargetPercent,
    rateContext,
  });

  return {
    success: true,
    data: summary,
    canViewSpend,
    canViewSalesTargets,
    canEditSalesTargets,
  };
}

const UpsertRotaSalesTargetOverrideSchema = z.object({
  siteId: z.string().uuid(),
  targetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  targetAmount: z.number().min(0).max(9999999),
  reason: z.string().max(200).nullable().optional(),
});

export async function upsertRotaSalesTargetOverride(input: z.infer<typeof UpsertRotaSalesTargetOverrideSchema>): Promise<
  { success: true; data: { site_id: string; target_date: string; target_amount: number; reason: string | null } } | { success: false; error: string }
> {
  const canEdit = await checkUserPermission('cashing_up', 'edit');
  if (!canEdit) return { success: false, error: 'Permission denied' };

  const parsed = UpsertRotaSalesTargetOverrideSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.errors[0]?.message ?? 'Invalid target override' };

  const supabase = await createClient();
  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const { data, error } = await supabase
    .from('cashup_target_overrides')
    .upsert({
      site_id: parsed.data.siteId,
      target_date: parsed.data.targetDate,
      target_amount: parsed.data.targetAmount,
      reason: parsed.data.reason?.trim() || null,
      created_by: user.id,
      updated_by: user.id,
    }, { onConflict: 'site_id,target_date' })
    .select('site_id, target_date, target_amount, reason')
    .single();

  if (error) return { success: false, error: error.message };

  void logAuditEvent({
    user_id: user.id,
    operation_type: 'update',
    resource_type: 'cashup_target_override',
    resource_id: `${parsed.data.siteId}:${parsed.data.targetDate}`,
    operation_status: 'success',
    new_values: {
      target_date: parsed.data.targetDate,
      target_amount: parsed.data.targetAmount,
      reason: parsed.data.reason ?? null,
    },
  });

  revalidatePath('/rota');
  revalidatePath('/cashing-up');
  revalidatePath('/cashing-up/dashboard');
  revalidatePath('/cashing-up/weekly');
  revalidateTag('dashboard', { expire: 0 });

  return {
    success: true,
    data: {
      site_id: data.site_id,
      target_date: data.target_date,
      target_amount: Number(data.target_amount),
      reason: data.reason ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// Create a shift
// ---------------------------------------------------------------------------

const CreateShiftSchema = z.object({
  weekId: z.string().uuid(),
  employeeId: z.string().uuid().nullable().optional(),
  isOpenShift: z.boolean().default(false),
  templateId: z.string().uuid().nullable().optional(),
  name: z.string().nullable().optional(),
  shiftDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).transform(t => t.slice(0, 5)),
  endTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).transform(t => t.slice(0, 5)),
  unpaidBreakMinutes: z.number().int().min(0).default(0),
  department: z.string().min(1),
  notes: z.string().nullable().optional(),
  isOvernight: z.boolean().default(false),
  rateMultiplier: z.number().min(1).max(3).nullable().optional(),
  rateOverride: z.number().positive().max(100).nullable().optional(),
  premiumReason: z.string().max(200).nullable().optional(),
  premiumStartTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).transform(t => t.slice(0, 5)).nullable().optional(),
  premiumEndTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).transform(t => t.slice(0, 5)).nullable().optional(),
}).refine(
  d => d.isOpenShift || !!d.employeeId,
  { message: 'employeeId is required unless isOpenShift is true', path: ['employeeId'] },
);

export async function createShift(input: z.infer<typeof CreateShiftSchema>): Promise<
  { success: true; data: RotaShift } | { success: false; error: string }
> {
  const canCreate = await checkUserPermission('rota', 'create');
  if (!canCreate) return { success: false, error: 'Permission denied' };

  const parsed = CreateShiftSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.message };

  const supabase = await createClient();
  const { user } = await getCurrentUser();

  const { data: week, error: weekError } = await supabase
    .from('rota_weeks')
    .select('week_start')
    .eq('id', parsed.data.weekId)
    .single();

  if (weekError || !week) return { success: false, error: 'Rota week not found' };

  const weekStart = week.week_start as string;
  const weekEnd = addDaysIso(weekStart, 6);
  if (parsed.data.shiftDate < weekStart || parsed.data.shiftDate > weekEnd) {
    return { success: false, error: `Shift date must be within this rota week (${weekStart} to ${weekEnd})` };
  }

  // The flag follows the times, whatever the client sent.
  const createIsOvernight = overnightFromTimes(parsed.data.startTime, parsed.data.endTime);

  // Validate the RAW premium input (before normalisation) so a window supplied
  // without a rate is reported rather than silently dropped.
  const windowError = validatePremiumWindow(
    {
      rateMultiplier: parsed.data.rateMultiplier ?? null,
      rateOverride: parsed.data.rateOverride ?? null,
      premiumStartTime: parsed.data.premiumStartTime ?? null,
      premiumEndTime: parsed.data.premiumEndTime ?? null,
    },
    parsed.data.startTime,
    parsed.data.endTime,
    createIsOvernight,
  );
  if (windowError) return { success: false, error: windowError };

  const premium = normaliseShiftPremium(parsed.data);

  // The write goes through the leave guard, which refuses outright if this puts
  // somebody on shift during approved leave and marks the week dirty itself.
  const admin = createAdminClient();
  const written = await writeShiftsWithLeaveGuard(admin, [{
    ref: 'shift',
    values: {
      week_id: parsed.data.weekId,
      employee_id: parsed.data.isOpenShift ? null : (parsed.data.employeeId ?? null),
      is_open_shift: parsed.data.isOpenShift,
      template_id: parsed.data.templateId ?? null,
      name: parsed.data.name ?? null,
      shift_date: parsed.data.shiftDate,
      start_time: parsed.data.startTime,
      end_time: parsed.data.endTime,
      unpaid_break_minutes: parsed.data.unpaidBreakMinutes,
      department: parsed.data.department,
      notes: parsed.data.notes ?? null,
      is_overnight: createIsOvernight,
      ...premium,
      ...initialAcceptanceForShift({
        employee_id: parsed.data.isOpenShift ? null : (parsed.data.employeeId ?? null),
        is_open_shift: parsed.data.isOpenShift,
        status: 'scheduled',
        shift_date: parsed.data.shiftDate,
        start_time: parsed.data.startTime,
      }),
      created_by: user?.id ?? null,
    },
  }]);

  if (!written.success) return { success: false, error: written.error };

  const newShiftId = written.shiftIdsByRef.get('shift');
  if (!newShiftId) return { success: false, error: 'The shift could not be saved' };

  const { data, error } = await admin
    .from('rota_shifts')
    .select('*')
    .eq('id', newShiftId)
    .single();

  if (error || !data) return { success: false, error: error?.message ?? 'The shift could not be saved' };

  // Fire-and-forget: audit logging failure should not block the operation
  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'create',
    resource_type: 'rota_shift',
    resource_id: data.id,
    operation_status: 'success',
    new_values: { employee_id: parsed.data.employeeId, shift_date: parsed.data.shiftDate, department: parsed.data.department },
  });

  revalidatePath('/rota');
  return { success: true, data: data as RotaShift };
}

// ---------------------------------------------------------------------------
// Update a shift
// ---------------------------------------------------------------------------

export async function updateShift(
  shiftId: string,
  updates: Partial<Pick<RotaShift,
    | 'name' | 'start_time' | 'end_time' | 'unpaid_break_minutes' | 'notes' | 'status' | 'is_overnight' | 'department'
    | 'rate_multiplier' | 'rate_override' | 'premium_reason' | 'premium_start_time' | 'premium_end_time'
  >>,
  options: {
    /**
     * The shift's updated_at as the editor last loaded it. When given, the save is
     * refused if somebody else has changed the shift since, instead of silently
     * overwriting their edit.
     */
    expectedUpdatedAt?: string | null;
  } = {},
): Promise<{ success: true; data: RotaShift; warning?: string } | { success: false; error: string }> {
  const canEdit = await checkUserPermission('rota', 'edit');
  if (!canEdit) return { success: false, error: 'Permission denied' };

  const supabase = await createClient();
  const { user } = await getCurrentUser();

  const { data: current, error: currentError } = await supabase
    .from('rota_shifts')
    .select('id, employee_id, is_open_shift, status, shift_date, name, start_time, end_time, unpaid_break_minutes, department, notes, is_overnight, acceptance_status, acceptance_decided_at, acceptance_decided_by, acceptance_note, auto_accept_reason, auto_accept_warning_sent_at, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time, updated_at')
    .eq('id', shiftId)
    .single();

  if (currentError || !current) return { success: false, error: 'Shift not found' };

  // Fail fast with the friendly message; the guarded RPC re-checks updated_at
  // inside its transaction, so a change landing after this read is still caught.
  const expectedUpdatedAt = options.expectedUpdatedAt ?? null;
  if (
    expectedUpdatedAt &&
    current.updated_at &&
    new Date(current.updated_at as string).getTime() !== new Date(expectedUpdatedAt).getTime()
  ) {
    return { success: false, error: SHIFT_CHANGED_BY_SOMEONE_ELSE };
  }

  const currentValues = current as Record<string, unknown>;

  // is_overnight follows the effective times whenever the times (or the flag) are
  // being edited, so the stored flag can never disagree with them.
  if ('start_time' in updates || 'end_time' in updates || 'is_overnight' in updates) {
    updates = {
      ...updates,
      is_overnight: overnightFromTimes(
        (updates.start_time ?? current.start_time) as string,
        (updates.end_time ?? current.end_time) as string,
      ),
    };
  }

  // Premium: any of the five columns present in `updates` means the manager is
  // editing the premium. Re-validate the window against the effective (possibly
  // just-edited) shift times, normalise so a rate cleared to none also clears
  // the reason + window, and only flag a real change (so an unchanged re-save
  // doesn't needlessly churn payroll approvals).
  //
  // Sessions no longer inherit shift premium: an un-overridden session resolves
  // its premium LIVE from the linked shift in payroll/portal, so there is nothing
  // to copy down. Session premium columns now mean ONLY an explicit manager
  // override. We therefore never write premium onto timeclock_sessions here.
  const editsPremium = PREMIUM_SHIFT_COLUMNS.some(col => col in updates);
  let premiumChanged = false;
  if (editsPremium) {
    const effStart = (updates.start_time ?? current.start_time) as string;
    const effEnd = (updates.end_time ?? current.end_time) as string;
    const effOvernight = (updates.is_overnight ?? current.is_overnight) as boolean;
    const normalised = normaliseShiftPremium({
      rateMultiplier: (('rate_multiplier' in updates ? updates.rate_multiplier : current.rate_multiplier) ?? null) as number | null,
      rateOverride: (('rate_override' in updates ? updates.rate_override : current.rate_override) ?? null) as number | null,
      premiumReason: (('premium_reason' in updates ? updates.premium_reason : current.premium_reason) ?? null) as string | null,
      premiumStartTime: (('premium_start_time' in updates ? updates.premium_start_time : current.premium_start_time) ?? null) as string | null,
      premiumEndTime: (('premium_end_time' in updates ? updates.premium_end_time : current.premium_end_time) ?? null) as string | null,
    });
    const windowError = validatePremiumWindow(
      { rateMultiplier: normalised.rate_multiplier, rateOverride: normalised.rate_override, premiumStartTime: normalised.premium_start_time, premiumEndTime: normalised.premium_end_time },
      effStart,
      effEnd,
      effOvernight,
    );
    if (windowError) return { success: false, error: windowError };

    // The modal supplies window times as "HH:mm" while the DB `time` columns come
    // back as "HH:mm:ss" — normalise both to "HH:mm" so a genuine no-op re-save of a
    // windowed shift does NOT falsely flag a change and needlessly drop the frozen
    // payroll approval snapshot.
    const hhmm = (t: unknown): string | null => (t == null ? null : String(t).slice(0, 5));
    premiumChanged =
      Number(normalised.rate_multiplier ?? 0) !== Number((current.rate_multiplier as number | null) ?? 0) ||
      Number(normalised.rate_override ?? 0) !== Number((current.rate_override as number | null) ?? 0) ||
      (normalised.premium_reason ?? null) !== ((current.premium_reason as string | null) ?? null) ||
      hhmm(normalised.premium_start_time) !== hhmm(current.premium_start_time) ||
      hhmm(normalised.premium_end_time) !== hhmm(current.premium_end_time);

    // Overwrite the premium keys in `updates` with the fully-normalised set so
    // all five columns move together.
    Object.assign(updates, normalised);
  }

  const updatePayload: Record<string, unknown> = { ...updates };
  const resetsAcceptance = Object.keys(updates).some(key => ACCEPTANCE_RESET_FIELDS.has(key));
  if (resetsAcceptance) {
    Object.assign(updatePayload, initialAcceptanceForShift({
      employee_id: current.employee_id as string | null,
      is_open_shift: current.is_open_shift as boolean,
      status: (updates.status ?? current.status) as string,
      shift_date: current.shift_date as string,
      start_time: (updates.start_time ?? current.start_time) as string,
    }));
  }

  // The guard checks the row this update WOULD produce, so an edit that only
  // moves the date is still checked against the employee already on the shift.
  // It marks the week dirty in the same transaction, so there is no separate
  // flag update here any more.
  const admin = createAdminClient();
  const written = await writeShiftsWithLeaveGuard(admin, [{
    ref: 'shift',
    shiftId,
    values: updatePayload,
    expectedUpdatedAt,
  }]);

  if (!written.success) return { success: false, error: written.error };

  const { data, error } = await admin
    .from('rota_shifts')
    .select('*')
    .eq('id', shiftId)
    .single();

  if (error || !data) return { success: false, error: error?.message ?? 'The shift could not be saved' };

  // Editing an open shift into a cancelled or sick one kills any outstanding
  // requests to pick it up.
  if (current.is_open_shift && data.status !== 'scheduled') {
    await closePendingOpenShiftRequests(shiftId, user?.id, 'Shift is no longer running');
  }

  // When the premium genuinely changed, any frozen payroll approval covering the
  // shift date is now stale — payroll resolves premium live from the shift, so we
  // drop the snapshot and let it recompute. We do NOT touch timeclock_sessions.
  // The shift is saved either way. If the approval could not be cleared (the period lookup or a
  // delete failed, already logged at error level) the manager is warned, not refused: the
  // approved payroll figures for that month are now out of date until payroll is re-approved.
  let warning: string | undefined;
  if (premiumChanged) {
    const shiftDate = (data.shift_date ?? current.shift_date) as string | null;
    if (shiftDate) {
      const approvalsCleared = await clearPayrollApprovalsForDate(admin, shiftDate, { shiftId });
      if (!approvalsCleared) {
        warning = payrollApprovalNotClearedWarning('The shift was saved', shiftDate);
      }
      // Audit the snapshot deletion so the invalidation is traceable to the
      // shift-premium change that caused it.
      void logAuditEvent({
        user_id: user?.id,
        operation_type: 'update',
        resource_type: 'payroll_approval',
        resource_id: shiftDate,
        operation_status: approvalsCleared ? 'success' : 'failure',
        additional_info: {
          reason: 'invalidated by shift-premium change',
          shift_id: shiftId,
          shift_date: shiftDate,
        },
      });
    }
  }

  // Fire-and-forget: audit logging failure should not block the operation
  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'update',
    resource_type: 'rota_shift',
    resource_id: shiftId,
    operation_status: 'success',
    old_values: pickChangedValues(currentValues, Object.keys(updatePayload)),
    new_values: updatePayload,
  });

  revalidatePath('/rota');
  revalidatePath('/rota/reassign');
  revalidatePath('/rota/timeclock');
  return { success: true, data: data as RotaShift, ...(warning ? { warning } : {}) };
}

// ---------------------------------------------------------------------------
// Delete a shift
// ---------------------------------------------------------------------------

export async function deleteShift(shiftId: string): Promise<
  { success: true } | { success: false; error: string }
> {
  const canDelete = await checkUserPermission('rota', 'delete');
  if (!canDelete) return { success: false, error: 'Permission denied' };

  const supabase = await createClient();
  const { user } = await getCurrentUser();

  // Fetch to get week_id before deleting
  const { data: shift } = await supabase
    .from('rota_shifts')
    .select('week_id, employee_id, shift_date')
    .eq('id', shiftId)
    .single();

  const { error } = await supabase
    .from('rota_shifts')
    .delete()
    .eq('id', shiftId);

  if (error) return { success: false, error: error.message };

  if (shift?.week_id) {
    await settleWrite(
      supabase
        .from('rota_weeks')
        .update({ has_unpublished_changes: true })
        .eq('id', shift.week_id)
        .eq('status', 'published'),
      { table: 'rota_weeks', what: 'Flagging the week as having unpublished changes', ids: { weekId: shift.week_id } },
    );
  }

  // Fire-and-forget: audit logging failure should not block the operation
  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'delete',
    resource_type: 'rota_shift',
    resource_id: shiftId,
    operation_status: 'success',
    old_values: { employee_id: shift?.employee_id, shift_date: shift?.shift_date },
  });

  revalidatePath('/rota');
  return { success: true };
}

// ---------------------------------------------------------------------------
// Mark shift as Couldn't Work
// ---------------------------------------------------------------------------

const MarkShiftSickSchema = z.object({
  shiftId: z.string().min(1),
  reason: z.string().trim().min(1, "Couldn't Work reason is required").max(500, "Couldn't Work reason must be 500 characters or fewer"),
});

const MarkEmployeeCouldntWorkSchema = z.object({
  weekId: z.string().uuid(),
  employeeId: z.string().uuid(),
  shiftDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().min(1, "Couldn't Work reason is required").max(500, "Couldn't Work reason must be 500 characters or fewer"),
});

export async function markShiftSick(shiftId: string, reason: string): Promise<
  { success: true; data: RotaShift } | { success: false; error: string }
> {
  const canEdit = await checkUserPermission('rota', 'edit');
  if (!canEdit) return { success: false, error: 'Permission denied' };

  const parsed = MarkShiftSickSchema.safeParse({ shiftId, reason });
  if (!parsed.success) return { success: false, error: parsed.error.errors[0]?.message ?? "Invalid Couldn't Work details" };

  const supabase = await createClient();

  let { data: current, error: fetchError } = await supabase
    .from('rota_shifts')
    .select('id, week_id, employee_id, shift_date, start_time, end_time, status, is_open_shift, sick_reason')
    .eq('id', parsed.data.shiftId)
    .single();

  if (fetchError && isMissingSickReasonColumn(fetchError)) {
    const fallback = await supabase
      .from('rota_shifts')
      .select('id, week_id, employee_id, shift_date, start_time, end_time, status, is_open_shift')
      .eq('id', parsed.data.shiftId)
      .single();

    current = fallback.data ? { ...fallback.data, sick_reason: null } : null;
    fetchError = fallback.error;
  }

  if (fetchError || !current) return { success: false, error: 'Shift not found' };
  if (current.is_open_shift || !current.employee_id) {
    return { success: false, error: "Open shifts cannot be marked as Couldn't Work" };
  }
  if (current.status === 'cancelled') {
    return { success: false, error: "Cancelled shifts cannot be marked as Couldn't Work" };
  }

  return markEmployeeCouldntWork({
    weekId: current.week_id,
    employeeId: current.employee_id,
    shiftDate: current.shift_date,
    reason: parsed.data.reason,
  });
}

export async function markEmployeeCouldntWork(input: z.infer<typeof MarkEmployeeCouldntWorkSchema>): Promise<
  { success: true; data: RotaShift } | { success: false; error: string }
> {
  const canEdit = await checkUserPermission('rota', 'edit');
  if (!canEdit) return { success: false, error: 'Permission denied' };

  const parsed = MarkEmployeeCouldntWorkSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.errors[0]?.message ?? "Invalid Couldn't Work details" };

  const supabase = await createClient();
  const { user } = await getCurrentUser();

  const { data: week, error: weekError } = await supabase
    .from('rota_weeks')
    .select('week_start')
    .eq('id', parsed.data.weekId)
    .single();

  if (weekError || !week) return { success: false, error: 'Rota week not found' };

  const weekStart = week.week_start as string;
  const weekEnd = addDaysIso(weekStart, 6);
  if (parsed.data.shiftDate < weekStart || parsed.data.shiftDate > weekEnd) {
    return { success: false, error: `Couldn't Work date must be within this rota week (${weekStart} to ${weekEnd})` };
  }

  const { data: existingSickShifts, error: existingSickError } = await supabase
    .from('rota_shifts')
    .select('id, sick_reason')
    .eq('week_id', parsed.data.weekId)
    .eq('employee_id', parsed.data.employeeId)
    .eq('shift_date', parsed.data.shiftDate)
    .eq('status', 'sick')
    .order('created_at');

  if (existingSickError) return { success: false, error: existingSickError.message };

  const existingSickShift = existingSickShifts?.[0] as { id: string; sick_reason: string | null } | undefined;
  let marker: RotaShift;
  let previousReason: string | null = null;
  let markerCreated = false;

  if (existingSickShift) {
    const { data: updated, error: updateError } = await supabase
      .from('rota_shifts')
      .update({ sick_reason: parsed.data.reason })
      .eq('id', existingSickShift.id)
      .select('*')
      .single();

    if (updateError) {
      if (isMissingSickReasonColumn(updateError)) {
        return { success: false, error: "Couldn't Work reasons require the latest rota database migration before records can be saved" };
      }
      return { success: false, error: updateError.message };
    }

    marker = updated as RotaShift;
    previousReason = existingSickShift.sick_reason ?? null;
  } else {
    const { data, error } = await supabase
      .from('rota_shifts')
      .insert({
        week_id: parsed.data.weekId,
        employee_id: parsed.data.employeeId,
        is_open_shift: false,
        template_id: null,
        name: "Couldn't Work",
        shift_date: parsed.data.shiftDate,
        start_time: '00:00',
        end_time: '00:00',
        unpaid_break_minutes: 0,
        department: 'bar',
        status: 'sick',
        sick_reason: parsed.data.reason,
        notes: null,
        is_overnight: false,
        created_by: user?.id,
      })
      .select('*')
      .single();

    if (error) {
      if (isMissingSickReasonColumn(error)) {
        return { success: false, error: "Couldn't Work reasons require the latest rota database migration before records can be saved" };
      }
      if (isUniqueConstraintViolation(error)) {
        return { success: false, error: "Couldn't Work has already been recorded for this employee and date" };
      }
      return { success: false, error: error.message };
    }

    marker = data as RotaShift;
    markerCreated = true;
  }

  const { data: shiftsToOpen, error: shiftsToOpenError } = await supabase
    .from('rota_shifts')
    .select('id, week_id, employee_id, shift_date, start_time, end_time, unpaid_break_minutes, department, notes, is_overnight, name')
    .eq('week_id', parsed.data.weekId)
    .eq('employee_id', parsed.data.employeeId)
    .eq('shift_date', parsed.data.shiftDate)
    .eq('status', 'scheduled')
    .eq('is_open_shift', false);

  if (shiftsToOpenError) return { success: false, error: shiftsToOpenError.message };

  const shiftIdsToOpen = [...new Set((shiftsToOpen ?? []).map(shift => shift.id as string))];
  if (shiftIdsToOpen.length > 0) {
    const reassignedAt = new Date().toISOString();
    const reassignmentReason = `Couldn't Work: ${parsed.data.reason}`;
    const admin = createAdminClient();

    await Promise.all((shiftsToOpen ?? []).map(shift =>
      recordCalendarCancellation(admin, shift as Parameters<typeof recordCalendarCancellation>[1], "Couldn't Work"),
    ));

    const { error: moveError } = await supabase
      .from('rota_shifts')
      .update({
        employee_id: null,
        is_open_shift: true,
        acceptance_status: null,
        acceptance_decided_at: null,
        acceptance_decided_by: null,
        acceptance_note: null,
        auto_accept_reason: null,
        auto_accept_warning_sent_at: null,
        reassigned_from_id: parsed.data.employeeId,
        reassigned_at: reassignedAt,
        reassigned_by: user?.id,
        reassignment_reason: reassignmentReason,
      })
      .in('id', shiftIdsToOpen);

    if (moveError) return { success: false, error: moveError.message };

    const { error: publishedSnapshotError } = await admin
      .from('rota_published_shifts')
      .update({
        employee_id: null,
        is_open_shift: true,
        acceptance_status: null,
        acceptance_decided_at: null,
        acceptance_decided_by: null,
        acceptance_note: null,
        auto_accept_reason: null,
        auto_accept_warning_sent_at: null,
        published_at: reassignedAt,
      })
      .in('id', shiftIdsToOpen);

    if (publishedSnapshotError) {
      return { success: false, error: `Couldn't Work was recorded and shifts were moved to open shifts, but the employee portal could not be updated: ${publishedSnapshotError.message}` };
    }

    void Promise.all((shiftsToOpen ?? []).map(shift => logAuditEvent({
      user_id: user?.id,
      operation_type: 'open_shift',
      resource_type: 'rota_shift',
      resource_id: shift.id as string,
      operation_status: 'success',
      old_values: {
        employee_id: parsed.data.employeeId,
        is_open_shift: false,
        status: 'scheduled',
      },
      new_values: {
        employee_id: null,
        is_open_shift: true,
        acceptance_status: null,
      },
      additional_info: {
        reason: reassignmentReason,
        sick_marker_shift_id: marker.id,
      },
    })));
  }

  const auditInfo = {
    action: 'mark_shift_sick',
    shift_id: marker.id,
    shift_date: parsed.data.shiftDate,
    start_time: '00:00',
    end_time: '00:00',
    sick_reason: parsed.data.reason,
    created_from_empty_cell: markerCreated,
    moved_shift_ids_to_open: shiftIdsToOpen,
  };

  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'mark_sick',
    resource_type: 'rota_shift',
    resource_id: marker.id,
    operation_status: 'success',
    old_values: markerCreated ? {} : { status: 'sick', sick_reason: previousReason },
    new_values: { status: 'sick', sick_reason: parsed.data.reason, employee_id: parsed.data.employeeId },
    additional_info: auditInfo,
  });

  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'update',
    resource_type: 'employee',
    resource_id: parsed.data.employeeId,
    operation_status: 'success',
    old_values: { rota_shift_status: markerCreated ? null : 'sick', sick_reason: previousReason },
    new_values: { rota_shift_status: 'sick', sick_reason: parsed.data.reason },
    additional_info: {
      ...auditInfo,
      fields_changed: ['rota_shift_status', 'sick_reason', 'open_shift_coverage'],
    },
  });

  await recordCouldntWorkReliabilityEvent({
    employeeId: parsed.data.employeeId,
    markerShift: {
      id: marker.id,
      week_id: marker.week_id,
      employee_id: parsed.data.employeeId,
      shift_date: parsed.data.shiftDate,
      start_time: '00:00',
      end_time: '00:00',
      department: marker.department,
      name: marker.name,
    },
    reason: parsed.data.reason,
    eventAt: (marker as Partial<RotaShift>).created_at ?? new Date().toISOString(),
    userId: user?.id,
    impactedShiftIds: shiftIdsToOpen,
  });

  revalidatePath('/rota');
  revalidatePath('/rota/hours');
  revalidatePath('/portal/shifts');
  revalidatePath(`/employees/${parsed.data.employeeId}`);
  return { success: true, data: marker };
}

// ---------------------------------------------------------------------------
// Reassign a shift to a different employee
// ---------------------------------------------------------------------------

async function reassignShift(
  shiftId: string,
  newEmployeeId: string,
  reason?: string,
): Promise<{ success: true; data: RotaShift } | { success: false; error: string }> {
  const canEdit = await checkUserPermission('rota', 'edit');
  if (!canEdit) return { success: false, error: 'Permission denied' };

  const supabase = await createClient();
  const { user } = await getCurrentUser();

  // Fetch current shift to capture original employee
  const { data: current, error: fetchError } = await supabase
    .from('rota_shifts')
    .select('*')
    .eq('id', shiftId)
    .single();

  if (fetchError || !current) return { success: false, error: 'Shift not found' };

  const { data, error } = await supabase
    .from('rota_shifts')
    .update({
      employee_id: newEmployeeId,
      is_open_shift: false,
      original_employee_id: current.original_employee_id ?? current.employee_id,
      reassigned_from_id: current.employee_id,
      reassigned_at: new Date().toISOString(),
      reassigned_by: user?.id,
      reassignment_reason: reason ?? null,
      ...initialAcceptanceForShift({
        employee_id: newEmployeeId,
        is_open_shift: false,
        status: current.status,
        shift_date: current.shift_date,
        start_time: current.start_time,
      }),
    })
    .eq('id', shiftId)
    .select('*')
    .single();

  if (error) return { success: false, error: error.message };

  await settleWrite(
    supabase
      .from('rota_weeks')
      .update({ has_unpublished_changes: true })
      .eq('id', current.week_id)
      .eq('status', 'published'),
    { table: 'rota_weeks', what: 'Flagging the week as having unpublished changes', ids: { weekId: current.week_id } },
  );

  // Fire-and-forget: audit logging failure should not block the operation
  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'reassign',
    resource_type: 'rota_shift',
    resource_id: shiftId,
    operation_status: 'success',
    old_values: { employee_id: current.employee_id },
    new_values: { employee_id: newEmployeeId, reason },
  });

  revalidatePath('/rota');
  return { success: true, data: data as RotaShift };
}

// ---------------------------------------------------------------------------
// Get shifts for a specific employee across published weeks
// ---------------------------------------------------------------------------

async function getEmployeeShifts(
  employeeId: string,
  fromDate: string,
  toDate: string,
): Promise<{ success: true; data: RotaShift[] } | { success: false; error: string }> {
  const supabase = await createClient();

  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const canView = await checkUserPermission('rota', 'view');
  if (!canView) {
    const { data: ownRecord } = await supabase
      .from('employees')
      .select('employee_id, status, employment_end_date')
      .eq('employee_id', employeeId)
      .eq('auth_user_id', user.id)
      .in('status', ['Active', 'Started Separation'])
      .maybeSingle();
    if (!ownRecord || !isCurrentStaff(ownRecord)) return { success: false, error: 'Permission denied' };
  }

  // Read from the published snapshot — only what was explicitly published is visible to staff
  const { data, error } = await supabase
    .from('rota_published_shifts')
    .select('*')
    .eq('employee_id', employeeId)
    .eq('status', 'scheduled')
    .or('acceptance_status.is.null,acceptance_status.in.(pending,accepted,auto_accepted)')
    .gte('shift_date', fromDate)
    .lte('shift_date', toDate)
    .order('shift_date')
    .order('start_time');

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as RotaShift[] };
}

// ---------------------------------------------------------------------------
// Open shifts visible to staff on the portal (published weeks only)
// ---------------------------------------------------------------------------

async function getOpenShiftsForPortal(
  fromDate: string,
  toDate: string,
): Promise<{ success: true; data: RotaShift[] } | { success: false; error: string }> {
  const supabase = await createClient();

  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const { data: ownRecord } = await supabase
    .from('employees')
    .select('employee_id, status, employment_end_date')
    .eq('auth_user_id', user.id)
    .in('status', ['Active', 'Started Separation'])
    .maybeSingle();
  if (!ownRecord || !isCurrentStaff(ownRecord)) return { success: false, error: 'Permission denied' };

  // Read from the published snapshot — only what was explicitly published is visible to staff
  const { data, error } = await supabase
    .from('rota_published_shifts')
    .select('*')
    .eq('is_open_shift', true)
    .eq('status', 'scheduled')
    .gte('shift_date', fromDate)
    .lte('shift_date', toDate)
    .order('shift_date')
    .order('start_time');

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as RotaShift[] };
}

const PortalShiftDecisionSchema = z.object({
  shiftId: z.string().uuid(),
});

const PortalShiftRejectSchema = z.object({
  shiftId: z.string().uuid(),
  note: z.string(),
});

const PortalOpenShiftRequestSchema = z.object({
  shiftId: z.string().uuid(),
  note: z.string().max(500).nullable().optional(),
});

async function setPublishedAndLiveAcceptance(
  shiftId: string,
  employeeId: string,
  acceptance: ReturnType<typeof initialAcceptanceForShift> | {
    acceptance_status: ShiftAcceptanceStatus;
    acceptance_decided_at: string;
    acceptance_decided_by: string;
    acceptance_note: string | null;
    auto_accept_reason: string | null;
    auto_accept_warning_sent_at?: string | null;
  },
): Promise<{ data: RotaShift | null; error: string | null }> {
  const admin = createAdminClient();
  const updatePayload = {
    acceptance_status: acceptance.acceptance_status,
    acceptance_decided_at: acceptance.acceptance_decided_at,
    acceptance_decided_by: acceptance.acceptance_decided_by,
    acceptance_note: acceptance.acceptance_note,
    auto_accept_reason: acceptance.auto_accept_reason,
    auto_accept_warning_sent_at: acceptance.auto_accept_warning_sent_at ?? null,
  };

  const { data, error: publishedUpdateError } = await admin
    .from('rota_published_shifts')
    .update(updatePayload)
    .eq('id', shiftId)
    .eq('employee_id', employeeId)
    .select('*')
    .maybeSingle();

  if (publishedUpdateError) return { data: null, error: publishedUpdateError.message };
  if (!data) return { data: null, error: null };

  const { error: liveUpdateError } = await admin
    .from('rota_shifts')
    .update(updatePayload)
    .eq('id', shiftId)
    .eq('employee_id', employeeId);

  if (liveUpdateError) {
    console.error('Failed to sync portal shift acceptance onto rota_shifts', {
      shiftId,
      employeeId,
      error: liveUpdateError.message,
    });
  }

  return { data: data as RotaShift, error: null };
}

export async function acceptPortalShift(shiftId: string): Promise<
  { success: true; data: RotaShift; message?: string } | { success: false; error: string }
> {
  const parsed = PortalShiftDecisionSchema.safeParse({ shiftId });
  if (!parsed.success) return { success: false, error: 'Invalid shift' };

  const supabase = await createClient();
  const { user } = await getCurrentUser();
  const employee = await getOwnPortalEmployee(supabase);
  if (!employee) return { success: false, error: 'Unauthorized' };

  const admin = createAdminClient();
  const { data: shift, error } = await admin
    .from('rota_published_shifts')
    .select('*')
    .eq('id', parsed.data.shiftId)
    .eq('employee_id', employee.employee_id)
    .eq('is_open_shift', false)
    .eq('status', 'scheduled')
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!shift) return { success: false, error: 'Shift not found' };

  if (shift.acceptance_status === 'accepted' || shift.acceptance_status === 'auto_accepted') {
    return { success: true, data: shift as RotaShift };
  }

  const now = new Date();
  const insideCutoff = isInsideAcceptanceCutoff(shift.shift_date, shift.start_time, now);
  const withinGrace = isInsideLatePublishGrace(shift as LatePublishGraceShift, now);
  // D13: a shift published late is not auto-accepted, so somebody who accepts it
  // inside their 48-hour window has genuinely chosen it. Recording that as an
  // auto-acceptance would be untrue and would feed the reliability score wrongly.
  const autoAccepted = insideCutoff && !withinGrace;
  const nextAcceptance = autoAccepted
    ? {
        acceptance_status: 'auto_accepted' as const,
        acceptance_decided_at: now.toISOString(),
        acceptance_decided_by: employee.employee_id,
        acceptance_note: null,
        auto_accept_reason: SHIFT_AUTO_ACCEPT_POLICY_NOTE,
        auto_accept_warning_sent_at: null,
      }
    : {
        acceptance_status: 'accepted' as const,
        acceptance_decided_at: now.toISOString(),
        acceptance_decided_by: employee.employee_id,
        acceptance_note: null,
        auto_accept_reason: null,
        auto_accept_warning_sent_at: null,
      };

  const updated = await setPublishedAndLiveAcceptance(parsed.data.shiftId, employee.employee_id, nextAcceptance);
  if (updated.error) return { success: false, error: updated.error };
  if (!updated.data) return { success: false, error: 'Shift not found' };

  void logAuditEvent({
    user_id: user?.id,
    operation_type: autoAccepted ? 'auto_accept' : 'accept',
    resource_type: 'rota_shift',
    resource_id: parsed.data.shiftId,
    operation_status: 'success',
    new_values: { acceptance_status: nextAcceptance.acceptance_status },
  });

  await recordShiftReliabilityEvent({
    eventType: autoAccepted ? 'shift_auto_accepted' : 'shift_accepted',
    employeeId: employee.employee_id,
    shift: shift as RotaShift,
    eventAt: nextAcceptance.acceptance_decided_at,
    source: autoAccepted ? 'portal_accept_inside_cutoff' : 'portal_accept',
    userId: user?.id,
    userEmail: user?.email ?? null,
    metadata: {
      acceptance_status: nextAcceptance.acceptance_status,
      inside_cutoff: insideCutoff,
      late_publish_grace: withinGrace,
    },
  });

  revalidatePath('/portal/shifts');
  revalidatePath(`/employees/${employee.employee_id}`);
  return {
    success: true,
    data: updated.data,
    ...(autoAccepted ? { message: 'This shift is inside the two-week cutoff and has been auto-accepted.' } : {}),
  };
}

export async function rejectPortalShift(input: z.infer<typeof PortalShiftRejectSchema>): Promise<
  { success: true; data: RotaShift | null; message?: string } | { success: false; error: string }
> {
  const parsed = PortalShiftRejectSchema.safeParse(input);
  if (!parsed.success) {
    const noteIssue = parsed.error.issues.find(issue => issue.path[0] === 'note');
    if (noteIssue) {
      return { success: false, error: 'Please add a reason for rejecting this shift.' };
    }
    return { success: false, error: 'Invalid shift' };
  }

  const rejectionReason = validateShiftRejectionReason(parsed.data.note);
  if (!rejectionReason.valid) {
    return { success: false, error: rejectionReason.error };
  }

  const supabase = await createClient();
  const { user } = await getCurrentUser();
  const employee = await getOwnPortalEmployee(supabase);
  if (!user || !employee) return { success: false, error: 'Unauthorized' };

  const admin = createAdminClient();
  const { data: shift, error } = await admin
    .from('rota_published_shifts')
    .select('*')
    .eq('id', parsed.data.shiftId)
    .eq('employee_id', employee.employee_id)
    .eq('is_open_shift', false)
    .eq('status', 'scheduled')
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!shift) return { success: false, error: 'Shift not found' };

  if (shift.acceptance_status === 'accepted' || shift.acceptance_status === 'auto_accepted') {
    return { success: false, error: 'This shift has already been accepted. Please contact Billy if you need to change it.' };
  }

  const now = new Date();
  const rejectedAt = now.toISOString();
  const rejectionNote = rejectionReason.reason;
  const insideCutoff = isInsideAcceptanceCutoff(shift.shift_date, shift.start_time, now);
  // D13: a shift the employee only saw inside the cutoff, because the week was
  // published late, is still theirs to turn down for 48 hours from that publish.
  // Outside that window the two-week policy stands and the shift auto-accepts.
  const withinGrace = isInsideLatePublishGrace(shift as LatePublishGraceShift, now);

  if (insideCutoff && !withinGrace) {
    const updated = await setPublishedAndLiveAcceptance(parsed.data.shiftId, employee.employee_id, {
      acceptance_status: 'auto_accepted',
      acceptance_decided_at: rejectedAt,
      acceptance_decided_by: employee.employee_id,
      acceptance_note: null,
      auto_accept_reason: SHIFT_AUTO_ACCEPT_POLICY_NOTE,
      auto_accept_warning_sent_at: null,
    });
    if (updated.error) return { success: false, error: updated.error };
    if (!updated.data) return { success: false, error: 'Shift not found' };

    await recordShiftReliabilityEvent({
      eventType: 'late_shift_rejection_attempt',
      employeeId: employee.employee_id,
      shift: shift as RotaShift,
      eventAt: rejectedAt,
      source: 'portal_reject_inside_cutoff',
      userId: user.id,
      userEmail: user.email ?? null,
      note: rejectionNote,
      metadata: {
        reason: 'inside_acceptance_cutoff',
        policy_note: SHIFT_AUTO_ACCEPT_POLICY_NOTE,
      },
    });

    await recordShiftReliabilityEvent({
      eventType: 'shift_auto_accepted',
      employeeId: employee.employee_id,
      shift: shift as RotaShift,
      eventAt: rejectedAt,
      source: 'portal_reject_inside_cutoff_auto_accept',
      userId: user.id,
      userEmail: user.email ?? null,
      metadata: {
        acceptance_status: 'auto_accepted',
        inside_cutoff: true,
        reason: SHIFT_AUTO_ACCEPT_POLICY_NOTE,
      },
    });

    revalidatePath(`/employees/${employee.employee_id}`);
    return {
      success: true,
      data: updated.data,
      message: 'This shift is inside the two-week cutoff and has been auto-accepted. Please contact Billy if you need to change it.',
    };
  }

  await recordCalendarCancellation(admin, shift as Parameters<typeof recordCalendarCancellation>[1], 'Rejected by staff');

  const openPayload = {
    employee_id: null,
    is_open_shift: true,
    acceptance_status: 'rejected',
    acceptance_decided_at: rejectedAt,
    acceptance_decided_by: employee.employee_id,
    acceptance_note: rejectionNote,
    auto_accept_reason: null,
    auto_accept_warning_sent_at: null,
    published_at: rejectedAt,
  };

  const { data: updated, error: publishedUpdateError } = await admin
    .from('rota_published_shifts')
    .update(openPayload)
    .eq('id', parsed.data.shiftId)
    .eq('employee_id', employee.employee_id)
    .select('*')
    .maybeSingle();

  if (publishedUpdateError) return { success: false, error: publishedUpdateError.message };

  const draftReopened = await settleWrite(
    admin
      .from('rota_shifts')
      .update({
        employee_id: null,
        is_open_shift: true,
        acceptance_status: 'rejected',
        acceptance_decided_at: rejectedAt,
        acceptance_decided_by: employee.employee_id,
        acceptance_note: rejectionNote,
        auto_accept_reason: null,
        auto_accept_warning_sent_at: null,
        reassigned_from_id: employee.employee_id,
        reassigned_at: rejectedAt,
        reassigned_by: user.id,
        reassignment_reason: `Rejected by staff: ${rejectionNote}`,
      })
      .eq('id', parsed.data.shiftId),
    { table: 'rota_shifts', what: 'Reopening the rejected shift on the live rota', ids: { shiftId: parsed.data.shiftId } },
  );

  if (!draftReopened) {
    // The published copy now says the shift is open while the draft still has this
    // employee on it, so the next publish would put them back on a shift they turned
    // down. Put the published copy back as it was, the same compensation the
    // acceptance cron uses, and tell them the rejection did not happen. The filters
    // match only the row this action just opened, so a later change is never undone.
    // The calendar cancellation recorded above is left alone: the feed ignores it
    // while the shift is still theirs, and deleting it could remove an older one.
    const restored = await settleWrite(
      admin
        .from('rota_published_shifts')
        .update({
          employee_id: shift.employee_id,
          is_open_shift: shift.is_open_shift,
          acceptance_status: shift.acceptance_status,
          acceptance_decided_at: shift.acceptance_decided_at,
          acceptance_decided_by: shift.acceptance_decided_by,
          acceptance_note: shift.acceptance_note,
          auto_accept_reason: shift.auto_accept_reason,
          auto_accept_warning_sent_at: shift.auto_accept_warning_sent_at,
          published_at: shift.published_at,
        })
        .eq('id', parsed.data.shiftId)
        .is('employee_id', null)
        .eq('published_at', rejectedAt),
      {
        table: 'rota_published_shifts',
        what: 'Restoring the published shift after the live rota refused the rejection',
        ids: { shiftId: parsed.data.shiftId },
        note: 'the published copy shows the shift as open while the live rota still has the employee on it',
      },
    );

    return {
      success: false,
      error: restored
        ? 'Your rejection did not go through, so the shift is still yours. Please try again.'
        : 'Your rejection did not go through. Please let Billy know so he can check the shift.',
    };
  }

  await recordShiftRejection(
    admin,
    shift as Parameters<typeof recordShiftRejection>[1],
    {
      employeeId: employee.employee_id,
      rejectedAt,
      rejectedBy: employee.employee_id,
      note: rejectionNote,
    },
  );

  const staffName = employeeDisplayName(employee);
  await sendRotaManagerAlert(admin, {
    emailType: 'shift_rejected',
    entityType: 'rota_shift',
    entityId: parsed.data.shiftId,
    subject: `Shift rejected: ${staffName} on ${shift.shift_date}`,
    html: buildShiftRejectedManagerEmailHtml(shiftEmailSummary(shift, staffName), rejectionNote),
    sentBy: user.id,
  });

  void logAuditEvent({
    user_id: user.id,
    operation_type: 'reject',
    resource_type: 'rota_shift',
    resource_id: parsed.data.shiftId,
    operation_status: 'success',
    old_values: { employee_id: employee.employee_id },
    new_values: { employee_id: null, is_open_shift: true, acceptance_status: 'rejected' },
  });

  await recordShiftReliabilityEvent({
    eventType: 'shift_rejected',
    employeeId: employee.employee_id,
    shift: shift as RotaShift,
    eventAt: rejectedAt,
    source: 'portal_reject',
    userId: user.id,
    userEmail: user.email ?? null,
    note: rejectionNote,
    metadata: {
      acceptance_status: 'rejected',
      opened_shift: true,
      inside_cutoff: insideCutoff,
      late_publish_grace: withinGrace,
    },
  });

  revalidatePath('/portal/shifts');
  revalidatePath('/rota');
  revalidatePath(`/employees/${employee.employee_id}`);
  return { success: true, data: updated as RotaShift | null };
}

export async function requestOpenShift(input: z.infer<typeof PortalOpenShiftRequestSchema>): Promise<
  { success: true; data: OpenShiftRequest } | { success: false; error: string }
> {
  const parsed = PortalOpenShiftRequestSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: 'Invalid shift request' };

  const supabase = await createClient();
  const { user } = await getCurrentUser();
  const employee = await getOwnPortalEmployee(supabase);
  if (!user || !employee) return { success: false, error: 'Unauthorized' };

  const admin = createAdminClient();
  const { data: shift, error: shiftError } = await admin
    .from('rota_published_shifts')
    .select('*')
    .eq('id', parsed.data.shiftId)
    .eq('is_open_shift', true)
    .eq('status', 'scheduled')
    .maybeSingle();

  if (shiftError) return { success: false, error: shiftError.message };
  if (!shift) return { success: false, error: 'Open shift not found' };

  // A manager could not approve it (src/lib/rota/last-working-day-guard.ts), so it is never asked.
  if (isPastLastWorkingDay(employee, shift.shift_date as string)) {
    return {
      success: false,
      error: `Your last working day is ${formatDate(employee.employment_end_date as string)}, so you cannot pick up a shift after it.`,
    };
  }

  const { data: request, error } = await admin
    .from('rota_open_shift_requests')
    .insert({
      shift_id: parsed.data.shiftId,
      employee_id: employee.employee_id,
      note: parsed.data.note?.trim() || null,
    })
    .select('*')
    .single();

  if (error) {
    if (error.code === '23505') return { success: false, error: 'You have already requested this shift' };
    return { success: false, error: error.message };
  }

  const openShiftRequest = request as OpenShiftRequest;
  const staffName = employeeDisplayName(employee);
  const subject = `Open shift request: ${staffName} on ${shift.shift_date}`;
  const approvalToken = createOpenShiftApprovalToken({
    v: 1,
    requestId: openShiftRequest.id,
    shiftId: parsed.data.shiftId,
    employeeId: employee.employee_id,
    requestedAt: openShiftRequest.requested_at,
    expected: {
      shiftDate: shift.shift_date as string,
      startTime: shift.start_time as string,
      endTime: shift.end_time as string,
      unpaidBreakMinutes: Number(shift.unpaid_break_minutes ?? 0),
      department: shift.department as string,
      isOvernight: Boolean(shift.is_overnight),
      name: (shift.name as string | null | undefined) ?? null,
    },
  });
  const autoAcceptUrl = `${getAppUrl()}/api/rota/open-shift-requests/approve?token=${encodeURIComponent(approvalToken)}`;
  const openRotaUrl = `${getAppUrl()}/rota?week=${encodeURIComponent(shift.shift_date as string)}&shift=${encodeURIComponent(parsed.data.shiftId)}`;
  const dayContext = await getOpenShiftRequestDayContext(admin, shift.shift_date as string);

  await sendRotaManagerAlert(admin, {
    emailType: 'open_shift_requested',
    entityType: 'rota_shift',
    entityId: parsed.data.shiftId,
    subject,
    html: buildOpenShiftRequestManagerEmailHtml(
      shiftEmailSummary(shift, staffName),
      parsed.data.note?.trim() || null,
      {
        autoAcceptUrl,
        openRotaUrl,
        dayContext,
      },
    ),
    sentBy: user.id,
  });

  revalidatePath('/portal/shifts');
  return { success: true, data: openShiftRequest };
}

// ---------------------------------------------------------------------------
// Move an existing shift to a new employee / date (within same week)
// ---------------------------------------------------------------------------

/**
 * A shift that is no longer open cannot be picked up, so any request still at
 * `pending` against it is dead. Left alone these never resolve: the approval RPC
 * is the only other writer and it is only reachable from the link in the manager
 * email, so every shift filled on the grid stranded its requests and the staff
 * who asked kept seeing "requested" indefinitely.
 */
async function closePendingOpenShiftRequests(
  shiftId: string,
  actorUserId: string | undefined,
  managerNote: string,
): Promise<void> {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const { data, error } = await admin
    .from('rota_open_shift_requests')
    .update({
      status: 'declined',
      decided_at: now,
      decided_by: actorUserId ?? null,
      manager_note: managerNote,
      updated_at: now,
    })
    .eq('shift_id', shiftId)
    .eq('status', 'pending')
    .select('id');

  if (error || !data || data.length === 0) return;

  void logAuditEvent({
    user_id: actorUserId,
    operation_type: 'decline_open_shift_request',
    resource_type: 'rota_shift',
    resource_id: shiftId,
    operation_status: 'success',
    new_values: {
      status: 'declined',
      declined_request_ids: (data as Array<{ id: string }>).map(row => row.id),
    },
    additional_info: { reason: managerNote, source: 'shift_no_longer_open' },
  });

  revalidatePath('/portal/shifts');
}

export async function moveShift(
  shiftId: string,
  newEmployeeId: string | null, // null = make it an open shift
  newShiftDate: string,
  options: {
    /** The shift's updated_at as the grid last loaded it (see updateShift). */
    expectedUpdatedAt?: string | null;
  } = {},
): Promise<{ success: true; data: RotaShift } | { success: false; error: string }> {
  const canEdit = await checkUserPermission('rota', 'edit');
  if (!canEdit) return { success: false, error: 'Permission denied' };

  const supabase = await createClient();
  const { user } = await getCurrentUser();

  const { data: currentShift, error: shiftError } = await supabase
    .from('rota_shifts')
    .select('week_id, employee_id, shift_date, status, start_time, is_open_shift, updated_at')
    .eq('id', shiftId)
    .single();

  if (shiftError || !currentShift) return { success: false, error: 'Shift not found' };

  const expectedUpdatedAt = options.expectedUpdatedAt ?? null;
  if (
    expectedUpdatedAt &&
    currentShift.updated_at &&
    new Date(currentShift.updated_at as string).getTime() !== new Date(expectedUpdatedAt).getTime()
  ) {
    return { success: false, error: SHIFT_CHANGED_BY_SOMEONE_ELSE };
  }

  const { data: week, error: weekError } = await supabase
    .from('rota_weeks')
    .select('week_start')
    .eq('id', currentShift.week_id)
    .single();

  if (weekError || !week) return { success: false, error: 'Rota week not found' };

  const weekStart = week.week_start as string;
  const weekEnd = addDaysIso(weekStart, 6);
  if (newShiftDate < weekStart || newShiftDate > weekEnd) {
    return { success: false, error: `Shift date must stay within this rota week (${weekStart} to ${weekEnd})` };
  }

  // Dropping somebody onto a day they have approved leave for is refused here,
  // before the move lands. The grid used to save first and warn afterwards.
  const admin = createAdminClient();
  const written = await writeShiftsWithLeaveGuard(admin, [{
    ref: 'shift',
    shiftId,
    values: {
      employee_id: newEmployeeId,
      is_open_shift: newEmployeeId === null,
      shift_date: newShiftDate,
      ...initialAcceptanceForShift({
        employee_id: newEmployeeId,
        is_open_shift: newEmployeeId === null,
        status: currentShift.status,
        shift_date: newShiftDate,
        start_time: currentShift.start_time,
      }),
    },
    expectedUpdatedAt,
  }]);

  if (!written.success) return { success: false, error: written.error };

  const { data, error } = await admin
    .from('rota_shifts')
    .select('*')
    .eq('id', shiftId)
    .single();

  if (error || !data) return { success: false, error: error?.message ?? 'The shift could not be moved' };

  if (newEmployeeId && currentShift.is_open_shift) {
    await closePendingOpenShiftRequests(shiftId, user?.id, 'Shift was given to somebody else');
  }

  // Fire-and-forget: audit logging failure should not block the operation
  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'move',
    resource_type: 'rota_shift',
    resource_id: shiftId,
    operation_status: 'success',
    old_values: {
      employee_id: currentShift.employee_id,
      shift_date: currentShift.shift_date,
      is_open_shift: currentShift.is_open_shift,
    },
    new_values: { employee_id: newEmployeeId, shift_date: newShiftDate },
  });

  revalidatePath('/rota');
  revalidatePath('/rota/reassign');
  return { success: true, data: data as RotaShift };
}

// ---------------------------------------------------------------------------
// Auto-populate a week from scheduled templates
// Creates open shifts (or assigned shifts) for each template that has a day_of_week,
// skipping dates that already have a shift from that template.
// ---------------------------------------------------------------------------

export async function autoPopulateWeekFromTemplates(
  weekId: string,
): Promise<
  { success: true; created: number; opened: number; shifts: RotaShift[] } |
  { success: false; error: string }
> {
  const canEdit = await checkUserPermission('rota', 'edit');
  if (!canEdit) return { success: false, error: 'Permission denied' };

  const supabase = await createClient();

  // Parallelise: week, templates, existing shifts, and user auth all at once
  const [
    { data: week, error: weekError },
    { data: templates, error: tErr },
    { data: existing },
    { user },
  ] = await Promise.all([
    supabase.from('rota_weeks').select('week_start').eq('id', weekId).single(),
    supabase.from('rota_shift_templates').select('*').eq('is_active', true).not('day_of_week', 'is', null),
    supabase.from('rota_shifts').select('template_id, shift_date').eq('week_id', weekId),
    getCurrentUser(),
  ]);

  if (weekError || !week) return { success: false, error: 'Rota week not found' };
  if (tErr) return { success: false, error: tErr.message };
  if (!templates?.length) return { success: true, created: 0, opened: 0, shifts: [] };

  const dayList = Array.from({ length: 7 }, (_, i) => addDaysIso(week.week_start as string, i));

  const existingSet = new Set(
    (existing ?? []).map((s: { template_id: string | null; shift_date: string }) =>
      `${s.template_id}:${s.shift_date}`,
    ),
  );

  // Build all inserts first, then write them in one guarded round-trip (fixes N+1)
  const insertPayload: Record<string, unknown>[] = [];
  for (const t of templates) {
    if (t.day_of_week === null || t.day_of_week === undefined) continue;
    const dayIndex = t.day_of_week as number;
    if (dayIndex < 0 || dayIndex > 6) continue;
    const date = dayList[dayIndex];
    if (!date) continue;
    if (existingSet.has(`${t.id}:${date}`)) continue;

    insertPayload.push({
      week_id: weekId,
      employee_id: t.employee_id ?? null,
      is_open_shift: !t.employee_id,
      template_id: t.id,
      name: t.name as string,
      shift_date: date,
      start_time: (t.start_time as string).slice(0, 5),
      end_time: (t.end_time as string).slice(0, 5),
      unpaid_break_minutes: t.unpaid_break_minutes,
      department: t.department,
      is_overnight: overnightFromTimes(t.start_time as string, t.end_time as string),
      ...initialAcceptanceForShift({
        employee_id: t.employee_id ?? null,
        is_open_shift: !t.employee_id,
        status: 'scheduled',
        shift_date: date,
        start_time: (t.start_time as string).slice(0, 5),
      }),
      created_by: user?.id ?? null,
    });
  }

  if (insertPayload.length === 0) {
    return { success: true, created: 0, opened: 0, shifts: [] };
  }

  const admin = createAdminClient();

  // A template employee on approved leave loses the name, not the shift: the row
  // becomes an open shift so the week still shows the cover that is needed.
  const leaveAdjusted = await openTemplateRowsClashingWithLeave(admin, insertPayload);
  if ('error' in leaveAdjusted) return { success: false, error: leaveAdjusted.error };

  // Likewise for someone with no valid right to work check: the name goes, the shift stays.
  const rightToWorkAdjusted = await openTemplateRowsWithoutRightToWork(admin, leaveAdjusted.payload);
  if ('error' in rightToWorkAdjusted) return { success: false, error: rightToWorkAdjusted.error };

  // One guarded batch: anything the dry run above could not resolve comes back
  // together and the whole population is refused, so a manager fixes the week in
  // one pass rather than discovering the next clash on the next attempt.
  const written = await writeShiftsWithLeaveGuard(
    admin,
    rightToWorkAdjusted.payload.map((values, index) => ({ ref: String(index), values })),
  );

  if (!written.success) {
    return { success: false, error: `No shifts were added. ${written.error}` };
  }

  const insertedIds = [...written.shiftIdsByRef.values()];
  const { data: inserted, error: readError } = await admin
    .from('rota_shifts')
    .select('*')
    .in('id', insertedIds);

  if (readError) return { success: false, error: readError.message };

  const newShifts = (inserted ?? []) as RotaShift[];

  if (newShifts.length > 0) {
    revalidatePath('/rota');
  }

  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'create',
    resource_type: 'rota_week',
    resource_id: weekId,
    operation_status: 'success',
    additional_info: {
      action: 'auto_populate_from_templates',
      shifts_created: newShifts.length,
      shifts_opened: leaveAdjusted.opened + rightToWorkAdjusted.opened,
    },
  });

  return { success: true, created: newShifts.length, opened: leaveAdjusted.opened + rightToWorkAdjusted.opened, shifts: newShifts };
}

// ---------------------------------------------------------------------------
// Add specific shifts from selected templates
// User picks template + date combinations from the AddShiftsModal.
// Server re-checks for duplicates (race condition safety) then batch-inserts.
// ---------------------------------------------------------------------------

export type ShiftSelection = { templateId: string; date: string }; // date = ISO "YYYY-MM-DD"

export async function addShiftsFromTemplates(
  weekId: string,
  selections: ShiftSelection[],
): Promise<
  { success: true; created: number; skipped: number; opened: number; shifts: RotaShift[] } |
  { success: false; error: string }
> {
  const canEdit = await checkUserPermission('rota', 'edit');
  if (!canEdit) return { success: false, error: 'Permission denied' };
  if (!selections.length) return { success: false, error: 'No shifts selected' };

  const supabase = await createClient();

  const templateIds = [...new Set(selections.map(s => s.templateId))];

  const [
    { data: week, error: weekError },
    { data: templates, error: tErr },
    { data: existing },
    { user },
  ] = await Promise.all([
    supabase.from('rota_weeks').select('week_start').eq('id', weekId).single(),
    supabase.from('rota_shift_templates').select('*').in('id', templateIds),
    supabase.from('rota_shifts').select('template_id, shift_date').eq('week_id', weekId),
    getCurrentUser(),
  ]);

  if (weekError || !week) return { success: false, error: 'Rota week not found' };
  if (tErr) return { success: false, error: tErr.message };

  type ShiftTemplate = { id: string; name: string; start_time: string; end_time: string; unpaid_break_minutes: number; department: string; employee_id: string | null };
  const templateMap = new Map((templates ?? []).map((t: ShiftTemplate) => [t.id, t]));

  // Server-side deduplication key: templateId:date
  const existingSet = new Set(
    (existing ?? []).map((s: { template_id: string | null; shift_date: string }) =>
      `${s.template_id}:${s.shift_date}`,
    ),
  );

  const insertPayload: Record<string, unknown>[] = [];
  for (const sel of selections) {
    if (existingSet.has(`${sel.templateId}:${sel.date}`)) continue;
    const t = templateMap.get(sel.templateId);
    if (!t) continue;

    insertPayload.push({
      week_id: weekId,
      employee_id: t.employee_id ?? null,
      is_open_shift: !t.employee_id,
      template_id: t.id,
      name: t.name as string,
      shift_date: sel.date,
      start_time: (t.start_time as string).slice(0, 5),
      end_time: (t.end_time as string).slice(0, 5),
      unpaid_break_minutes: t.unpaid_break_minutes,
      department: t.department,
      is_overnight: overnightFromTimes(t.start_time as string, t.end_time as string),
      // Templates carry no premium yet (per-template premium is deferred, spec D7)
      // — insert nulls so the column list is explicit and future-proof.
      rate_multiplier: null,
      rate_override: null,
      premium_reason: null,
      premium_start_time: null,
      premium_end_time: null,
      ...initialAcceptanceForShift({
        employee_id: t.employee_id ?? null,
        is_open_shift: !t.employee_id,
        status: 'scheduled',
        shift_date: sel.date,
        start_time: (t.start_time as string).slice(0, 5),
      }),
      created_by: user?.id ?? null,
    });
  }

  // skipped = selections not in insertPayload (already existed server-side)
  const skipped = selections.length - insertPayload.length;

  if (insertPayload.length === 0) {
    return { success: true, created: 0, skipped, opened: 0, shifts: [] };
  }

  const admin = createAdminClient();

  // A template employee on approved leave loses the name, not the shift: the row
  // becomes an open shift so the selection still lands and the cover is visible.
  const leaveAdjusted = await openTemplateRowsClashingWithLeave(admin, insertPayload);
  if ('error' in leaveAdjusted) return { success: false, error: leaveAdjusted.error };

  // Likewise for someone with no valid right to work check: the name goes, the shift stays.
  const rightToWorkAdjusted = await openTemplateRowsWithoutRightToWork(admin, leaveAdjusted.payload);
  if ('error' in rightToWorkAdjusted) return { success: false, error: rightToWorkAdjusted.error };

  // One guarded batch, all or nothing, so anything the dry run above could not
  // resolve is reported together and none of it is half-written.
  const written = await writeShiftsWithLeaveGuard(
    admin,
    rightToWorkAdjusted.payload.map((values, index) => ({ ref: String(index), values })),
  );

  if (!written.success) {
    void logAuditEvent({
      user_id: user?.id,
      operation_type: 'create',
      resource_type: 'rota_week',
      resource_id: weekId,
      operation_status: 'failure',
      additional_info: { action: 'add_shifts_from_selection', error: written.error },
    });
    return { success: false, error: `No shifts were added. ${written.error}` };
  }

  const insertedIds = [...written.shiftIdsByRef.values()];
  const { data: inserted, error: readError } = await admin
    .from('rota_shifts')
    .select('*')
    .in('id', insertedIds);

  if (readError) return { success: false, error: readError.message };

  const newShifts = (inserted ?? []) as RotaShift[];

  if (newShifts.length > 0) {
    revalidatePath('/rota');
  }

  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'create',
    resource_type: 'rota_week',
    resource_id: weekId,
    operation_status: 'success',
    additional_info: {
      action: 'add_shifts_from_selection',
      shifts_created: newShifts.length,
      shifts_skipped: skipped,
      shifts_opened: leaveAdjusted.opened + rightToWorkAdjusted.opened,
    },
  });

  return { success: true, created: newShifts.length, skipped, opened: leaveAdjusted.opened + rightToWorkAdjusted.opened, shifts: newShifts };
}

// ---------------------------------------------------------------------------
// Active employees for the rota grid
// ---------------------------------------------------------------------------

export type RotaEmployee = {
  employee_id: string;
  first_name: string | null;
  last_name: string | null;
  preferred_name: string | null;
  job_title: string | null;
  max_weekly_hours: number | null;
  is_active: boolean;
  /**
   * Right to work, for current staff only (absent for former staff and when it could not be read).
   * `right_to_work_blocked`: no valid check and the rule bars them from new shifts and clock-in.
   * `right_to_work_warning`: no valid check but not barred (existing staff): the rota shows a badge.
   */
  right_to_work_blocked?: boolean;
  right_to_work_warning?: boolean;
};

export async function getActiveEmployeesForRota(weekStart?: string): Promise<
  { success: true; data: RotaEmployee[] } | { success: false; error: string }
> {
  const canView = await checkUserPermission('rota', 'view');
  if (!canView) return { success: false, error: 'Permission denied' };

  const supabase = await createClient();

  // Ordering stays on the legal first/last name so the grid keeps a stable,
  // predictable order even when someone's preferred name starts elsewhere. The week's shift
  // owners (for former employees still on this week) are read at the same time, not after.
  const [{ data: employees, error: empError }, weekShiftsResult] = await Promise.all([
    supabase
      .from('employees')
      .select('employee_id, first_name, last_name, preferred_name, job_title, separation_shift_policy, status, employment_end_date, onboarding_completed_at, created_at')
      .in('status', ['Active', 'Started Separation'])
      .order('first_name')
      .order('last_name'),
    weekStart
      ? supabase
          .from('rota_shifts')
          .select('employee_id')
          .gte('shift_date', weekStart)
          .lte('shift_date', addDaysIso(weekStart, 6))
          .eq('is_open_shift', false)
          .not('employee_id', 'is', null)
      : Promise.resolve({ data: [] as Array<{ employee_id: string | null }> }),
  ]);

  if (empError) return { success: false, error: empError.message };

  type EmpRow = { employee_id: string; first_name: string | null; last_name: string | null; preferred_name: string | null; job_title: string | null };
  type AssignableEmpRow = EmpRow & {
    separation_shift_policy?: string | null;
    status?: string | null;
    employment_end_date?: string | null;
    onboarding_completed_at?: string | null;
    created_at?: string | null;
  };
  // Someone on notice past their last working day has left: like a former employee, they show
  // below only on a week where they still have shifts, and cannot be given new ones.
  const activeList = ((employees ?? []) as AssignableEmpRow[])
    .filter(employee => employee.separation_shift_policy !== 'release_remaining' && isCurrentStaff(employee));
  const activeIds = new Set(activeList.map((e: { employee_id: string }) => e.employee_id));

  // If a week is provided, also include any former employees who have shifts that week
  let formerList: EmpRow[] = [];
  if (weekStart) {
    const weekShifts = weekShiftsResult.data;
    const formerIds = [...new Set(
      (weekShifts ?? [])
        .map((s: { employee_id: string | null }) => s.employee_id)
        .filter((id): id is string => id !== null && !activeIds.has(id))
    )];

    if (formerIds.length > 0) {
      const { data: formerEmployees } = await supabase
        .from('employees')
        .select('employee_id, first_name, last_name, preferred_name, job_title')
        .in('employee_id', formerIds)
        .order('first_name')
        .order('last_name');
      formerList = formerEmployees ?? [];
    }
  }

  const allIds = [...activeIds, ...formerList.map((e: EmpRow) => e.employee_id)];
  const settingsMap: Record<string, number | null> = {};
  if (allIds.length > 0) {
    const { data: settings } = await supabase
      .from('employee_pay_settings')
      .select('employee_id, max_weekly_hours')
      .in('employee_id', allIds);
    (settings ?? []).forEach((s: { employee_id: string; max_weekly_hours: number | null }) => {
      settingsMap[s.employee_id] = s.max_weekly_hours ?? null;
    });
  }

  // Right to work, one batched read for current staff. If it cannot be read the flags are left
  // off (no false alarm on the grid); the write paths refuse on their own read failing.
  const rightToWork = await loadRightToWorkVerdicts(createAdminClient(), activeList);

  const mapEmployee = (e: EmpRow, isActive: boolean): RotaEmployee => ({
    employee_id: e.employee_id,
    ...(isActive && rightToWork.ok
      ? (() => {
          const verdict = rightToWork.verdicts.get(e.employee_id);
          if (!verdict || verdict.status.state === 'valid') return {};
          return { right_to_work_blocked: verdict.blocked, right_to_work_warning: !verdict.blocked };
        })()
      : {}),
    first_name: e.first_name,
    last_name: e.last_name,
    preferred_name: e.preferred_name,
    job_title: e.job_title,
    max_weekly_hours: settingsMap[e.employee_id] ?? null,
    is_active: isActive,
  });

  return {
    success: true,
    data: [
      ...activeList.map((e: EmpRow) => mapEmployee(e, true)),
      ...formerList.map((e: EmpRow) => mapEmployee(e, false)),
    ],
  };
}

// ---------------------------------------------------------------------------
// Leave days for a week (overlay on rota grid)
// ---------------------------------------------------------------------------

export type LeaveDayWithRequest = {
  employee_id: string;
  leave_date: string;
  request_id: string;
  status: 'pending' | 'approved' | 'declined';
};

export async function getLeaveDaysForWeek(weekStart: string): Promise<
  { success: true; data: LeaveDayWithRequest[] } | { success: false; error: string }
> {
  const canView = await checkUserPermission('rota', 'view');
  if (!canView) return { success: false, error: 'Permission denied' };

  const supabase = await createClient();

  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 6);
  const weekEndStr = weekEnd.toISOString().split('T')[0];

  const { data, error } = await supabase
    .from('leave_days')
    .select('leave_date, request_id, leave_requests(employee_id, status)')
    .gte('leave_date', weekStart)
    .lte('leave_date', weekEndStr);

  if (error) return { success: false, error: error.message };

  // Supabase returns join as array when types are unresolved — normalise
  const rows = (data ?? []) as Array<{
    leave_date: string;
    request_id: string;
    leave_requests: { employee_id: string; status: string } | { employee_id: string; status: string }[] | null;
  }>;

  return {
    success: true,
    data: rows
      .map(d => {
        const lr = Array.isArray(d.leave_requests) ? d.leave_requests[0] : d.leave_requests;
        if (!lr) return null;
        return {
          employee_id: lr.employee_id,
          leave_date: d.leave_date,
          request_id: d.request_id,
          status: lr.status as LeaveDayWithRequest['status'],
        };
      })
      .filter((d): d is LeaveDayWithRequest => d !== null),
  };
}

// ---------------------------------------------------------------------------
// Publish a rota week
// ---------------------------------------------------------------------------

export async function publishRotaWeek(weekId: string): Promise<
  { success: true } | { success: false; error: string }
> {
  const canPublish = await checkUserPermission('rota', 'publish');
  if (!canPublish) return { success: false, error: 'Permission denied' };

  const supabase = await createClient();
  const { user } = await getCurrentUser();

  // Week metadata first: it decides first publish versus re-publish.
  const { data: weekRow, error: weekError } = await supabase
    .from('rota_weeks')
    .select('week_start, status')
    .eq('id', weekId)
    .single();

  if (weekError || !weekRow) return { success: false, error: 'Rota week not found' };

  const isRepublish = weekRow.status === 'published';

  // The live shifts, as they are right now. `updated_at` travels with them as
  // the basis publish_rota_week checks: if any of these rows move before the
  // transaction commits, the publish is refused rather than quietly dropping
  // somebody's edit. This read must match the function's own definition of the
  // live set, which is every shift in the week that is not cancelled.
  const { data: currentShifts, error: currentShiftsError } = await supabase
    .from('rota_shifts')
    .select('id, week_id, employee_id, shift_date, start_time, end_time, unpaid_break_minutes, department, status, notes, is_overnight, is_open_shift, name, acceptance_status, acceptance_decided_at, acceptance_decided_by, acceptance_note, auto_accept_reason, auto_accept_warning_sent_at, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time, updated_at')
    .eq('week_id', weekId)
    .neq('status', 'cancelled');

  if (currentShiftsError) return { success: false, error: currentShiftsError.message };

  // Nobody without a recorded right to work check goes out on a published rota. Every blocked
  // person in the week is named in one refusal. Open shifts have nobody to check, and the way
  // out is to give the shift to someone else or record the check.
  const publishRefusal = await shiftWithoutRightToWorkRefusal(
    createAdminClient(),
    (currentShifts ?? []).filter(shift => !shift.is_open_shift && shift.status !== 'sick').map(shift => shift.employee_id as string | null),
  );
  if (publishRefusal) return { success: false, error: publishRefusal };

  // rota_published_shifts has no write RLS policies for regular users
  // (intentional: only the system writes it), so the snapshot work runs on the
  // admin client.
  const admin = createAdminClient();

  // The snapshot staff can see right now, read BEFORE anything is replaced. It
  // does two jobs: it is the per-employee diff, so only staff whose shifts
  // actually changed are emailed, and it is the acceptance basis, so somebody
  // accepting or rejecting between this read and the commit makes the publish
  // fail instead of overwriting their decision.
  const { data: previousRows, error: previousError } = await admin
    .from('rota_published_shifts')
    .select('id, week_id, employee_id, shift_date, start_time, end_time, unpaid_break_minutes, department, status, notes, is_overnight, is_open_shift, name, acceptance_status, acceptance_decided_at, acceptance_decided_by, acceptance_note, auto_accept_reason, auto_accept_warning_sent_at, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time')
    .eq('week_id', weekId);

  if (previousError) return { success: false, error: previousError.message };

  const previousSnapshot = (previousRows ?? []) as RotaShift[];
  const previousPublishedShifts: DiffShiftRow[] = previousSnapshot.map(s => ({
    id: s.id,
    employee_id: s.employee_id,
    shift_date: s.shift_date,
    start_time: s.start_time,
    end_time: s.end_time,
    department: s.department,
    name: s.name,
    is_open_shift: s.is_open_shift,
    status: s.status,
  }));

  const currentSnapshot = (currentShifts ?? []) as RotaShift[];
  const previousById = new Map(previousSnapshot.map(s => [s.id, s]));
  const currentById = new Map(currentSnapshot.map(s => [s.id, s]));

  const scheduleChanged = (prev: RotaShift, curr: RotaShift): boolean => (
    prev.employee_id !== curr.employee_id ||
    prev.shift_date !== curr.shift_date ||
    prev.start_time !== curr.start_time ||
    prev.end_time !== curr.end_time ||
    prev.unpaid_break_minutes !== curr.unpaid_break_minutes ||
    prev.department !== curr.department ||
    prev.is_overnight !== curr.is_overnight ||
    prev.is_open_shift !== curr.is_open_shift ||
    prev.status !== curr.status ||
    // A premium change is a schedule change, so the affected employee is
    // re-notified.
    Number(prev.rate_multiplier ?? 0) !== Number(curr.rate_multiplier ?? 0) ||
    Number(prev.rate_override ?? 0) !== Number(curr.rate_override ?? 0) ||
    (prev.premium_reason ?? null) !== (curr.premium_reason ?? null) ||
    (prev.premium_start_time ?? null) !== (curr.premium_start_time ?? null) ||
    (prev.premium_end_time ?? null) !== (curr.premium_end_time ?? null)
  );

  const rowsToPublish = currentSnapshot.map(shift => {
    // rota_published_shifts has no updated_at of its own, and publish_rota_week
    // rejects any column it does not recognise, so the live row's timestamp is
    // dropped here. It travelled only as the concurrency basis.
    const { updated_at: _liveUpdatedAt, ...publishable } = shift;
    const prev = previousById.get(shift.id);

    if (shift.is_open_shift) {
      const openAcceptance = shift.acceptance_status === 'rejected'
        ? {
            acceptance_status: 'rejected' as const,
            acceptance_decided_at: shift.acceptance_decided_at ?? prev?.acceptance_decided_at ?? null,
            acceptance_decided_by: shift.acceptance_decided_by ?? prev?.acceptance_decided_by ?? null,
            acceptance_note: shift.acceptance_note ?? prev?.acceptance_note ?? null,
            auto_accept_reason: null,
            auto_accept_warning_sent_at: null,
          }
        : {
            acceptance_status: null,
            acceptance_decided_at: null,
            acceptance_decided_by: null,
            acceptance_note: null,
            auto_accept_reason: null,
            auto_accept_warning_sent_at: null,
          };

      return { ...publishable, ...openAcceptance };
    }

    // Decision D13: a publish NEVER auto-accepts, however close the shift is.
    // A shift that is new to this employee, or whose schedule has changed, goes
    // out as pending. Their 48-hour window to turn a late-published shift down
    // is anchored on rota_published_shifts.first_published_at, which
    // publish_rota_week maintains: it carries the old value forward while the
    // shift keeps the same employee and resets it when the shift is new to them.
    const shouldResetAcceptance = !prev || scheduleChanged(prev, shift);
    const needsDecision = Boolean(shift.employee_id)
      && shift.status !== 'sick'
      && shift.status !== 'cancelled';
    const acceptance = shouldResetAcceptance
      ? {
          acceptance_status: (needsDecision ? 'pending' : null) as ShiftAcceptanceStatus | null,
          acceptance_decided_at: null,
          acceptance_decided_by: null,
          acceptance_note: null,
          auto_accept_reason: null,
          auto_accept_warning_sent_at: null,
        }
      : {
          acceptance_status: shift.acceptance_status ?? prev.acceptance_status ?? null,
          acceptance_decided_at: shift.acceptance_decided_at ?? prev.acceptance_decided_at ?? null,
          acceptance_decided_by: shift.acceptance_decided_by ?? prev.acceptance_decided_by ?? null,
          acceptance_note: shift.acceptance_note ?? prev.acceptance_note ?? null,
          auto_accept_reason: shift.auto_accept_reason ?? prev.auto_accept_reason ?? null,
          auto_accept_warning_sent_at: shift.auto_accept_warning_sent_at ?? prev.auto_accept_warning_sent_at ?? null,
        };

    return { ...publishable, ...acceptance };
  });

  // The snapshot replacement and the week state change happen together inside
  // publish_rota_week, so a failed insert can no longer leave staff looking at
  // an empty rota: on any error the previous snapshot survives and the week
  // stays dirty. Nothing below may be split back out into a separate statement.
  const { data: publishData, error: publishError } = await admin.rpc('publish_rota_week', {
    p_week_id: weekId,
    p_published_by: user?.id ?? null,
    p_rows: rowsToPublish,
    p_expected_shifts: currentSnapshot.map(shift => ({ id: shift.id, updated_at: shift.updated_at })),
    p_expected_published: previousSnapshot.map(shift => ({
      id: shift.id,
      employee_id: shift.employee_id,
      acceptance_status: shift.acceptance_status,
      acceptance_decided_at: shift.acceptance_decided_at,
    })),
  });

  if (publishError) return { success: false, error: publishError.message };

  const publishResult = (publishData ?? null) as { status?: string; reason?: string | null } | null;

  if (publishResult?.status === 'stale') {
    // Deliberately not retried. Somebody else changed the week, or a staff
    // member decided on a shift, while this publish was being prepared. Doing it
    // again automatically would push out a rota nobody has looked at.
    return {
      success: false,
      error: 'The rota changed while you were publishing. Review the week and publish again.',
    };
  }

  if (publishResult?.status === 'not_found') {
    return { success: false, error: 'Rota week not found' };
  }

  if (publishResult?.status !== 'published') {
    return { success: false, error: 'The rota could not be published' };
  }

  // Everything from here on is after the commit. Nothing below writes the
  // snapshot, and none of it used to be safe to run before it: a publish that
  // turned out to be stale would previously have already recorded calendar
  // cancellations and emailed staff about a rota that never landed.
  await Promise.all(previousSnapshot.map(async prev => {
    if (!prev.employee_id || prev.is_open_shift || prev.status !== 'scheduled') return;
    const curr = currentById.get(prev.id);
    if (curr && curr.employee_id === prev.employee_id && !curr.is_open_shift && curr.status === 'scheduled') return;
    await recordCalendarCancellation(admin, prev, curr ? 'Shift reassigned or opened' : 'Shift removed');
  }));

  // Fire-and-forget: audit logging failure should not block the operation
  void logAuditEvent({
    user_id: user?.id,
    operation_type: 'publish',
    resource_type: 'rota_week',
    resource_id: weekId,
    operation_status: 'success',
  });

  // Notify staff after the response is sent. after() keeps the serverless
  // function alive until the sends finish; a bare `void` promise can be frozen
  // or killed when the response returns, silently dropping emails.
  // On first publish: everyone with shifts gets their full schedule.
  // On re-publish: only staff whose shifts changed get an update email.
  if (weekRow?.week_start) {
    const publishWeekStart = weekRow.week_start as string;
    if (isRepublish) {
      const newShiftsForDiff: DiffShiftRow[] = rowsToPublish.map(s => ({
        id: s.id,
        employee_id: s.employee_id,
        shift_date: s.shift_date,
        start_time: s.start_time,
        end_time: s.end_time,
        department: s.department,
        name: s.name,
        is_open_shift: s.is_open_shift,
        status: s.status,
      }));
      after(async () => {
        try {
          await sendRotaWeekChangeEmails(weekId, publishWeekStart, previousPublishedShifts, newShiftsForDiff);
        } catch (err: unknown) {
          console.error('[RotaEmail] Change emails failed after publish for week', weekId, err);
        }
      });
    } else {
      after(async () => {
        try {
          await sendRotaWeekEmails(weekId, publishWeekStart);
        } catch (err: unknown) {
          console.error('[RotaEmail] Week emails failed after publish for week', weekId, err);
        }
      });
    }
  }

  // Sync to management Google Calendar after the response is sent.
  // after() keeps the serverless function alive until the callback completes
  // (up to maxDuration = 300s). This never blocks publish or causes 504s.
  const weekStartDate = weekRow?.week_start as string | undefined
  after(async () => {
    try {
      const syncAdmin = createAdminClient()
      const { data: publishedShifts, error: readError } = await syncAdmin
        .from('rota_published_shifts')
        .select('id, week_id, employee_id, shift_date, start_time, end_time, department, status, notes, is_overnight, is_open_shift, name')
        .eq('week_id', weekId)

      // CRITICAL: Never sync an empty array on read failure — this would delete
      // all mapped events for the week. Abort on error or null data.
      if (readError || !publishedShifts) {
        console.error('[RotaCalendar] Failed to read published shifts for sync — aborting', weekId, readError?.message)
        return
      }

      // Guard against snapshot-in-progress: if the week is published but has
      // zero shifts, a delete/insert snapshot replacement may be in progress.
      if (publishedShifts.length === 0) {
        console.warn('[RotaCalendar] No published shifts found for week — skipping sync (snapshot may be in progress)', weekId)
        return
      }

      const { syncRotaWeekToCalendar } = await import('@/lib/google-calendar-rota');
      const syncResult = await syncRotaWeekToCalendar(weekId, publishedShifts, {
        weekStart: weekStartDate,
      })
      if (syncResult.failed > 0) {
        console.warn('[RotaCalendar] Sync completed with failures after publish for week', weekId, syncResult)
      }
    } catch (err: unknown) {
      console.error('[RotaCalendar] Sync failed after publish for week', weekId, err)
    }
  });

  revalidatePath('/rota');
  return { success: true };
}

/**
 * Re-sync all currently published rota weeks to the management Google Calendar.
 * Safe to call at any time — creates or updates events without sending staff emails.
 */
async function resyncRotaCalendar(): Promise<
  { success: true; weeksSynced: number } | { success: false; error: string }
> {
  const canPublish = await checkUserPermission('rota', 'publish');
  if (!canPublish) return { success: false, error: 'Permission denied' };

  const admin = createAdminClient();

  const { data: weeks, error } = await admin
    .from('rota_weeks')
    .select('id, week_start')
    .eq('status', 'published');

  if (error) return { success: false, error: error.message };

  const { syncRotaWeekToCalendar } = await import('@/lib/google-calendar-rota');

  const weekIds = (weeks ?? []).map((w) => w.id);

  // Batch-fetch all shifts for every published week in a single query
  const { data: allShifts } = weekIds.length
    ? await admin
        .from('rota_published_shifts')
        .select('id, week_id, employee_id, shift_date, start_time, end_time, department, status, notes, is_overnight, is_open_shift, name')
        .in('week_id', weekIds)
    : { data: null };

  // Group shifts by week_id in memory
  const shiftsByWeek = new Map<string, typeof allShifts>();
  for (const shift of allShifts ?? []) {
    const existing = shiftsByWeek.get(shift.week_id);
    if (existing) {
      existing.push(shift);
    } else {
      shiftsByWeek.set(shift.week_id, [shift]);
    }
  }

  for (const week of weeks ?? []) {
    const shifts = shiftsByWeek.get(week.id) ?? [];
    try {
      await syncRotaWeekToCalendar(week.id, shifts, {
        weekStart: week.week_start as string,
      });
    } catch (err) {
      console.error('[RotaCalendar] resync failed for week', week.id, err);
    }
  }

  return { success: true, weeksSynced: (weeks ?? []).length };
}
