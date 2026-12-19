import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getAppUrl } from '@/lib/env';
import { redirect } from 'next/navigation';
import { formatDateInLondon, formatDateTime12Hour, formatTime12Hour, getTodayIsoDate } from '@/lib/dateUtils';
import {
  getOrCreatePayrollPeriodForDateRecord,
  getOrCreatePayrollPeriodRecord,
  type PayrollPeriodRecord as PayrollPeriod,
} from '@/lib/rota/payroll-period-store';
import { generateCalendarToken } from '@/lib/portal/calendar-token';
import { loadStaffCalendarNotes, staffNotesWindow } from '@/lib/portal/staff-calendar-notes';
import type { StaffCalendarNotesResult } from '@/lib/portal/staff-calendar-notes';
import {
  getBatchHourlyRates,
  calculatePaidHours,
  computePlannedShiftPremiumPay,
  computeSessionPremiumPay,
  resolveSessionPremium,
  resolveShiftWindowInstants,
  rotaBoundedPaidInterval,
  premiumLabel,
  hasPremium,
} from '@/lib/rota/pay-calculator';
import type { RateResolver, ShiftPremium, SessionPremium } from '@/lib/rota/pay-calculator';
import { HOLIDAY_PAY_PERCENTAGE } from '@/lib/rota/constants';
import {
  LATE_PUBLISH_GRACE_HOURS,
  acceptanceDeadlineInstant,
  isInsideAcceptanceCutoff,
  isInsideLatePublishGrace,
  latePublishGraceEnd,
  shiftStartInstant,
} from '@/lib/rota/acceptance-cutoff';
import { format, parseISO } from 'date-fns';
import { Alert, Badge, Button, Card, CardBody, CardHeader, Empty, LinkButton, Section } from '@/ds';
import { StandalonePageHeader } from '@/components/shells/StandaloneShell';
import { cn } from '@/lib/utils';
// Department colours are the rota's own, so staff see the same colours as managers.
import { ROTA_SHIFT_STATUS_CLASSES, rotaDepartmentClasses } from '@/lib/rota/status-ui';
import { shiftPremiumTone } from '../_shared/status-ui';
import CalendarSubscribeButton from './CalendarSubscribeButton';
import PaySummaryCard from './PaySummaryCard';
import StaffNotesSection from './StaffNotesSection';
import type { PeriodSummary } from './PaySummaryCard';
import ShiftDecisionControls from './ShiftDecisionControls';
import OpenShiftRequestButton from './OpenShiftRequestButton';
import type { ShiftAcceptanceStatus } from '@/app/actions/rota';
// Rota-facing names only. The pay figures on this page are guidance, not a
// payslip, so the preferred name is right here; payroll keeps the legal name.
import { displayName } from '@/lib/employees/display-name';
import { portalClosedMessage } from '@/lib/employees/current-staff';

export const dynamic = 'force-dynamic';

const PORTAL_SHIFT_MANAGER_ROLE = 'portal_shift_manager';

type SupabaseServerClient = Awaited<ReturnType<typeof createClient>>;

type PortalShift = {
  id: string;
  week_id: string;
  employee_id: string | null;
  shift_date: string;
  start_time: string;
  end_time: string;
  unpaid_break_minutes: number;
  department: string;
  status: string;
  notes: string | null;
  is_overnight: boolean;
  is_open_shift: boolean;
  name: string | null;
  acceptance_status: ShiftAcceptanceStatus | null;
  acceptance_decided_at: string | null;
  auto_accept_reason: string | null;
  first_published_at: string | null;
  employee_name?: string | null;
  rate_multiplier: number | null;
  rate_override: number | null;
  premium_reason: string | null;
  premium_start_time: string | null;
  premium_end_time: string | null;
};

type CouldntWorkRecord = {
  id: string;
  shift_date: string;
  sick_reason: string | null;
  created_at: string;
};

type UserRoleRow = {
  roles: { name: string | null } | { name: string | null }[] | null;
};

const SHIFT_AUTO_ACCEPT_POLICY_NOTE =
  'In line with our policy, all shifts must be accepted or rejected no less than two weeks before the shift.';
// The two-week cutoff itself lives in @/lib/rota/acceptance-cutoff so this page,
// the server actions and the auto-accept cron can never disagree about it. Every
// deadline shown here is derived from acceptanceDeadlineInstant(), never from a
// separate calendar subtraction: the two differ by an hour across each British
// Summer Time change, which is how this page came to promise staff a deadline
// the server did not honour.
//
// Decision D13: a shift FIRST published to this employee INSIDE that cutoff gets
// a grace window, counted from publication, in which they may still accept or
// reject. rota_published_shifts.first_published_at carries that timestamp; it is
// reset when a shift is published to a different employee, so it always means
// "when this person first saw this shift". The window itself is decided by
// latePublishGraceEnd() in that same module, shared with the server actions and
// the cron, so the "was it published late" precondition and the clamp to the
// shift start cannot drift between the three of them again.

function formatDate(iso: string): string {
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long',
  });
}

function formatShortDate(iso: string): string {
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short',
  });
}

function formatFullDate(iso: string): string {
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
  });
}

/** Today's heading is the soft primary highlight so it stands out in the list of days. */
const DAY_HEADER_CLASSES = {
  today: 'bg-primary-soft',
  other: 'bg-surface-2',
} as const;

function isToday(iso: string): boolean {
  return iso === getTodayIsoDate();
}

function isTomorrow(iso: string): boolean {
  const todayStr = getTodayIsoDate();
  const d = new Date(todayStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return iso === d.toISOString().split('T')[0];
}

function dateLabel(iso: string): string {
  if (isToday(iso)) return 'Today';
  if (isTomorrow(iso)) return 'Tomorrow';
  return formatShortDate(iso);
}

function employeeDisplayName(
  employee: { first_name: string | null; last_name: string | null; preferred_name: string | null } | null | undefined,
): string {
  // `?? {}` preserves the old null handling: no employee row still reads
  // "Staff member" rather than an empty label.
  return displayName(employee ?? {}, 'Staff member');
}

type ShiftPremiumRow = {
  rate_multiplier: number | string | null;
  rate_override: number | string | null;
  premium_reason: string | null;
  premium_start_time: string | null;
  premium_end_time: string | null;
};

/**
 * Coerce a premium numeric column to a number, or null when absent.
 *
 * PostgREST returns `numeric` columns as STRINGS, so a multiplier stored as
 * `1.50` arrives as the string "1.50". Left as a string it breaks `=== 1.5`
 * badge comparisons and silently coerces during arithmetic. The shared pay
 * helper is defensive about this too, but we coerce at the DB boundary here so
 * every ShiftPremium/SessionPremium the portal builds already holds numbers.
 */
function toPremiumNumber(value: number | string | null | undefined): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Map a published-shift row to the ShiftPremium shape the pay helper expects. */
function toShiftPremium(row: ShiftPremiumRow): ShiftPremium {
  return {
    rateMultiplier: toPremiumNumber(row.rate_multiplier),
    rateOverride: toPremiumNumber(row.rate_override),
    premiumReason: row.premium_reason,
    premiumStartTime: row.premium_start_time,
    premiumEndTime: row.premium_end_time,
  };
}

/**
 * A non-numeric badge label for a shift's premium, e.g. "Double time" or
 * "Double time after 00:00" when only part of the shift is at premium.
 * Returns null when there is no premium, so no badge is shown.
 */
function premiumBadgeLabel(row: ShiftPremiumRow): string | null {
  // Coerce the numeric-as-string columns so a "1.50" behaves as 1.5 for the
  // multiplier comparisons inside premiumLabel (×1.5 → "Time and a half").
  const rateMultiplier = toPremiumNumber(row.rate_multiplier);
  const rateOverride = toPremiumNumber(row.rate_override);

  if (!hasPremium({ rateMultiplier, rateOverride })) return null;

  // baseRate isn't needed for the label unless an override is used without a
  // multiplier; the portal shows a friendly name, so pass a nominal base of 0
  // (premiumLabel falls back to "Premium" when it can't derive a factor).
  const label = premiumLabel(
    rateMultiplier,
    rateOverride,
    row.premium_reason,
    rateOverride ?? 0,
    0,
  ) || 'Premium';

  const start = row.premium_start_time ? formatTime12Hour(row.premium_start_time) : null;
  const end = row.premium_end_time ? formatTime12Hour(row.premium_end_time) : null;

  if (start && end) return `${label} ${start}-${end}`;
  if (start) return `${label} after ${start}`;
  if (end) return `${label} until ${end}`;
  return label;
}

function roleNameFromRow(row: UserRoleRow): string | null {
  if (Array.isArray(row.roles)) return row.roles[0]?.name ?? null;
  return row.roles?.name ?? null;
}

type DecidableShift = Pick<PortalShift, 'shift_date' | 'start_time' | 'first_published_at'>;

/** A deadline instant rendered in London wall-clock, e.g. "Sat 16 Aug 2026 at 5pm". */
function formatDeadlineInstant(instant: Date): string {
  return `${formatDateInLondon(instant, { weekday: 'short' })} ${formatDateTime12Hour(instant)}`;
}

/**
 * The deadline copy shown to the employee. Normally the two-week deadline; while
 * a late-publish grace window is open, the end of that window plus a short line
 * saying why it is different.
 *
 * ShiftDecisionControls renders this as "Auto-accepts on {label}.", so the
 * string must not end in its own full stop.
 */
function autoAcceptDeadlineLabel(shift: DecidableShift, now: Date): string {
  const graceEnd = latePublishGraceEnd(shift);
  if (graceEnd && now.getTime() < graceEnd.getTime()) {
    return `${formatDeadlineInstant(graceEnd)}, because this shift was published late `
      + `and you get ${LATE_PUBLISH_GRACE_HOURS} hours from publication to accept or reject it`;
  }
  return formatDeadlineInstant(acceptanceDeadlineInstant(shift.shift_date, shift.start_time));
}

function resolvePortalAcceptanceStatus(shift: PortalShift, now: Date): ShiftAcceptanceStatus | null {
  if (shift.acceptance_status === 'rejected') return 'rejected';

  const startMs = shiftStartInstant(shift.shift_date, shift.start_time).getTime();
  if (startMs <= now.getTime()) {
    return shift.acceptance_status === 'accepted' || shift.acceptance_status === 'auto_accepted'
      ? shift.acceptance_status
      : null;
  }

  // Inside the cutoff the decision is taken out of their hands, except while a
  // late-publish grace window is still open (D13), when they keep the choice.
  if (isInsideAcceptanceCutoff(shift.shift_date, shift.start_time, now)
    && !isInsideLatePublishGrace(shift, now)) {
    return 'auto_accepted';
  }

  return shift.acceptance_status ?? 'pending';
}

function periodHref(period: Pick<PayrollPeriod, 'year' | 'month'>): string {
  return `/portal/shifts?year=${period.year}&month=${period.month}`;
}

function parsePeriodParams(params: { year?: string; month?: string }): { year: number; month: number } | null {
  const year = Number(params.year);
  const month = Number(params.month);
  if (!Number.isInteger(year) || !Number.isInteger(month)) return null;
  if (year < 2020 || year > 2100 || month < 1 || month > 12) return null;
  return { year, month };
}

async function periodHasPortalData(
  supabase: SupabaseServerClient,
  employeeId: string,
  period: Pick<PayrollPeriod, 'period_start' | 'period_end'>,
  canViewAllShifts: boolean,
): Promise<boolean> {
  let query = supabase
    .from('rota_published_shifts')
    .select('*', { count: 'exact', head: true })
    .gte('shift_date', period.period_start)
    .lte('shift_date', period.period_end)
    .eq('status', 'scheduled');

  if (!canViewAllShifts) {
    query = query.or(`employee_id.eq.${employeeId},is_open_shift.eq.true`);
  }

  const { count } = await query;

  return Boolean(count && count > 0);
}

async function findAdjacentPeriod(
  supabase: SupabaseServerClient,
  employeeId: string,
  current: PayrollPeriod,
  direction: 'previous' | 'next',
  canViewAllShifts: boolean,
): Promise<PayrollPeriod | null> {
  const query = supabase
    .from('payroll_periods')
    .select('id, year, month, period_start, period_end')
    .order('period_start', { ascending: direction === 'next' })
    .limit(12);

  const { data } = direction === 'previous'
    ? await query.lt('period_end', current.period_start)
    : await query.gt('period_start', current.period_end);

  for (const period of (data ?? []) as PayrollPeriod[]) {
    if (await periodHasPortalData(supabase, employeeId, period, canViewAllShifts)) return period;
  }

  return null;
}

type PlannedShiftRow = {
  id: string;
  shift_date: string;
  start_time: string;
  end_time: string;
  unpaid_break_minutes: number;
  is_overnight: boolean;
  status: string;
  is_open_shift: boolean;
  acceptance_status: string | null;
  // numeric columns arrive from PostgREST as STRINGS; coerce before use.
  rate_multiplier: number | string | null;
  rate_override: number | string | null;
  premium_reason: string | null;
  premium_start_time: string | null;
  premium_end_time: string | null;
};

type SessionRow = {
  work_date: string;
  clock_in_at: string;
  clock_out_at: string | null;
  linked_shift_id: string | null;
  // numeric columns arrive from PostgREST as STRINGS; coerce before use.
  rate_multiplier: number | string | null;
  rate_override: number | string | null;
  premium_reason: string | null;
  premium_start_at: string | null;
  premium_end_at: string | null;
  pay_outside_rota: boolean | null;
};

async function buildPeriodSummary(
  supabase: SupabaseServerClient,
  employeeId: string,
  period: Pick<PayrollPeriod, 'period_start' | 'period_end'>,
  rateResolver: RateResolver,
  todayIso: string,
): Promise<PeriodSummary> {
  const startLabel = format(parseISO(period.period_start), 'd MMM');
  const endLabel = format(parseISO(period.period_end), 'd MMM');
  const periodLabel = `${startLabel} - ${endLabel}`;

  const { data: shifts } = await supabase
    .from('rota_published_shifts')
    .select('id, shift_date, start_time, end_time, unpaid_break_minutes, is_overnight, status, is_open_shift, acceptance_status, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time')
    .eq('employee_id', employeeId)
    .gte('shift_date', period.period_start)
    .lte('shift_date', period.period_end)
    .eq('status', 'scheduled')
    .eq('is_open_shift', false)
    .returns<PlannedShiftRow[]>();

  // Index published shifts by id so a worked session with no premium of its own
  // can fall back to the premium on the shift it is linked to (decision D4).
  const shiftPremiumById = new Map<string, PlannedShiftRow>();
  for (const shift of shifts ?? []) {
    shiftPremiumById.set(shift.id, shift);
  }

  let plannedHours = 0;
  let plannedPay: number | null = null;
  let plannedPremiumPay = 0;

  for (const shift of shifts ?? []) {
    if (shift.acceptance_status === 'rejected') continue;
    const hours = calculatePaidHours(
      shift.start_time, shift.end_time, shift.unpaid_break_minutes, shift.is_overnight,
    );
    plannedHours += hours;
    const rateInfo = rateResolver.resolve(shift.shift_date);
    if (rateInfo) {
      const result = computePlannedShiftPremiumPay(
        shift.shift_date,
        shift.start_time,
        shift.end_time,
        shift.unpaid_break_minutes,
        rateInfo.rate,
        toShiftPremium(shift),
        shift.is_overnight,
      );
      plannedPay = (plannedPay ?? 0) + result.pay;
      // Premium uplift = pay above what the flat base rate would have cost.
      plannedPremiumPay += result.premiumHours * (result.effectiveRate - rateInfo.rate);
    }
  }

  const actualCutoff = period.period_end < todayIso ? period.period_end : todayIso;
  const { data: sessions } = await supabase
    .from('timeclock_sessions')
    .select('work_date, clock_in_at, clock_out_at, linked_shift_id, rate_multiplier, rate_override, premium_reason, premium_start_at, premium_end_at, pay_outside_rota')
    .eq('employee_id', employeeId)
    .gte('work_date', period.period_start)
    .lte('work_date', actualCutoff)
    .eq('is_reviewed', true)
    .not('clock_out_at', 'is', null)
    .order('clock_in_at')
    .returns<SessionRow[]>();

  // Which rota shift each session belongs to, matched as payroll matches it: the shift it
  // is linked to, or else this person's shift that day starting within two hours of the
  // clock-in. Paid hours are tracked per shift so several sessions on one shift are still
  // capped at its rota hours.
  const matchedUnlinkedShiftIds = new Set<string>();
  const paidHoursByShiftId = new Map<string, number>();
  const rotaShiftFor = (session: SessionRow): PlannedShiftRow | null => {
    if (session.linked_shift_id) return shiftPremiumById.get(session.linked_shift_id) ?? null;
    const clockInMs = new Date(session.clock_in_at).getTime();
    let best: PlannedShiftRow | null = null;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const shift of shifts ?? []) {
      if (shift.shift_date !== session.work_date || matchedUnlinkedShiftIds.has(shift.id)) continue;
      if (shift.acceptance_status === 'rejected') continue;
      const diff = Math.abs(shiftStartInstant(shift.shift_date, shift.start_time).getTime() - clockInMs);
      if (diff <= 2 * 60 * 60 * 1000 && diff < bestDiff) {
        best = shift;
        bestDiff = diff;
      }
    }
    if (best) matchedUnlinkedShiftIds.add(best.id);
    return best;
  };

  let actualHours = 0;
  let actualPay: number | null = null;
  let actualPremiumPay = 0;

  for (const session of sessions ?? []) {
    // Pay sticks to rota times, as payroll does: a session is paid only inside its rota
    // shift's times and up to the shift's paid hours, unless a manager agreed the extra
    // time. A session with no rota shift is paid as clocked.
    const rotaShift = rotaShiftFor(session);
    const paid = rotaBoundedPaidInterval(
      session.clock_in_at,
      session.clock_out_at,
      rotaShift,
      session.pay_outside_rota === true,
    );
    if (!paid || session.clock_out_at === null) continue;
    let hours = paid.paidHours;
    if (rotaShift && session.pay_outside_rota !== true) {
      const rotaPaid = calculatePaidHours(
        rotaShift.start_time, rotaShift.end_time, rotaShift.unpaid_break_minutes, rotaShift.is_overnight,
      );
      const already = paidHoursByShiftId.get(rotaShift.id) ?? 0;
      hours = Math.min(hours, Math.max(0, Math.round((rotaPaid - already) * 100) / 100));
      paidHoursByShiftId.set(rotaShift.id, Math.round((already + hours) * 100) / 100);
    }
    actualHours += hours;
    const rateInfo = rateResolver.resolve(session.work_date);
    if (!rateInfo) continue;

    // Precedence: session's own premium → linked shift's premium → none (×1.0).
    // Coerce numeric-as-string columns so multiplier/override behave numerically.
    const sessionPremium: SessionPremium = {
      rateMultiplier: toPremiumNumber(session.rate_multiplier),
      rateOverride: toPremiumNumber(session.rate_override),
      premiumReason: session.premium_reason,
      premiumStartAt: session.premium_start_at,
      premiumEndAt: session.premium_end_at,
    };

    // Linked-shift fallback ONLY (no proximity matching), so this agrees with
    // the linked-only payroll rule: an un-overridden session inherits premium
    // from the PUBLISHED shift it is explicitly linked to, and nothing else.
    let linkedShiftPremium: SessionPremium | null = null;
    if (!hasPremium(sessionPremium) && session.linked_shift_id) {
      const linkedShift = shiftPremiumById.get(session.linked_shift_id);
      const linkedMultiplier = toPremiumNumber(linkedShift?.rate_multiplier);
      const linkedOverride = toPremiumNumber(linkedShift?.rate_override);
      if (linkedShift && hasPremium({ rateMultiplier: linkedMultiplier, rateOverride: linkedOverride })) {
        const { premiumStartAt, premiumEndAt } = resolveShiftWindowInstants(
          linkedShift.shift_date,
          linkedShift.start_time,
          linkedShift.end_time,
          linkedShift.is_overnight,
          linkedShift.premium_start_time,
          linkedShift.premium_end_time,
        );
        linkedShiftPremium = {
          rateMultiplier: linkedMultiplier,
          rateOverride: linkedOverride,
          premiumReason: linkedShift.premium_reason,
          premiumStartAt,
          premiumEndAt,
        };
      }
    }

    const effectivePremium = resolveSessionPremium(sessionPremium, linkedShiftPremium);
    const result = computeSessionPremiumPay(
      paid.paidStartAt, paid.paidEndAt, hours, rateInfo.rate, effectivePremium,
    );
    actualPay = (actualPay ?? 0) + result.pay;
    actualPremiumPay += result.premiumHours * (result.effectiveRate - rateInfo.rate);
  }

  const holidayPay = actualPay !== null
    ? Math.round(actualPay * HOLIDAY_PAY_PERCENTAGE * 100) / 100
    : null;

  // Premium UPLIFT (the extra above base) shown to staff = actual where it
  // exists, else planned. This is the uplift only, NOT the full premium-portion
  // pay that payroll's PayrollRow.premiumPay represents.
  const premiumUpliftPay = actualPay !== null
    ? Math.round(actualPremiumPay * 100) / 100
    : (plannedPay !== null ? Math.round(plannedPremiumPay * 100) / 100 : null);

  return {
    periodLabel,
    plannedHours: Math.round(plannedHours * 100) / 100,
    actualHours: Math.round(actualHours * 100) / 100,
    plannedPay: plannedPay !== null ? Math.round(plannedPay * 100) / 100 : null,
    actualPay: actualPay !== null ? Math.round(actualPay * 100) / 100 : null,
    holidayPay,
    premiumUpliftPay: premiumUpliftPay !== null && premiumUpliftPay > 0 ? premiumUpliftPay : null,
  };
}

export default async function MyShiftsPage({
  searchParams,
}: {
  searchParams: Promise<{ year?: string; month?: string }>;
}) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/auth/login');

  const { data: employee } = await supabase
    .from('employees')
    .select('employee_id, first_name, last_name, preferred_name, status, employment_end_date, calendar_token_version')
    .eq('auth_user_id', user.id)
    .in('status', ['Active', 'Started Separation'])
    .single();

  const closedMessage = employee ? portalClosedMessage(employee) : null;
  if (!employee || closedMessage) {
    return (
      <>
        <StandalonePageHeader title="My Shifts" subtitle="My shifts: your published shifts for this pay period" />
        <Alert tone="warning">
          {closedMessage ?? 'Your account is not linked to an employee profile. Please contact your manager.'}
        </Alert>
      </>
    );
  }

  const today = getTodayIsoDate();
  const admin = createAdminClient();
  const { data: userRoles } = await admin
    .from('user_roles')
    .select('roles(name)')
    .eq('user_id', user.id)
    .returns<UserRoleRow[]>();
  const isPortalShiftManager = (userRoles ?? [])
    .map(roleNameFromRow)
    .includes(PORTAL_SHIFT_MANAGER_ROLE);

  const resolvedParams = await searchParams;
  const requestedPeriod = parsePeriodParams(resolvedParams ?? {});
  const currentPeriod = await getOrCreatePayrollPeriodForDateRecord(today);
  const period = requestedPeriod
    ? await getOrCreatePayrollPeriodRecord(requestedPeriod.year, requestedPeriod.month)
    : currentPeriod;

  let shiftsQuery = supabase
    .from('rota_published_shifts')
    .select('*')
    .gte('shift_date', period.period_start)
    .lte('shift_date', period.period_end)
    .eq('status', 'scheduled')
    .eq('is_open_shift', false);

  if (!isPortalShiftManager) {
    shiftsQuery = shiftsQuery.eq('employee_id', employee.employee_id);
  }

  // Venue calendar notes a manager has ticked "Show to staff". Staff cannot read the table
  // themselves, so this goes through the service-role client, which is safe here because the
  // visitor is already known to be a signed-in, linked employee and only titles and dates are read.
  const notesWindow = staffNotesWindow(today, period.period_start, period.period_end);

  const [
    previousPeriod,
    nextPeriod,
    shiftsResult,
    openShiftsResult,
    couldntWorkResult,
    paySettingsResult,
    staffNotesResult,
  ] = await Promise.all([
    findAdjacentPeriod(supabase, employee.employee_id, period, 'previous', isPortalShiftManager),
    findAdjacentPeriod(supabase, employee.employee_id, period, 'next', isPortalShiftManager),
    shiftsQuery
      .order('shift_date')
      .order('start_time'),
    supabase
      .from('rota_published_shifts')
      .select('*')
      .eq('is_open_shift', true)
      .eq('status', 'scheduled')
      .gte('shift_date', period.period_start)
      .lte('shift_date', period.period_end)
      .order('shift_date')
      .order('start_time'),
    supabase
      .from('rota_shifts')
      .select('id, shift_date, sick_reason, created_at')
      .eq('employee_id', employee.employee_id)
      .eq('status', 'sick')
      .gte('shift_date', period.period_start)
      .lte('shift_date', period.period_end)
      .order('shift_date', { ascending: false })
      .limit(31),
    supabase
      .from('employee_pay_settings')
      .select('pay_type')
      .eq('employee_id', employee.employee_id)
      .single(),
    notesWindow
      ? loadStaffCalendarNotes(admin, notesWindow)
      : Promise.resolve<StaffCalendarNotesResult>({ ok: true, notes: [] }),
  ]);

  const now = new Date();
  const rawShifts = (shiftsResult.data ?? []) as PortalShift[];
  const employeeNameById = new Map<string, string>();

  if (isPortalShiftManager) {
    const shiftEmployeeIds = Array.from(new Set(
      rawShifts
        .map(shift => shift.employee_id)
        .filter((employeeId): employeeId is string => Boolean(employeeId)),
    ));

    if (shiftEmployeeIds.length > 0) {
      const { data: shiftEmployees } = await admin
        .from('employees')
        .select('employee_id, first_name, last_name, preferred_name')
        .in('employee_id', shiftEmployeeIds);

      for (const shiftEmployee of shiftEmployees ?? []) {
        employeeNameById.set(
          shiftEmployee.employee_id,
          employeeDisplayName({
            first_name: shiftEmployee.first_name,
            last_name: shiftEmployee.last_name,
            preferred_name: shiftEmployee.preferred_name,
          }),
        );
      }
    }
  }

  const shifts = rawShifts
    .map(shift => {
      const acceptanceStatus = resolvePortalAcceptanceStatus(shift, now);
      return {
        ...shift,
        employee_name: shift.employee_id ? employeeNameById.get(shift.employee_id) ?? null : null,
        acceptance_status: acceptanceStatus,
        auto_accept_reason: acceptanceStatus === 'auto_accepted'
          ? shift.auto_accept_reason ?? SHIFT_AUTO_ACCEPT_POLICY_NOTE
          : shift.auto_accept_reason,
      };
    })
    .filter(shift => shift.acceptance_status !== 'rejected');
  const openShifts = (openShiftsResult.data ?? []) as PortalShift[];
  const couldntWorkRecords = (couldntWorkResult.data ?? []) as CouldntWorkRecord[];
  // A list that failed to load says so instead of looking empty.
  const shiftsFailed = Boolean(shiftsResult.error);
  const openShiftsFailed = Boolean(openShiftsResult.error);
  const couldntWorkFailed = Boolean(couldntWorkResult.error);

  const openShiftIds = openShifts.map(shift => shift.id);
  const { data: openShiftRequests } = openShiftIds.length > 0
    ? await supabase
        .from('rota_open_shift_requests')
        .select('shift_id')
        .eq('employee_id', employee.employee_id)
        .eq('status', 'pending')
        .in('shift_id', openShiftIds)
    : { data: [] as { shift_id: string }[] };
  const requestedOpenShiftIds = new Set((openShiftRequests ?? []).map(request => request.shift_id as string));

  let currentSummary: PeriodSummary | null = null;
  const isHourly = !paySettingsResult.data || paySettingsResult.data.pay_type === 'hourly';
  if (isHourly) {
    const rateResolver = await getBatchHourlyRates(employee.employee_id);
    currentSummary = await buildPeriodSummary(supabase, employee.employee_id, period, rateResolver, today);
  }

  const byDate = shifts.reduce<Record<string, PortalShift[]>>((acc, shift) => {
    if (!acc[shift.shift_date]) acc[shift.shift_date] = [];
    acc[shift.shift_date].push(shift);
    return acc;
  }, {});
  const dates = Object.keys(byDate).sort();

  // A greeting, so use the name they go by. 'there' keeps "Hi there" readable
  // when an employee record somehow carries no name at all.
  const calToken = generateCalendarToken(employee.employee_id, employee.calendar_token_version ?? 0);
  const feedUrl = `${getAppUrl()}/api/portal/calendar-feed?employee_id=${employee.employee_id}&token=${calToken}`;

  return (
    <>
      <StandalonePageHeader
        title="My Shifts"
        subtitle={`My shifts: ${isPortalShiftManager ? 'the' : 'your'} published shifts for this pay period`}
      />

      <Card>
        <CardBody className="flex items-center justify-between gap-3">
          {previousPeriod ? (
            <LinkButton href={periodHref(previousPeriod)} variant="secondary" size="sm">
              Previous
            </LinkButton>
          ) : (
            <Button type="button" variant="secondary" size="sm" disabled>Previous</Button>
          )}

          <div className="text-center">
            <p className="text-sm font-semibold text-text">
              {format(parseISO(period.period_start), 'd MMM')} - {format(parseISO(period.period_end), 'd MMM yyyy')}
            </p>
            <p className="text-xs text-text-muted">
              {format(parseISO(`${period.year}-${String(period.month).padStart(2, '0')}-01`), 'MMMM yyyy')} payroll
            </p>
          </div>

          {nextPeriod ? (
            <LinkButton href={periodHref(nextPeriod)} variant="secondary" size="sm">
              Next
            </LinkButton>
          ) : (
            <Button type="button" variant="secondary" size="sm" disabled>Next</Button>
          )}
        </CardBody>
      </Card>

      {currentSummary && <PaySummaryCard current={currentSummary} />}

      <StaffNotesSection
        notes={staffNotesResult.ok ? staffNotesResult.notes : []}
        failed={!staffNotesResult.ok}
        today={today}
      />

      {shiftsFailed ? (
        <Alert tone="danger">Your shifts could not be loaded. Refresh the page to try again.</Alert>
      ) : dates.length === 0 ? (
        <Card padding="none">
          <Empty
            size="sm"
            icon="calendar"
            title="No shifts for this period"
            description="Check another period or wait for your manager to publish the rota."
          />
        </Card>
      ) : (
        <div className="space-y-3">
          {dates.map(date => (
            <Card key={date}>
              <CardHeader
                title={isToday(date) || isTomorrow(date) ? dateLabel(date) : formatDate(date)}
                subtitle={isToday(date) || isTomorrow(date) ? formatDate(date) : undefined}
                className={DAY_HEADER_CLASSES[isToday(date) ? 'today' : 'other']}
              />
              <ul className="divide-y divide-border">
                {byDate[date].map(shift => {
                  const isOwnShift = shift.employee_id === employee.employee_id;
                  const isOtherStaffShift = isPortalShiftManager && !isOwnShift;
                  const paidHours = calculatePaidHours(
                    shift.start_time,
                    shift.end_time,
                    shift.unpaid_break_minutes,
                    shift.is_overnight,
                  );
                  const premiumBadge = premiumBadgeLabel(shift);
                  return (
                    <li
                      key={shift.id}
                      className={cn('px-pad-card py-3', isOtherStaffShift && 'bg-surface-2 text-text-muted')}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          {isPortalShiftManager && (
                            <p className={`mb-1 text-xs font-semibold ${isOwnShift ? 'text-primary' : 'text-text-muted'}`}>
                              {isOwnShift ? 'You' : shift.employee_name ?? 'Staff member'}
                            </p>
                          )}
                          {shift.name && (
                            <p className={`text-sm font-semibold ${isOtherStaffShift ? 'text-text-muted' : 'text-text'}`}>
                              {shift.name}
                            </p>
                          )}
                          <p className={`text-sm font-medium ${isOtherStaffShift ? 'text-text-muted' : 'text-text'}`}>
                            {formatTime12Hour(shift.start_time)} - {formatTime12Hour(shift.end_time)}
                            {shift.is_overnight ? ' (+1)' : ''}
                          </p>
                          <div className="flex flex-wrap items-center gap-2 mt-1">
                            <Badge size="sm" className={isOtherStaffShift ? undefined : rotaDepartmentClasses(shift.department)}>
                              {shift.department}
                            </Badge>
                            <span className={`text-xs ${isOtherStaffShift ? 'text-text-soft' : 'text-text-muted'}`}>
                              {paidHours.toFixed(1)}h paid
                            </span>
                            {shift.unpaid_break_minutes > 0 && (
                              <span className="text-xs text-text-soft">
                                {shift.unpaid_break_minutes} min break
                              </span>
                            )}
                            {premiumBadge ? (
                              <Badge tone={shiftPremiumTone(isOtherStaffShift)} size="sm">
                                {premiumBadge}
                              </Badge>
                            ) : null}
                          </div>
                          {shift.notes && (
                            <p className={`mt-1 text-xs ${isOtherStaffShift ? 'text-text-soft' : 'text-text-muted'}`}>
                              {shift.notes}
                            </p>
                          )}
                        </div>
                      </div>
                      {isOwnShift && (
                        <ShiftDecisionControls
                          shiftId={shift.id}
                          acceptanceStatus={shift.acceptance_status}
                          acceptedAt={shift.acceptance_decided_at}
                          autoAcceptReason={shift.auto_accept_reason}
                          autoAcceptDeadline={autoAcceptDeadlineLabel(shift, now)}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            </Card>
          ))}
        </div>
      )}

      <Section
        title="Open Shifts This Pay Period"
        description="You can ask to work these shifts. A manager still needs to approve it."
      >
        {openShiftsFailed ? (
          <Alert tone="danger">Open shifts could not be loaded. Refresh the page to try again.</Alert>
        ) : (
          <Card padding="none">
            {openShifts.length === 0 ? (
              <Empty size="sm" title="No open shifts for this period" />
            ) : (
              <ul className="divide-y divide-border">
                {openShifts.map(shift => {
                  const paidHours = calculatePaidHours(shift.start_time, shift.end_time, shift.unpaid_break_minutes, shift.is_overnight);
                  const premiumBadge = premiumBadgeLabel(shift);
                  return (
                    <li key={shift.id} className="px-pad-card py-3">
                      {/* Wraps so the request form drops below the shift details on a phone. */}
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <p className="text-sm font-medium text-text">
                            {formatFullDate(shift.shift_date)} · {formatTime12Hour(shift.start_time)} - {formatTime12Hour(shift.end_time)}
                            {shift.is_overnight ? ' (+1)' : ''}
                          </p>
                          <div className="flex flex-wrap items-center gap-2 mt-1">
                            <Badge size="sm" className={rotaDepartmentClasses(shift.department)}>
                              {shift.department}
                            </Badge>
                            <span className="text-xs text-text-muted">{paidHours.toFixed(1)}h paid</span>
                            {premiumBadge ? (
                              <Badge tone={shiftPremiumTone(false)} size="sm">
                                {premiumBadge}
                              </Badge>
                            ) : null}
                          </div>
                        </div>
                        <OpenShiftRequestButton shiftId={shift.id} alreadyRequested={requestedOpenShiftIds.has(shift.id)} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        )}
      </Section>

      <Section
        title="Couldn't Work"
        description="Records for this pay period, added by your manager in the rota."
      >
        {couldntWorkFailed ? (
          <Alert tone="danger">Couldn&apos;t Work records could not be loaded. Refresh the page to try again.</Alert>
        ) : (
          <Card padding="none">
            {couldntWorkRecords.length === 0 ? (
              <Empty size="sm" title="No Couldn't Work days for this period" />
            ) : (
              <ul className="divide-y divide-border">
                {couldntWorkRecords.map(record => (
                  <li key={record.id} className={cn('px-pad-card py-3', ROTA_SHIFT_STATUS_CLASSES.sick)}>
                    <p className="text-sm font-medium">{formatFullDate(record.shift_date)}</p>
                    <p className="mt-0.5 text-xs">{record.sick_reason || 'No reason recorded'}</p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
      </Section>

      <CalendarSubscribeButton feedUrl={feedUrl} />

      {currentSummary && (
        <p id="pay-disclaimer" className="text-xs text-text-soft leading-relaxed">
          These figures are provided for guidance only. Your actual pay may differ due to required
          statutory deductions including PAYE income tax, National Insurance contributions, student
          loan repayments, and any other applicable deductions. Please refer to your payslip for
          confirmed net pay.
        </p>
      )}
    </>
  );
}
