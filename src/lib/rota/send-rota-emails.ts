/**
 * Shared utility for sending per-employee rota shift emails.
 * Used by both publishRotaWeek (server action) and the Sunday cron job.
 */

import { createAdminClient } from '@/lib/supabase/admin';
import { sendEmail } from '@/lib/email/emailService';
import { buildStaffRotaEmailHtml, buildRotaChangeEmailHtml, type ShiftSummary, type ShiftChange } from '@/lib/rota/email-templates';
import { displayName } from '@/lib/employees/display-name';
import { isCurrentStaff } from '@/lib/employees/current-staff';
import { settleRotaEmailLogWrite } from '@/lib/rota/email-log';
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  persistIdempotencyResponse,
  releaseIdempotencyClaim,
} from '@/lib/api/idempotency';

function addDays(isoDate: string, n: number): string {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().split('T')[0];
}

function fmtDate(iso: string, includeYear: boolean): string {
  const d = new Date(iso + 'T00:00:00Z');
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(includeYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  });
}

type ShiftRow = {
  employee_id: string;
  shift_date: string;
  start_time: string;
  end_time: string;
  department: string;
  name: string | null;
  is_open_shift: boolean;
};

export type SendRotaWeekEmailsOptions = {
  /**
   * When set, each employee's email is claimed in idempotency_keys under
   * `<onceKeyPrefix>:<weekId>:<employeeId>` before it is sent, so a re-run (a
   * Vercel retry, a manual re-trigger) never emails the same person twice. A send
   * that definitely did not go gives the claim back; an uncertain one keeps it,
   * because the email may have gone and a person has to check before a re-send.
   * The publish action leaves this out: a publish is a deliberate, one-off send.
   */
  onceKeyPrefix?: string;
  /** How long a claim holds. Defaults to 7 days, past the week being emailed. */
  claimTtlHours?: number;
};

const DEFAULT_CLAIM_TTL_HOURS = 7 * 24;

type ClaimOutcome = { proceed: true; key: string | null; hash: string } | { proceed: false; reason: 'already_sent' | 'claim_failed' };

async function claimStaffEmail(
  supabase: ReturnType<typeof createAdminClient>,
  key: string | null,
  ttlHours: number,
): Promise<ClaimOutcome> {
  if (!key) return { proceed: true, key: null, hash: '' };
  const hash = computeIdempotencyRequestHash({ onceKey: key });
  try {
    const claim = await claimIdempotencyKey(supabase, key, hash, ttlHours);
    if (claim.state !== 'claimed') return { proceed: false, reason: 'already_sent' };
    return { proceed: true, key, hash };
  } catch (error) {
    // Could not tell whether it was already sent. The cron reports errors, and a
    // person can re-run it, so skipping is safer than a possible duplicate.
    console.error('[rota] Could not claim a staff rota email; it was not sent', {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return { proceed: false, reason: 'claim_failed' };
  }
}

async function settleStaffEmailClaim(
  supabase: ReturnType<typeof createAdminClient>,
  claim: { key: string | null; hash: string },
  outcome: { success: boolean; uncertain?: boolean },
  ttlHours: number,
): Promise<void> {
  if (!claim.key) return;
  try {
    if (outcome.success || outcome.uncertain === true) {
      await persistIdempotencyResponse(
        supabase,
        claim.key,
        claim.hash,
        { state: outcome.success ? 'sent' : 'uncertain' },
        ttlHours,
      );
    } else {
      await releaseIdempotencyClaim(supabase, claim.key, claim.hash);
    }
  } catch (error) {
    console.error('[rota] Could not settle a staff rota email claim', {
      key: claim.key,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function sendRotaWeekEmails(
  weekId: string,
  weekStart: string,
  options: SendRotaWeekEmailsOptions = {},
): Promise<{ sent: number; errors: number; alreadySent?: number }> {
  const claimTtlHours = options.claimTtlHours ?? DEFAULT_CLAIM_TTL_HOURS;
  const weekEnd = addDays(weekStart, 6);
  const supabase = createAdminClient();

  const [{ data: employees }, { data: shifts }, { data: openShifts }] = await Promise.all([
    supabase
      .from('employees')
      .select('employee_id, first_name, last_name, preferred_name, email_address, status, employment_end_date')
      .in('status', ['Active', 'Started Separation']),
    supabase
      .from('rota_published_shifts')
      .select('employee_id, shift_date, start_time, end_time, department, name, is_open_shift')
      .eq('week_id', weekId)
      .eq('is_open_shift', false)
      .eq('status', 'scheduled')
      .not('employee_id', 'is', null)
      .order('shift_date')
      .order('start_time'),
    supabase
      .from('rota_published_shifts')
      .select('shift_date, start_time, end_time, department, name')
      .eq('week_id', weekId)
      .eq('is_open_shift', true)
      .eq('status', 'scheduled')
      .order('shift_date')
      .order('start_time'),
  ]);

  const shiftsByEmployee: Record<string, ShiftRow[]> = {};
  (shifts ?? []).forEach((s: ShiftRow) => {
    if (!shiftsByEmployee[s.employee_id]) shiftsByEmployee[s.employee_id] = [];
    shiftsByEmployee[s.employee_id]!.push(s);
  });

  let sent = 0;
  let errors = 0;

  // Someone on notice whose last working day has passed has left, even before the nightly job
  // marks them Former: on 17 May 2026 one was emailed the next week's rota.
  const eligible = (employees ?? []).filter(
    emp => isCurrentStaff(emp) && emp.email_address && (shiftsByEmployee[emp.employee_id] ?? []).length > 0,
  );

  const subject = (weekEndStr: string) =>
    `Your shifts: ${fmtDate(weekStart, false)} to ${fmtDate(weekEndStr, true)}`;

  const results = await Promise.allSettled(
    eligible.map(async (emp): Promise<boolean | 'already_sent'> => {
      const claim = await claimStaffEmail(
        supabase,
        options.onceKeyPrefix ? `${options.onceKeyPrefix}:${weekId}:${emp.employee_id}` : null,
        claimTtlHours,
      );
      if (!claim.proceed) return claim.reason === 'already_sent' ? 'already_sent' : false;

      const empShifts = shiftsByEmployee[emp.employee_id]!;
      // Goes to the employee and greets them, so use the name they go by.
      const empName = displayName(emp, 'there');

      const shiftSummaries: ShiftSummary[] = empShifts.map((s: ShiftRow) => ({
        date: s.shift_date,
        startTime: s.start_time,
        endTime: s.end_time,
        department: s.department,
        templateName: s.name ?? '',
      }));

      const openShiftSummaries: ShiftSummary[] = (openShifts ?? []).map(s => ({
        date: s.shift_date,
        startTime: s.start_time,
        endTime: s.end_time,
        department: s.department,
        templateName: s.name ?? '',
      }));

      const emailSubject = subject(weekEnd);
      const emailResult = await sendEmail({
        to: emp.email_address!,
        subject: emailSubject,
        html: buildStaffRotaEmailHtml(empName, weekStart, weekEnd, shiftSummaries, openShiftSummaries),
      });

      await settleStaffEmailClaim(
        supabase,
        claim,
        { success: emailResult.success, uncertain: emailResult.uncertain },
        claimTtlHours,
      );

      await settleRotaEmailLogWrite(
        supabase.from('rota_email_log').insert({
          email_type: 'staff_rota',
          entity_type: 'rota_week',
          entity_id: weekId,
          to_addresses: [emp.email_address!],
          subject: emailSubject,
          status: emailResult.success ? 'sent' : 'failed',
          error_message: emailResult.success ? null : ((emailResult as { success: false; error?: string }).error ?? null),
        }),
        { type: 'staff_rota', entityId: weekId },
      );

      return emailResult.success;
    }),
  );

  let alreadySent = 0;
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value === 'already_sent') alreadySent++;
    else if (result.status === 'fulfilled' && result.value) sent++;
    else errors++;
  }

  return options.onceKeyPrefix ? { sent, errors, alreadySent } : { sent, errors };
}

// ---------------------------------------------------------------------------
// Re-publish: only email employees whose shifts actually changed
// ---------------------------------------------------------------------------

export type DiffShiftRow = {
  id: string;
  employee_id: string | null;
  shift_date: string;
  start_time: string;
  end_time: string;
  department: string;
  name: string | null;
  is_open_shift: boolean;
  status: string;
};

function toShiftSummary(s: DiffShiftRow): ShiftSummary {
  return {
    date: s.shift_date,
    startTime: s.start_time,
    endTime: s.end_time,
    department: s.department,
    templateName: s.name ?? '',
  };
}

function computeEmployeeChanges(
  previous: DiffShiftRow[],
  current: DiffShiftRow[],
): ShiftChange[] {
  const prevById = new Map(previous.map(s => [s.id, s]));
  const currById = new Map(current.map(s => [s.id, s]));
  const changes: ShiftChange[] = [];

  // Removed: present in previous publish but absent from new publish
  for (const [id, prev] of prevById) {
    if (!currById.has(id)) {
      changes.push({ type: 'removed', before: toShiftSummary(prev) });
    }
  }

  // Added: present in new publish but absent from previous publish
  for (const [id, curr] of currById) {
    if (!prevById.has(id)) {
      changes.push({ type: 'added', after: toShiftSummary(curr) });
    }
  }

  // Modified: same id in both but at least one field differs
  for (const [id, curr] of currById) {
    const prev = prevById.get(id);
    if (
      prev &&
      (prev.shift_date !== curr.shift_date ||
        prev.start_time !== curr.start_time ||
        prev.end_time !== curr.end_time ||
        prev.department !== curr.department)
    ) {
      changes.push({ type: 'modified', before: toShiftSummary(prev), after: toShiftSummary(curr) });
    }
  }

  // Sort by the effective date of the change (use 'after' date where available)
  changes.sort((a, b) => {
    const dateA = (a.after ?? a.before)!.date;
    const dateB = (b.after ?? b.before)!.date;
    return dateA.localeCompare(dateB);
  });

  return changes;
}

/**
 * Send rota-update emails only to employees whose shifts changed since the
 * previous publish. Called by publishRotaWeek when status was already 'published'.
 */
export async function sendRotaWeekChangeEmails(
  weekId: string,
  weekStart: string,
  previousShifts: DiffShiftRow[],
  newShifts: DiffShiftRow[],
): Promise<{ sent: number; errors: number }> {
  const weekEnd = addDays(weekStart, 6);
  const supabase = createAdminClient();

  const [{ data: employees }, { data: openShifts }] = await Promise.all([
    supabase
      .from('employees')
      .select('employee_id, first_name, last_name, preferred_name, email_address, status, employment_end_date')
      .in('status', ['Active', 'Started Separation']),
    supabase
      .from('rota_published_shifts')
      .select('shift_date, start_time, end_time, department, name')
      .eq('week_id', weekId)
      .eq('is_open_shift', true)
      .eq('status', 'scheduled')
      .order('shift_date')
      .order('start_time'),
  ]);

  // Group non-open shifts by employee
  const prevByEmployee: Record<string, DiffShiftRow[]> = {};
  for (const s of previousShifts) {
    if (!s.employee_id || s.is_open_shift || s.status !== 'scheduled') continue;
    if (!prevByEmployee[s.employee_id]) prevByEmployee[s.employee_id] = [];
    prevByEmployee[s.employee_id]!.push(s);
  }

  const newByEmployee: Record<string, DiffShiftRow[]> = {};
  for (const s of newShifts) {
    if (!s.employee_id || s.is_open_shift || s.status !== 'scheduled') continue;
    if (!newByEmployee[s.employee_id]) newByEmployee[s.employee_id] = [];
    newByEmployee[s.employee_id]!.push(s);
  }

  const allEmployeeIds = new Set([
    ...Object.keys(prevByEmployee),
    ...Object.keys(newByEmployee),
  ]);

  const openShiftSummaries: ShiftSummary[] = (openShifts ?? []).map(s => ({
    date: s.shift_date,
    startTime: s.start_time,
    endTime: s.end_time,
    department: s.department,
    templateName: s.name ?? '',
  }));

  const emailSubject = `Your rota has been updated: ${fmtDate(weekStart, false)} to ${fmtDate(weekEnd, true)}`;

  // Only include employees who have at least one change, and who have not left.
  const eligible = (employees ?? []).filter(emp => {
    if (!isCurrentStaff(emp) || !emp.email_address || !allEmployeeIds.has(emp.employee_id)) return false;
    const changes = computeEmployeeChanges(
      prevByEmployee[emp.employee_id] ?? [],
      newByEmployee[emp.employee_id] ?? [],
    );
    return changes.length > 0;
  });

  let sent = 0;
  let errors = 0;

  const results = await Promise.allSettled(
    eligible.map(async emp => {
      const changes = computeEmployeeChanges(
        prevByEmployee[emp.employee_id] ?? [],
        newByEmployee[emp.employee_id] ?? [],
      );
      // Goes to the employee and greets them, so use the name they go by.
      const empName = displayName(emp, 'there');
      const allShifts: ShiftSummary[] = (newByEmployee[emp.employee_id] ?? []).map(toShiftSummary);

      const emailResult = await sendEmail({
        to: emp.email_address!,
        subject: emailSubject,
        html: buildRotaChangeEmailHtml(empName, weekStart, weekEnd, changes, allShifts, openShiftSummaries),
      });

      await settleRotaEmailLogWrite(
        supabase.from('rota_email_log').insert({
          email_type: 'staff_rota_change',
          entity_type: 'rota_week',
          entity_id: weekId,
          to_addresses: [emp.email_address!],
          subject: emailSubject,
          status: emailResult.success ? 'sent' : 'failed',
          error_message: emailResult.success ? null : ((emailResult as { success: false; error?: string }).error ?? null),
        }),
        { type: 'staff_rota_change', entityId: weekId },
      );

      return emailResult.success;
    }),
  );

  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) sent++;
    else errors++;
  }

  return { sent, errors };
}
