// ---------------------------------------------------------------------------
// Working-time warnings for the rota (staff agreement, Schedule 2 and the
// "Breaks and working time" clause).
//
// These are WARNINGS only. Nothing here blocks saving or publishing a rota.
//
// Pure and client-safe: no server imports, no React. The server works out the
// warnings (so dates of birth stay off the browser) and the grid shows them.
//
// Assumptions:
// - Anyone under 18 on the shift date gets the young-worker rules, including
//   anyone under 16, so a bad date of birth errs towards warning.
// - No date of birth means the adult rules.
// - Only scheduled shifts held by a named person count.
// - Rest is measured between working days (last finish to next first start),
//   so a split lunch and evening shift is not a short rest.
// - Shifts separated by less than the minimum break are one stretch of work.
// - The only break the rota records is the unpaid break.
// ---------------------------------------------------------------------------

import { shiftIsoDate, whenLondonClockReaches } from '@/lib/dateUtils';
import { calculatePaidHours } from '@/lib/rota/pay-math';
import { countsTowardHours } from '@/lib/rota/shift-counting';
import { computeAgeAt } from '@/lib/worker-agreement';

export type WorkingTimeWarningCode =
  | 'young_daily_hours'
  | 'young_weekly_hours'
  | 'young_midnight'
  | 'young_late_or_early'
  | 'break'
  | 'rest';

export interface WorkingTimeShift {
  id: string;
  employee_id: string | null;
  shift_date: string;
  start_time: string;
  end_time: string;
  unpaid_break_minutes: number;
  is_overnight: boolean;
  is_open_shift: boolean;
  status: string;
}

export interface WorkingTimeWarning {
  employeeId: string;
  code: WorkingTimeWarningCode;
  /** The day the warning belongs to; null for a whole-week warning. */
  date: string | null;
  youngWorker: boolean;
  message: string;
  shiftIds: string[];
}

const YOUNG = { restHours: 12, breakAfterMinutes: 270, breakMinutes: 30, dailyHours: 8, weeklyHours: 40 };
const ADULT = { restHours: 11, breakAfterMinutes: 360, breakMinutes: 20 };

const MINUTES_PER_DAY = 24 * 60;
const MS_PER_MINUTE = 60_000;

/** Minutes from midnight at the start of the shift date, for the night windows. */
const NEVER_WINDOWS: ReadonlyArray<readonly [number, number]> = [
  [0, 4 * 60],
  [MINUTES_PER_DAY, MINUTES_PER_DAY + 4 * 60],
];
const LIMITED_WINDOWS: ReadonlyArray<readonly [number, number]> = [
  [4 * 60, 6 * 60],
  [22 * 60, MINUTES_PER_DAY],
  [MINUTES_PER_DAY + 4 * 60, MINUTES_PER_DAY + 6 * 60],
];

interface WorkedShift {
  id: string;
  date: string;
  /** Wall-clock minutes from the start of the shift date. */
  clockStart: number;
  clockEnd: number;
  /** Real instants, so hours across a clock change are right. */
  startMs: number;
  endMs: number;
  paidHours: number;
  unpaidBreak: number;
}

function clockMinutes(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

function toWorkedShift(shift: WorkingTimeShift): WorkedShift | null {
  const clockStart = clockMinutes(shift.start_time);
  let clockEnd = clockMinutes(shift.end_time);
  const nextDay = shift.is_overnight || clockEnd < clockStart;
  if (nextDay) clockEnd += MINUTES_PER_DAY;
  if (clockEnd <= clockStart) return null;

  const endDate = nextDay ? shiftIsoDate(shift.shift_date, 1) : shift.shift_date;
  const start = whenLondonClockReaches(shift.shift_date, shift.start_time);
  const end = endDate ? whenLondonClockReaches(endDate, shift.end_time) : null;
  if (!start || !end) return null;

  return {
    id: shift.id,
    date: shift.shift_date,
    clockStart,
    clockEnd,
    startMs: start.getTime(),
    endMs: end.getTime(),
    paidHours: calculatePaidHours(shift.start_time, shift.end_time, shift.unpaid_break_minutes, shift.is_overnight),
    unpaidBreak: shift.unpaid_break_minutes,
  };
}

function overlaps(shift: WorkedShift, windows: ReadonlyArray<readonly [number, number]>): boolean {
  return windows.some(([from, to]) => shift.clockStart < to && shift.clockEnd > from);
}

/** 9.5 -> "9.5 hours", 1 -> "1 hour". */
function hoursText(hours: number): string {
  const rounded = Math.round(hours * 100) / 100;
  return `${rounded} ${rounded === 1 ? 'hour' : 'hours'}`;
}

function isYoungOn(dateOfBirth: string | null, date: string): boolean {
  const age = computeAgeAt(dateOfBirth, date);
  return age !== null && age < 18;
}

function warningsForEmployee(
  employeeId: string,
  dateOfBirth: string | null,
  shifts: WorkedShift[],
  weekStart: string,
  weekEnd: string,
): WorkingTimeWarning[] {
  const warnings: WorkingTimeWarning[] = [];
  const inWeek = (date: string): boolean => date >= weekStart && date <= weekEnd;
  const add = (
    code: WorkingTimeWarningCode,
    date: string | null,
    youngWorker: boolean,
    message: string,
    shiftIds: string[],
  ): void => {
    warnings.push({ employeeId, code, date, youngWorker, message, shiftIds });
  };

  const sorted = [...shifts].sort((a, b) => a.startMs - b.startMs);
  const days = new Map<string, WorkedShift[]>();
  for (const shift of sorted) {
    days.set(shift.date, [...(days.get(shift.date) ?? []), shift]);
  }

  let youngWeekHours = 0;
  const youngWeekShiftIds: string[] = [];

  for (const [date, dayShifts] of days) {
    if (!inWeek(date) || !isYoungOn(dateOfBirth, date)) continue;
    const ids = dayShifts.map(shift => shift.id);
    const hours = dayShifts.reduce((sum, shift) => sum + shift.paidHours, 0);
    youngWeekHours += hours;
    youngWeekShiftIds.push(...ids);

    if (hours > YOUNG.dailyHours) {
      add('young_daily_hours', date, true, `${hoursText(hours)} in one day. Under-18s can work 8 at most.`, ids);
    }
    for (const shift of dayShifts) {
      if (overlaps(shift, NEVER_WINDOWS)) {
        add('young_midnight', date, true, 'Works between midnight and 4am. Under-18s must never work then.', [shift.id]);
      }
      if (overlaps(shift, LIMITED_WINDOWS)) {
        add(
          'young_late_or_early',
          date,
          true,
          'Works between 10pm and midnight or 4am and 6am. Only allowed for under-18s in limited cases, so check it is one.',
          [shift.id],
        );
      }
    }
  }

  if (youngWeekHours > YOUNG.weeklyHours) {
    add('young_weekly_hours', null, true, `${hoursText(youngWeekHours)} this week. Under-18s can work 40 at most.`, youngWeekShiftIds);
  }

  // Breaks: join shifts that have less than a proper break between them.
  const stretches: WorkedShift[][] = [];
  for (const shift of sorted) {
    const current = stretches[stretches.length - 1];
    const required = isYoungOn(dateOfBirth, shift.date) ? YOUNG.breakMinutes : ADULT.breakMinutes;
    const previousEnd = current ? Math.max(...current.map(item => item.endMs)) : null;
    if (current && previousEnd !== null && (shift.startMs - previousEnd) / MS_PER_MINUTE < required) {
      current.push(shift);
    } else {
      stretches.push([shift]);
    }
  }
  for (const stretch of stretches) {
    const date = stretch[0].date;
    if (!inWeek(date)) continue;
    const young = isYoungOn(dateOfBirth, date);
    const rule = young ? YOUNG : ADULT;
    const minutes = (Math.max(...stretch.map(item => item.endMs)) - stretch[0].startMs) / MS_PER_MINUTE;
    if (minutes <= rule.breakAfterMinutes) continue;
    if (stretch.some(item => item.unpaidBreak >= rule.breakMinutes)) continue;
    add(
      'break',
      date,
      young,
      `${hoursText(minutes / 60)} with no ${rule.breakMinutes}-minute unpaid break recorded on the rota.`,
      stretch.map(item => item.id),
    );
  }

  // Rest: last finish of one working day to the first start of the next.
  const workingDays = [...days.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (let index = 1; index < workingDays.length; index += 1) {
    const [previousDate, previous] = workingDays[index - 1];
    const [date, next] = workingDays[index];
    if (!inWeek(date) && !inWeek(previousDate)) continue;
    const young = isYoungOn(dateOfBirth, date);
    const required = young ? YOUNG.restHours : ADULT.restHours;
    const finished = Math.max(...previous.map(item => item.endMs));
    const rest = (next[0].startMs - finished) / (MS_PER_MINUTE * 60);
    if (rest >= required) continue;
    const warningDate = inWeek(date) ? date : previousDate;
    const lastShift = previous.find(item => item.endMs === finished) ?? previous[previous.length - 1];
    const where = inWeek(date) ? 'since the last shift' : "before the next day's shift";
    add('rest', warningDate, young, `Only ${hoursText(Math.max(0, rest))} of rest ${where}. The minimum is ${required}.`, [
      lastShift.id,
      next[0].id,
    ]);
  }

  return warnings;
}

/**
 * Warnings for one rota week (Monday to Sunday).
 *
 * `shifts` should include the day before and the day after the week, so rest
 * across the week boundary is checked. Warnings are only returned for days in
 * the week.
 */
export function getWorkingTimeWarnings({
  shifts,
  datesOfBirth,
  weekStart,
}: {
  shifts: WorkingTimeShift[];
  datesOfBirth: ReadonlyMap<string, string | null>;
  weekStart: string;
}): WorkingTimeWarning[] {
  const weekEnd = shiftIsoDate(weekStart, 6) ?? weekStart;
  const byEmployee = new Map<string, WorkedShift[]>();

  for (const shift of shifts) {
    if (!shift.employee_id || shift.is_open_shift || !countsTowardHours(shift)) continue;
    const worked = toWorkedShift(shift);
    if (!worked) continue;
    byEmployee.set(shift.employee_id, [...(byEmployee.get(shift.employee_id) ?? []), worked]);
  }

  return [...byEmployee.entries()]
    .flatMap(([employeeId, worked]) =>
      warningsForEmployee(employeeId, datesOfBirth.get(employeeId) ?? null, worked, weekStart, weekEnd),
    )
    .sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999'));
}
