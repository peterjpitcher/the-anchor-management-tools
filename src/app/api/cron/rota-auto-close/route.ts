import { NextResponse } from 'next/server';
import { toZonedTime, format, formatInTimeZone } from 'date-fns-tz';
import { createAdminClient } from '@/lib/supabase/admin';
import { authorizeCronRequest } from '@/lib/cron-auth';
import { reportCronFailure } from '@/lib/cron/alerting';
import { clearPayrollApprovalsForDate } from '@/lib/rota/payroll-approval-invalidation';
import { resolveShiftWindowInstants } from '@/lib/rota/pay-math';
import { londonWallClockToInstant } from '@/lib/timeclock/session-times';

// Its own time limit rather than the 15-second project default (BK-212).
export const maxDuration = 60;

// Vercel Cron: runs at 05:00 UTC daily (cron: "0 5 * * *")
const TIMEZONE = 'Europe/London';

/**
 * A session still open after this long is forgotten, whatever day it started. Anything younger
 * is only closed when it began on an earlier London day AND its scheduled end has passed, so the
 * run never cuts short someone genuinely still at work (an early start, or a late private event
 * that runs past 05:00).
 */
const FORGOTTEN_AFTER_MS = 12 * 60 * 60 * 1000;

type ShiftTimes = { start_time: string; end_time: string; shift_date: string; is_overnight: boolean };

/** Where the session should end: its shift's scheduled end, or 23:59 London on its work date. */
function plannedClockOut(
  workDate: string,
  shift: ShiftTimes | null | undefined,
): { at: Date | null; reason: 'scheduled_end' | 'fallback_0500' } {
  if (shift) {
    try {
      const startClock = shift.start_time.slice(0, 5);
      const endClock = shift.end_time.slice(0, 5);
      // An end not after the start is overnight here, as it always has been for this job.
      const { endAt } = resolveShiftWindowInstants(
        shift.shift_date,
        startClock,
        endClock,
        shift.is_overnight || endClock <= startClock,
        null,
        null,
      );
      return { at: endAt, reason: 'scheduled_end' };
    } catch {
      // A shift time that will not read falls back to the end of the work date.
    }
  }
  // 23:59 on the work date: more honest than the run time (~05:00), which would inflate hours.
  return { at: londonWallClockToInstant(workDate, '23:59'), reason: 'fallback_0500' };
}

export async function GET(request: Request) {
  const authResult = authorizeCronRequest(request);
  if (!authResult.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const nowUtc = new Date();
  const nowLocal = toZonedTime(nowUtc, TIMEZONE);
  const localHour = nowLocal.getHours();

  // Allow 04:00–06:00 local to handle DST transitions
  if (localHour < 4 || localHour > 6) {
    return NextResponse.json({
      skipped: true,
      reason: `Local hour ${localHour} is outside expected window`,
      localTime: format(nowLocal, 'HH:mm zzz', { timeZone: TIMEZONE }),
    });
  }

  const supabase = createAdminClient();

  // Find all open sessions (no clock-out)
  const { data: openSessions, error: fetchError } = await supabase
    .from('timeclock_sessions')
    .select('id, employee_id, work_date, clock_in_at, linked_shift_id, rota_shifts(start_time, end_time, shift_date, is_overnight)')
    .is('clock_out_at', null);

  if (fetchError) {
    return NextResponse.json({ error: fetchError.message }, { status: 500 });
  }

  const sessions = (openSessions ?? []) as Array<{
    id: string;
    employee_id: string;
    work_date: string;
    clock_in_at: string;
    linked_shift_id: string | null;
    rota_shifts: ShiftTimes | ShiftTimes[] | null;
  }>;

  const todayLondon = formatInTimeZone(nowUtc, TIMEZONE, 'yyyy-MM-dd');

  let closed = 0;
  let leftOpen = 0;
  const errors: string[] = [];
  // Sessions old enough to close that have no sensible end time; a manager has to set one.
  const needsManager: string[] = [];
  // Work dates whose payroll approval could not be cleared after a session on them was closed.
  // The close itself stands; the approved payroll figures for that month are out of date.
  const approvalsNotCleared = new Set<string>();

  for (const session of sessions) {
    const shift = Array.isArray(session.rota_shifts)
      ? session.rota_shifts[0]
      : session.rota_shifts;

    const clockIn = new Date(session.clock_in_at);
    if (Number.isNaN(clockIn.getTime())) {
      errors.push(`Session ${session.id}: unreadable clock-in time`);
      continue;
    }

    const planned = plannedClockOut(session.work_date, shift);
    let clockOut = planned.at;
    let reason = planned.reason;
    // Never in the future: a scheduled end later today would record time not yet worked.
    if (clockOut && clockOut.getTime() > nowUtc.getTime()) clockOut = nowUtc;

    const forgotten = nowUtc.getTime() - clockIn.getTime() >= FORGOTTEN_AFTER_MS;
    const earlierDayAndEnded =
      session.work_date < todayLondon && planned.at !== null && planned.at.getTime() <= nowUtc.getTime();
    if (!forgotten && !earlierDayAndEnded) {
      leftOpen++;
      continue;
    }

    // The end must come after the clock-in: someone who clocked in after their shift's scheduled
    // end is closed at the end of their work date instead.
    if (!clockOut || clockOut.getTime() <= clockIn.getTime()) {
      const endOfDay = londonWallClockToInstant(session.work_date, '23:59');
      if (endOfDay && endOfDay.getTime() > clockIn.getTime() && endOfDay.getTime() <= nowUtc.getTime()) {
        clockOut = endOfDay;
        reason = 'fallback_0500';
      } else {
        needsManager.push(session.id);
        continue;
      }
    }

    // Premium columns are deliberately NOT touched here: the session keeps
    // whatever premium it inherited from its linked shift at clock-in (or none,
    // ×1.0). An open premium window (premium_end_at NULL) runs to this new
    // clock-out via the pay calculator's overlap, so no re-clamp is needed.
    // `.is('clock_out_at', null)` so a real clock-out made since the read above is never
    // overwritten.
    const { data: updatedRows, error: updateError } = await supabase
      .from('timeclock_sessions')
      .update({
        clock_out_at: clockOut.toISOString(),
        is_auto_close: true,
        auto_close_reason: reason,
      })
      .eq('id', session.id)
      .is('clock_out_at', null)
      .select('id');

    if (updateError) {
      errors.push(`Session ${session.id}: ${updateError.message}`);
      continue;
    }
    if (!updatedRows || updatedRows.length === 0) {
      // Clocked out by a person in the meantime: nothing to do.
      continue;
    }

    closed++;

    // DEF-003: Invalidate any payroll approval that covers this work_date so the
    // auto-close is reflected if the manager re-approves payroll.
    const approvalsCleared = await clearPayrollApprovalsForDate(supabase, session.work_date, { sessionId: session.id });
    if (!approvalsCleared) approvalsNotCleared.add(session.work_date);
  }

  if (needsManager.length > 0) {
    try {
      await reportCronFailure(
        'rota-auto-close',
        new Error(`${needsManager.length} forgotten session(s) have no sensible clock-out time and were left open`),
        {
          session_ids: needsManager,
          effect: 'Payroll cannot be approved while these are open. Set a clock-out time on the timeclock review screen.',
        },
      );
    } catch {
      // The summary below names them.
    }
  }

  // The run still succeeds: every session that closed is closed. The owner hears about the
  // approvals by the cron alert email, and the summary names the dates.
  const payrollApprovalsNotCleared = [...approvalsNotCleared].sort();
  if (payrollApprovalsNotCleared.length > 0) {
    try {
      await reportCronFailure(
        'rota-auto-close',
        new Error(`The payroll approval could not be cleared for ${payrollApprovalsNotCleared.length} work date(s) after auto-closing sessions`),
        {
          work_dates: payrollApprovalsNotCleared,
          effect: 'The approved payroll figures for those months are out of date. Re-approve payroll for those months.',
        },
      );
    } catch {
      // The error-level log of each failed clear, and the summary below, are the record.
    }
  }

  return NextResponse.json({
    ok: true,
    closed,
    leftOpen,
    needsManager: needsManager.length ? needsManager : undefined,
    errors: errors.length ? errors : undefined,
    payrollApprovalsNotCleared: payrollApprovalsNotCleared.length ? payrollApprovalsNotCleared : undefined,
    localTime: format(nowLocal, 'HH:mm zzz', { timeZone: TIMEZONE }),
  });
}
