'use server';

import { assertWritable } from '@/lib/handover/readOnly'
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkUserPermission } from '@/app/actions/rbac';
import { revalidatePath } from 'next/cache';
import {
  calculateActualPaidHours,
  calculatePaidHours,
  rotaBoundedPaidInterval,
  computeSessionPremiumPay,
  resolveSessionPremium,
  resolveShiftWindowInstants,
  type SessionPremium,
} from '@/lib/rota/pay-calculator';
import { updateTimeclockSession, createTimeclockSession, deleteTimeclockSession } from '@/app/actions/timeclock';
import { buildPayrollWorkbook, getPayrollFilename, type PayrollRow } from '@/lib/rota/excel-export';
import { buildPayrollEmailHtml, buildEarningsAlertEmailHtml, type PayrollEmployeeSummary, type LeavingEmployee } from '@/lib/rota/email-templates';
import { sendEmail } from '@/lib/email/emailService';
import { toZonedTime, fromZonedTime } from 'date-fns-tz';
import { groupRateRows, resolveHourlyRateOn } from '@/lib/rota/pay-rate-resolver';
import {
  clearOrMarkStalePayrollApproval,
  clearPayrollApprovalsForDate,
  PAYROLL_SENT_LOCK_MESSAGE,
  payrollApprovalNotClearedWarning,
  sentPayrollLockForDate,
} from '@/lib/rota/payroll-approval-invalidation';
import { earningsOverThreshold, EARNINGS_ALERT_THRESHOLD } from '@/lib/rota/payroll-earnings-alert';
import { fetchAllRows } from '@/lib/supabase/paged-read';
import { logAuditEvent } from '@/app/actions/audit';
import { loadRotaSettings } from '@/lib/rota/settings-loader';
import {
  PAYROLL_COULDNT_WORK_FLAG,
  PAYROLL_NO_CLOCK_IN_FLAG,
  PAYROLL_NOT_CHECKED_FLAG,
  PAYROLL_OPEN_FLAG,
  PAYROLL_OUTSIDE_ROTA_FLAG,
} from '@/lib/rota/payroll-flags';
import { formatDateInLondon, getTodayIsoDate } from '@/lib/dateUtils';
import {
  hasPayrollVariance,
  isValidPayrollMonth,
  payrollApprovalBlockers,
  planAdjacentPayrollPeriodEdges,
  validatePayrollPeriodRange,
} from '@/lib/rota/payroll-guards';
import { settleRotaEmailLogWrite } from '@/lib/rota/email-log';
import { settleWrite } from '@/lib/supabase/settle-write';
import {
  PAYROLL_PERIOD_FUTURE_MONTHS,
} from '@/lib/rota/payroll-periods';
import {
  ensurePayrollPeriodsAheadRecords,
  getOrCreatePayrollPeriodForDateRecord,
  getOrCreatePayrollPeriodRecord,
} from '@/lib/rota/payroll-period-store';

// ---------------------------------------------------------------------------
// Payroll periods
// ---------------------------------------------------------------------------

export type PayrollPeriod = {
  id: string;
  year: number;
  month: number;
  period_start: string; // YYYY-MM-DD
  period_end: string;   // YYYY-MM-DD
};

async function assertPayrollPeriodAccess(): Promise<void> {
  assertWritable('payroll')
  const [canViewPayroll, canViewTimeclock, canViewRota] = await Promise.all([
    checkUserPermission('payroll', 'view'),
    checkUserPermission('timeclock', 'view'),
    checkUserPermission('rota', 'view'),
  ]);

  if (!canViewPayroll && !canViewTimeclock && !canViewRota) {
    throw new Error('Permission denied');
  }
}

function toLocalHHMM(isoUtc: string | null | undefined): string | null {
  if (!isoUtc) return null;
  const local = toZonedTime(new Date(isoUtc), 'Europe/London');
  return local.getHours().toString().padStart(2, '0') + ':' + local.getMinutes().toString().padStart(2, '0');
}

/**
 * Clears the month's payroll approval after an edit, so the approved snapshot cannot
 * outlive the figures it was taken from. A month already emailed keeps its approval and is
 * marked as changed instead (the payroll screen's own edits are refused before this for a
 * sent month, so that only happens in a race). Returns false when a write failed (already
 * reported): the edit itself has saved by then, so the caller must say so and tell the user
 * the approval is now out of date.
 */
async function invalidatePayrollApproval(
  supabase: ReturnType<typeof createAdminClient>,
  year: number,
  month: number,
): Promise<boolean> {
  return clearOrMarkStalePayrollApproval(supabase, year, month);
}

/**
 * PAYROLL_SENT_LOCK_MESSAGE when the month's payroll has been emailed to the accountant, so a
 * manager edit from the payroll screen is refused until someone reopens the month. A failed
 * read refuses too: an edit must never slip past the lock because the check could not run.
 */
async function payrollMonthLock(
  supabase: ReturnType<typeof createAdminClient>,
  year: number,
  month: number,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('payroll_month_approvals')
    .select('email_sent_at')
    .eq('year', year)
    .eq('month', month)
    .maybeSingle();
  if (error) {
    console.error('[payroll] Failed to check whether the month was sent:', { year, month, code: error.code, message: error.message });
    return 'Could not check whether this month has been sent to the accountant. Please try again.';
  }
  return data?.email_sent_at ? PAYROLL_SENT_LOCK_MESSAGE : null;
}

function payrollMonthKey(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`;
}

/**
 * The error for an edit that saved while the month's approval could not be cleared.
 * It says the change stands, so nobody repeats it believing it was lost.
 */
function approvalNotClearedError(year: number, month: number, saved: string): string {
  return `${saved}, but the payroll approval for ${payrollMonthLabel(year, month)} could not be cleared, so the approved figures are now out of date. Please try again to clear it, or tell the developer if this keeps happening.`;
}

function payrollMonthLabel(year: number, month: number): string {
  return formatDateInLondon(`${year}-${String(month).padStart(2, '0')}-01T12:00:00Z`, {
    month: 'long',
    year: 'numeric',
  });
}

export async function getOrCreatePayrollPeriod(year: number, month: number): Promise<PayrollPeriod> {
  await assertPayrollPeriodAccess();
  return getOrCreatePayrollPeriodRecord(year, month);
}

export async function getOrCreatePayrollPeriodForDate(anchorDateIso: string = getTodayIsoDate()): Promise<PayrollPeriod> {
  await assertPayrollPeriodAccess();
  return getOrCreatePayrollPeriodForDateRecord(anchorDateIso);
}

export async function ensurePayrollPeriodsAhead(
  anchorDateIso: string = getTodayIsoDate(),
  futureMonths: number = PAYROLL_PERIOD_FUTURE_MONTHS,
): Promise<PayrollPeriod[]> {
  await assertPayrollPeriodAccess();
  return ensurePayrollPeriodsAheadRecords(anchorDateIso, futureMonths);
}

export async function updatePayrollPeriod(
  year: number,
  month: number,
  periodStart: string,
  periodEnd: string,
): Promise<{ success: true; data: PayrollPeriod } | { success: false; error: string }> {
  const canApprove = await checkUserPermission('payroll', 'approve');
  if (!canApprove) return { success: false, error: 'Permission denied' };
  if (!isValidPayrollMonth(year, month)) return { success: false, error: 'Invalid payroll month' };

  const validationError = validatePayrollPeriodRange(periodStart, periodEnd);
  if (validationError) return { success: false, error: validationError };

  const sessionClient = await createClient();
  const { data: { user } } = await sessionClient.auth.getUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const supabase = createAdminClient();

  const lock = await payrollMonthLock(supabase, year, month);
  if (lock) return { success: false, error: lock };

  const { data: before, error: beforeError } = await supabase
    .from('payroll_periods')
    .select('period_start, period_end')
    .eq('year', year)
    .eq('month', month)
    .maybeSingle();
  if (beforeError) return { success: false, error: 'The pay period could not be loaded. Please try again.' };

  // Keep the periods joined up. A day between two periods disappears from the staff
  // portal and from both months' pay (December 2026: 18 to 24 Dec went missing).
  const previousMonth = month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
  const nextMonth = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  const [previousResult, nextResult] = await Promise.all([
    supabase
      .from('payroll_periods')
      .select('id, year, month, period_start, period_end')
      .eq('year', previousMonth.year)
      .eq('month', previousMonth.month)
      .maybeSingle(),
    supabase
      .from('payroll_periods')
      .select('id, year, month, period_start, period_end')
      .eq('year', nextMonth.year)
      .eq('month', nextMonth.month)
      .maybeSingle(),
  ]);
  if (previousResult.error || nextResult.error) {
    return { success: false, error: 'The neighbouring pay periods could not be checked. Please try again.' };
  }
  const previousPeriod = (previousResult.data ?? null) as PayrollPeriod | null;
  const nextPeriod = (nextResult.data ?? null) as PayrollPeriod | null;

  const plan = planAdjacentPayrollPeriodEdges(periodStart, periodEnd, previousPeriod, nextPeriod);
  if (!plan.ok) return { success: false, error: plan.error };

  // A month whose payroll has already gone to the accountant must not change quietly.
  const movingNeighbours = [
    plan.previousEnd ? previousMonth : null,
    plan.nextStart ? nextMonth : null,
  ].filter((m): m is { year: number; month: number } => m !== null);
  for (const neighbour of movingNeighbours) {
    const { data: sent, error: sentError } = await supabase
      .from('payroll_month_approvals')
      .select('email_sent_at')
      .eq('year', neighbour.year)
      .eq('month', neighbour.month)
      .maybeSingle();
    if (sentError) {
      return { success: false, error: 'The neighbouring pay periods could not be checked. Please try again.' };
    }
    if (sent?.email_sent_at) {
      return {
        success: false,
        error: `These dates would change ${payrollMonthLabel(neighbour.year, neighbour.month)}, whose payroll has already been sent. Pick dates that still join up with it.`,
      };
    }
  }

  const { data, error } = await supabase
    .from('payroll_periods')
    .upsert(
      { year, month, period_start: periodStart, period_end: periodEnd },
      { onConflict: 'year,month' },
    )
    .select('id, year, month, period_start, period_end')
    .single();

  if (error) return { success: false, error: error.message };

  const neighbourFailures: string[] = [];
  const neighbourMoves: { period: PayrollPeriod; patch: Partial<PayrollPeriod> }[] = [];
  if (plan.previousEnd && previousPeriod) {
    neighbourMoves.push({ period: previousPeriod, patch: { period_end: plan.previousEnd } });
  }
  if (plan.nextStart && nextPeriod) {
    neighbourMoves.push({ period: nextPeriod, patch: { period_start: plan.nextStart } });
  }

  // Every month whose dates changed loses its approval. Try them all, even after a failure,
  // so one refused delete never leaves another changed month with a stale approval.
  const changedMonths: { year: number; month: number }[] = [{ year, month }];
  for (const move of neighbourMoves) {
    const { error: moveError } = await supabase
      .from('payroll_periods')
      .update(move.patch)
      .eq('id', move.period.id);
    if (moveError) {
      neighbourFailures.push(payrollMonthLabel(move.period.year, move.period.month));
      continue;
    }
    changedMonths.push({ year: move.period.year, month: move.period.month });
  }

  const approvalsNotCleared: { year: number; month: number }[] = [];
  for (const changed of changedMonths) {
    if (!(await invalidatePayrollApproval(supabase, changed.year, changed.month))) {
      approvalsNotCleared.push(changed);
    }
  }

  void logAuditEvent({
    user_id: user.id,
    ...(user.email && { user_email: user.email }),
    operation_type: 'update',
    resource_type: 'payroll_period',
    resource_id: payrollMonthKey(year, month),
    operation_status: neighbourFailures.length > 0 ? 'failure' : 'success',
    old_values: before ? { period_start: before.period_start, period_end: before.period_end } : undefined,
    new_values: { period_start: periodStart, period_end: periodEnd },
    additional_info: {
      neighbour_moves: neighbourMoves.map(move => ({ month: payrollMonthKey(move.period.year, move.period.month), ...move.patch })),
      neighbour_failures: neighbourFailures,
      approvals_not_cleared: approvalsNotCleared.map(m => payrollMonthKey(m.year, m.month)),
    },
  });

  revalidatePath('/rota/payroll');
  revalidatePath('/portal/shifts');
  if (neighbourFailures.length > 0) {
    return {
      success: false,
      error: `The pay period dates were saved, but ${neighbourFailures.join(' and ')} could not be moved to join up, so some days may be missing from a pay period. Please save again.`,
    };
  }
  if (approvalsNotCleared.length > 0) {
    const first = approvalsNotCleared[0];
    return { success: false, error: approvalNotClearedError(first.year, first.month, 'The pay period dates were saved') };
  }
  return { success: true, data: data as PayrollPeriod };
}

export type PayrollMonthApproval = {
  id: string;
  year: number;
  month: number;
  approved_at: string;
  approved_by: string;
  snapshot: unknown;
  email_sent_at: string | null;
  email_sent_by: string | null;
  /** Set when pay changed after the email was sent (a kiosk clock event, the auto-close, a rota edit). */
  stale_since: string | null;
};

const APPROVAL_COLUMNS = 'id, year, month, approved_at, approved_by, snapshot, email_sent_at, email_sent_by, stale_since';

// ---------------------------------------------------------------------------
// Get payroll review data for a month
// Returns planned vs actual per hourly employee
// ---------------------------------------------------------------------------

export async function getPayrollMonthData(year: number, month: number, knownPeriod?: PayrollPeriod): Promise<
  { success: true; data: PayrollRow[]; employees: PayrollEmployeeSummary[] } | { success: false; error: string }
> {
  const canView = await checkUserPermission('payroll', 'view');
  if (!canView) return { success: false, error: 'Permission denied' };
  if (!isValidPayrollMonth(year, month)) return { success: false, error: 'Invalid payroll month' };

  const supabase = await createClient();

  // The page has already loaded the period, so it passes it in rather than read it twice. Only
  // a period for this same month with valid dates is used; anything else is read afresh.
  const period =
    knownPeriod &&
    knownPeriod.year === year &&
    knownPeriod.month === month &&
    validatePayrollPeriodRange(knownPeriod.period_start, knownPeriod.period_end) === null
      ? knownPeriod
      : await getOrCreatePayrollPeriodRecord(year, month);
  const monthStart = period.period_start;
  const monthEnd = period.period_end;
  const todayIso = getTodayIsoDate();

  // Fetch everything needed in parallel: shifts, sessions, and all rate-lookup tables.
  // Rate data is fetched once here and computed in-memory below. Shifts and sessions are paged,
  // because Supabase stops at 1,000 rows without saying so.
  const readAll = async <T,>(
    label: string,
    runPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  ): Promise<{ data: T[] | null; error: string | null }> => {
    try {
      return { data: await fetchAllRows(runPage, { label }), error: null };
    } catch (thrown) {
      console.error(`[payroll] ${label} failed:`, thrown instanceof Error ? thrown.message : String(thrown));
      return { data: null, error: label };
    }
  };

  const [
    { data: shifts, error: shiftsError },
    { data: sessions, error: sessionsError },
    { data: paySettings, error: paySettingsError },
    { data: rateOverrides, error: rateOverridesError },
    { data: ageBands, error: ageBandsError },
    { data: bandRates, error: bandRatesError },
  ] = await Promise.all([
    readAll('shifts', (from, to) =>
      supabase
        .from('rota_shifts')
        .select(`
          id, employee_id, shift_date, start_time, end_time, unpaid_break_minutes, is_overnight, status,
          department, sick_reason, rate_multiplier, rate_override, premium_reason, premium_start_time, premium_end_time,
          employees!rota_shifts_employee_id_fkey(employee_id, first_name, last_name, date_of_birth)
        `)
        .gte('shift_date', monthStart)
        .lte('shift_date', monthEnd)
        .neq('status', 'cancelled')
        .order('employee_id')
        .order('shift_date')
        .order('start_time')
        .order('id')
        .range(from, to)),
    readAll('sessions', (from, to) =>
      supabase
        .from('timeclock_sessions')
        .select(`
          id, employee_id, work_date, clock_in_at, clock_out_at, linked_shift_id, is_auto_close, is_unscheduled,
          is_reviewed, notes, manager_note, pay_outside_rota, rate_multiplier, rate_override, premium_reason,
          premium_start_at, premium_end_at,
          employees!timeclock_sessions_employee_id_fkey(employee_id, first_name, last_name, date_of_birth)
        `)
        .gte('work_date', monthStart)
        .lte('work_date', monthEnd)
        .order('work_date')
        .order('clock_in_at')
        .order('id')
        .range(from, to)),
    supabase
      .from('employee_pay_settings')
      .select('employee_id, pay_type'),
    supabase
      .from('employee_rate_overrides')
      .select('employee_id, hourly_rate, effective_from'),
    supabase
      .from('pay_age_bands')
      .select('id, min_age, max_age')
      .eq('is_active', true),
    supabase
      .from('pay_band_rates')
      .select('band_id, hourly_rate, effective_from'),
  ]);

  if (shiftsError || sessionsError || paySettingsError || rateOverridesError || ageBandsError || bandRatesError) {
    const failedDatasets = [
      shiftsError && 'shifts',
      sessionsError && 'sessions',
      paySettingsError && 'pay settings',
      rateOverridesError && 'rate overrides',
      ageBandsError && 'age bands',
      bandRatesError && 'band rates',
    ].filter(Boolean).join(', ');
    return { success: false, error: `Failed to load payroll data: ${failedDatasets}` };
  }

  const salaryEmployeeIds = new Set(
    (paySettings ?? [])
      .filter(s => s.pay_type === 'salaried')
      .map(s => s.employee_id),
  );

  // Build a DOB map from both shifts and sessions joins
  const dobMap = new Map<string, string>();
  for (const s of shifts ?? []) {
    const emp = (s as Record<string, unknown>).employees as { employee_id: string; date_of_birth: string | null } | null;
    if (emp?.date_of_birth) dobMap.set(emp.employee_id, emp.date_of_birth);
  }
  for (const s of sessions ?? []) {
    const emp = (s as Record<string, unknown>).employees as { employee_id: string; date_of_birth: string | null } | null;
    if (emp?.date_of_birth && !dobMap.has(emp.employee_id)) dobMap.set(emp.employee_id, emp.date_of_birth);
  }

  const overridesByEmployee = groupRateRows(rateOverrides ?? [], row => row.employee_id);
  const bandRatesByBand = groupRateRows(bandRates ?? [], row => row.band_id);

  // In-memory rate lookup through the shared rule (the higher of personal and age-band rate).
  function getHourlyRateSync(
    employeeId: string,
    shiftDate: string,
  ): { rate: number; source: 'override' | 'age_band' } | null {
    if (salaryEmployeeIds.has(employeeId)) return null;
    return resolveHourlyRateOn(
      {
        overrides: overridesByEmployee.get(employeeId) ?? [],
        dateOfBirth: dobMap.get(employeeId) ?? null,
        bands: ageBands ?? [],
        bandRates: bandRatesByBand,
      },
      shiftDate,
    );
  }

  // Postgres `numeric` columns come back over the wire as STRINGS (e.g. "1.50"),
  // not JS numbers. Coerce them so `rateMultiplier`/`rateOverride` are real
  // numbers everywhere downstream (===, arithmetic, the frozen snapshot). Empty /
  // null / NaN all collapse to null ("no premium").
  function toNumericOrNull(value: unknown): number | null {
    if (value == null || value === '') return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
  }

  // Read the five session premium columns off a raw timeclock_sessions row.
  // These arrive in the session select above; NULL multiplier + NULL override = no premium.
  function sessionPremiumFromRow(session: Record<string, unknown>): SessionPremium {
    return {
      rateMultiplier: toNumericOrNull(session.rate_multiplier),
      rateOverride: toNumericOrNull(session.rate_override),
      premiumReason: (session.premium_reason as string | null) ?? null,
      premiumStartAt: (session.premium_start_at as string | null) ?? null,
      premiumEndAt: (session.premium_end_at as string | null) ?? null,
    };
  }

  // Convert a matched shift's time-of-day premium window into instants clamped
  // onto the shift date (overnight-aware), so the paid path can measure overlap
  // against the actual clock-in/out. Returns null when the shift carries no
  // premium, so the precedence resolver falls through to ×1.0.
  function linkedShiftPremiumFromShift(shift: Record<string, unknown>): SessionPremium | null {
    const rateMultiplier = toNumericOrNull(shift.rate_multiplier);
    const rateOverride = toNumericOrNull(shift.rate_override);
    if (rateMultiplier == null && rateOverride == null) return null;

    const { premiumStartAt, premiumEndAt } = resolveShiftWindowInstants(
      shift.shift_date as string,
      shift.start_time as string,
      shift.end_time as string,
      Boolean(shift.is_overnight),
      (shift.premium_start_time as string | null) ?? null,
      (shift.premium_end_time as string | null) ?? null,
    );

    return {
      rateMultiplier,
      rateOverride,
      premiumReason: (shift.premium_reason as string | null) ?? null,
      premiumStartAt,
      premiumEndAt,
    };
  }

  // Cost a worked session, applying the resolved premium (session → shift → ×1.0).
  // Returns null when there is nothing to cost (no hours worked or no base rate,
  // i.e. salaried/undeterminable), leaving totalPay null as before.
  function costRow(
    session: Record<string, unknown> | null,
    actualHours: number | null,
    baseRate: number | null,
    linkedShift: Record<string, unknown> | null,
    paidInterval: { paidStartAt: Date; paidEndAt: Date } | null = null,
  ): {
    totalPay: number | null;
    standardHours: number | null;
    premiumHours: number | null;
    multiplier: number | null;
    effectiveRate: number | null;
    premiumReason: string | null;
    premiumPay: number | null;
  } {
    if (session == null || actualHours == null || baseRate == null) {
      return {
        totalPay: null,
        standardHours: null,
        premiumHours: null,
        multiplier: null,
        effectiveRate: null,
        premiumReason: null,
        premiumPay: null,
      };
    }

    const sessionPremium = sessionPremiumFromRow(session);
    const linkedShiftPremium = linkedShift ? linkedShiftPremiumFromShift(linkedShift) : null;
    const eff = resolveSessionPremium(sessionPremium, linkedShiftPremium);
    // The premium window is measured against the PAID interval, so time outside the
    // rota that is not paid cannot earn premium either.
    const res = computeSessionPremiumPay(
      paidInterval?.paidStartAt ?? (session.clock_in_at as string),
      paidInterval?.paidEndAt ?? ((session.clock_out_at as string | null) ?? (session.clock_in_at as string)),
      actualHours,
      baseRate,
      eff,
    );

    return {
      totalPay: res.pay,
      standardHours: res.baseHours,
      premiumHours: res.premiumHours,
      multiplier: res.multiplier,
      effectiveRate: res.effectiveRate,
      premiumReason: res.premiumReason,
      premiumPay: Math.round(res.premiumHours * res.effectiveRate * 100) / 100,
    };
  }

  const rows: PayrollRow[] = [];
  const allSessions = (sessions ?? []) as Array<Record<string, unknown>>;
  const consumedSessionIds = new Set<string>();
  const linkedSessionsByShiftId = new Map<string, Array<Record<string, unknown>>>();
  const unlinkedSessionsByEmployeeDate = new Map<string, Array<Record<string, unknown>>>();

  for (const session of allSessions) {
    const linkedShiftId = session.linked_shift_id as string | null;
    if (linkedShiftId) {
      const current = linkedSessionsByShiftId.get(linkedShiftId) ?? [];
      current.push(session);
      linkedSessionsByShiftId.set(linkedShiftId, current);
      continue;
    }
    const key = `${session.employee_id as string}:${session.work_date as string}`;
    const current = unlinkedSessionsByEmployeeDate.get(key) ?? [];
    current.push(session);
    unlinkedSessionsByEmployeeDate.set(key, current);
  }

  const consumeSession = (session: Record<string, unknown>): Record<string, unknown> | null => {
    const sessionId = session.id as string;
    if (consumedSessionIds.has(sessionId)) return null;
    consumedSessionIds.add(sessionId);
    return session;
  };

  const takeLinkedSessionForShift = (shiftId: string): Record<string, unknown> | null => {
    const linked = linkedSessionsByShiftId.get(shiftId) ?? [];
    for (const session of linked) {
      const consumed = consumeSession(session);
      if (consumed) return consumed;
    }
    return null;
  };

  const UNLINKED_SESSION_MATCH_WINDOW_MS = 2 * 60 * 60 * 1000;

  // Paid hours already given against each rota shift, so a shift clocked in more than once
  // is still capped at its rota hours across all of its sessions.
  const paidHoursByShiftId = new Map<string, number>();
  const shiftById = new Map<string, Record<string, unknown>>();
  for (const shift of shifts ?? []) shiftById.set(shift.id as string, shift as Record<string, unknown>);

  const takeBestUnlinkedSession = (
    employeeId: string,
    shiftDate: string,
    shiftStartTime: string,
  ): Record<string, unknown> | null => {
    const key = `${employeeId}:${shiftDate}`;
    const candidates = unlinkedSessionsByEmployeeDate.get(key) ?? [];
    if (candidates.length === 0) return null;

    const normalizedStart = shiftStartTime.slice(0, 5);
    const shiftStartUtc = fromZonedTime(`${shiftDate}T${normalizedStart}:00`, 'Europe/London').getTime();
    let bestIndex = -1;
    let bestDiff = Number.POSITIVE_INFINITY;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const candidateId = candidate.id as string;
      if (consumedSessionIds.has(candidateId)) continue;
      const candidateStart = new Date(candidate.clock_in_at as string).getTime();
      const diff = Math.abs(candidateStart - shiftStartUtc);
      // Only a clock-in within two hours of the rota start belongs to this shift (the same
      // window clock-in uses to link a session). Anything further away is separate work,
      // paid as clocked below, so holding it to this shift's times cannot erase it.
      if (diff > UNLINKED_SESSION_MATCH_WINDOW_MS) continue;
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIndex = i;
      }
    }

    if (bestIndex === -1) return null;
    return consumeSession(candidates[bestIndex]) ?? null;
  };

  for (const shift of shifts ?? []) {
    const emp = (shift as Record<string, unknown>).employees as {
      employee_id: string;
      first_name: string | null;
      last_name: string | null;
    } | null;

    if (!emp) continue;
    if (salaryEmployeeIds.has(shift.employee_id)) continue;

    const employeeName = [emp.first_name, emp.last_name].filter(Boolean).join(' ');
    const isCouldntWork = shift.status === 'sick';
    const plannedHours = isCouldntWork
      ? null
      : calculatePaidHours(
        shift.start_time,
        shift.end_time,
        shift.unpaid_break_minutes,
        shift.is_overnight,
      );

    const session =
      isCouldntWork
        ? null
        : takeLinkedSessionForShift(shift.id) ??
          takeBestUnlinkedSession(shift.employee_id, shift.shift_date, shift.start_time);

    // Until a manager approves a clock-in, pay sticks to rota times: time clocked before
    // the rota start or after its end, and an unpaid break, is not counted. Approving the
    // clock-in (time clock page, or saving its times here) pays the approved times.
    const clockedHours = session
      ? calculateActualPaidHours(session.clock_in_at as string, (session.clock_out_at as string | null) ?? null) ?? null
      : null;
    const paidInterval = session
      ? rotaBoundedPaidInterval(
        session.clock_in_at as string,
        (session.clock_out_at as string | null) ?? null,
        {
          shift_date: shift.shift_date,
          start_time: shift.start_time,
          end_time: shift.end_time,
          unpaid_break_minutes: shift.unpaid_break_minutes ?? 0,
          is_overnight: Boolean(shift.is_overnight),
        },
        session.pay_outside_rota === true,
      )
      : null;
    const actualHours = paidInterval?.paidHours ?? null;
    if (actualHours != null) paidHoursByShiftId.set(shift.id, actualHours);

    const rateResult = getHourlyRateSync(shift.employee_id, shift.shift_date);
    const hourlyRate = rateResult?.rate ?? null;
    // Linked-only shift premium: the linked shift's premium is only applied to a
    // session that is GENUINELY linked to it (linked_shift_id set). Sessions matched
    // by proximity (takeBestUnlinkedSession) carry no linked_shift_id, so they get
    // no shift premium — only their own explicit premium, else base. This mirrors
    // the portal (which only falls back to the shift for linked sessions), so an
    // employee's portal figure and the accountant total agree.
    const linkedShift = session && (session.linked_shift_id as string | null)
      ? (shift as Record<string, unknown>)
      : null;
    const cost = costRow(session, actualHours, hourlyRate, linkedShift, paidInterval);
    const totalPay = cost.totalPay;

    const flagParts: string[] = [];
    if (session?.is_auto_close) flagParts.push('auto_close');
    if (session?.is_unscheduled) flagParts.push('unscheduled');
    if (isCouldntWork) flagParts.push(PAYROLL_COULDNT_WORK_FLAG);
    if (paidInterval?.trimmed) flagParts.push(PAYROLL_OUTSIDE_ROTA_FLAG);
    if (session && !session.clock_out_at) flagParts.push(PAYROLL_OPEN_FLAG);
    if (session && session.is_reviewed !== true) flagParts.push(PAYROLL_NOT_CHECKED_FLAG);
    if (!session && !isCouldntWork && shift.shift_date < todayIso) flagParts.push(PAYROLL_NO_CLOCK_IN_FLAG);
    if (hasPayrollVariance(plannedHours, actualHours, shift.shift_date, todayIso)) {
      flagParts.push('variance');
    }

    const sickReason = typeof shift.sick_reason === 'string' && shift.sick_reason.trim()
      ? shift.sick_reason.trim()
      : null;

    rows.push({
      employeeName,
      employeeId: shift.employee_id,
      date: shift.shift_date,
      department: shift.department,
      plannedHours,
      actualHours,
      hourlyRate,
      totalPay,
      flags: flagParts.join(', '),
      plannedStart: isCouldntWork ? null : shift.start_time ?? null,
      plannedEnd: isCouldntWork ? null : shift.end_time ?? null,
      actualStart: session ? toLocalHHMM(session.clock_in_at as string) : null,
      actualEnd: session ? toLocalHHMM((session.clock_out_at as string | null) ?? null) : null,
      shiftId: shift.id,
      sessionId: (session?.id as string | undefined) ?? null,
      note: null, // populated after note fetch below
      sessionNote: [session?.notes, session?.manager_note].filter(Boolean).join(' · ') || null,
      sickReason: isCouldntWork ? sickReason : null,
      standardHours: cost.standardHours,
      premiumHours: cost.premiumHours,
      multiplier: cost.multiplier,
      effectiveRate: cost.effectiveRate,
      premiumReason: cost.premiumReason,
      premiumPay: cost.premiumPay,
      clockedHours,
      payOutsideRota: session?.pay_outside_rota === true,
      sessionReviewed: session ? session.is_reviewed === true : null,
    });
  }

  // Add any unmatched sessions so worked time is never silently dropped.
  for (const session of allSessions) {
    const sessionId = session.id as string;
    if (consumedSessionIds.has(sessionId)) continue;
    if (salaryEmployeeIds.has(session.employee_id as string)) continue;

    const emp = session.employees as {
      employee_id: string;
      first_name: string | null;
      last_name: string | null;
    } | null;

    const employeeName = emp
      ? [emp.first_name, emp.last_name].filter(Boolean).join(' ')
      : 'Unknown';

    const clockedHours = calculateActualPaidHours(session.clock_in_at as string, (session.clock_out_at as string | null) ?? null) ?? null;
    // A further session linked to a shift that already has one (clocked out and back in)
    // is still held to that shift's times, and to whatever of its rota hours are left.
    const linkedRotaShift = session.linked_shift_id ? shiftById.get(session.linked_shift_id as string) ?? null : null;
    let actualHours = clockedHours;
    let paidInterval: ReturnType<typeof rotaBoundedPaidInterval> = null;
    if (linkedRotaShift && linkedRotaShift.status !== 'sick') {
      paidInterval = rotaBoundedPaidInterval(
        session.clock_in_at as string,
        (session.clock_out_at as string | null) ?? null,
        {
          shift_date: linkedRotaShift.shift_date as string,
          start_time: linkedRotaShift.start_time as string,
          end_time: linkedRotaShift.end_time as string,
          unpaid_break_minutes: (linkedRotaShift.unpaid_break_minutes as number | null) ?? 0,
          is_overnight: Boolean(linkedRotaShift.is_overnight),
        },
        session.pay_outside_rota === true,
      );
      if (paidInterval) {
        const shiftId = linkedRotaShift.id as string;
        const rotaPaid = calculatePaidHours(
          linkedRotaShift.start_time as string,
          linkedRotaShift.end_time as string,
          (linkedRotaShift.unpaid_break_minutes as number | null) ?? 0,
          Boolean(linkedRotaShift.is_overnight),
        );
        const already = paidHoursByShiftId.get(shiftId) ?? 0;
        const remaining = session.pay_outside_rota === true
          ? paidInterval.paidHours
          : Math.max(0, Math.round((rotaPaid - already) * 100) / 100);
        const paidHours = Math.min(paidInterval.paidHours, remaining);
        paidInterval = {
          ...paidInterval,
          paidHours,
          trimmed: paidInterval.trimmed || paidHours < paidInterval.paidHours,
        };
        paidHoursByShiftId.set(shiftId, Math.round((already + paidHours) * 100) / 100);
        actualHours = paidHours;
      }
    }
    const rateResult = getHourlyRateSync(session.employee_id as string, session.work_date as string);
    const hourlyRate = rateResult?.rate ?? null;
    // Premium: session's own only (linked-only shift premium applies to the shift's row).
    const cost = costRow(session, actualHours, hourlyRate, null, paidInterval);
    const totalPay = cost.totalPay;

    const flagParts: string[] = [];
    if ((session.is_unscheduled as boolean) || !(session.linked_shift_id as string | null)) {
      flagParts.push('unscheduled');
    } else {
      flagParts.push('unmatched_session');
    }
    if (session.is_auto_close as boolean) flagParts.push('auto_close');
    if (paidInterval?.trimmed) flagParts.push(PAYROLL_OUTSIDE_ROTA_FLAG);
    if (!session.clock_out_at) flagParts.push(PAYROLL_OPEN_FLAG);
    if (session.is_reviewed !== true) flagParts.push(PAYROLL_NOT_CHECKED_FLAG);

    rows.push({
      employeeName,
      employeeId: session.employee_id as string,
      date: session.work_date as string,
      department: '',
      plannedHours: null,
      actualHours,
      hourlyRate,
      totalPay,
      flags: flagParts.join(', '),
      plannedStart: null,
      plannedEnd: null,
      actualStart: toLocalHHMM(session.clock_in_at as string),
      actualEnd: toLocalHHMM((session.clock_out_at as string | null) ?? null),
      shiftId: null,
      sessionId: sessionId,
      note: null,
      sessionNote: [session.notes, session.manager_note].filter(Boolean).join(' · ') || null,
      sickReason: null,
      standardHours: cost.standardHours,
      premiumHours: cost.premiumHours,
      multiplier: cost.multiplier,
      effectiveRate: cost.effectiveRate,
      premiumReason: cost.premiumReason,
      premiumPay: cost.premiumPay,
      clockedHours,
      payOutsideRota: session.pay_outside_rota === true,
      sessionReviewed: session.is_reviewed === true,
    });
  }

  // Reconciliation notes for every shift in the period. A failed read is an error, never "no
  // notes": the approval check relies on them to clear a missed shift that has been explained.
  // Read in chunks so a long id list never overflows the request URL.
  const shiftIds = [...new Set(rows.map(r => r.shiftId).filter(Boolean) as string[])];
  const noteByShift = new Map<string, string>();
  const NOTE_ID_CHUNK = 150;
  for (let i = 0; i < shiftIds.length; i += NOTE_ID_CHUNK) {
    const { data: notes, error: notesError } = await supabase
      .from('reconciliation_notes')
      .select('entity_id, note')
      .eq('entity_type', 'shift')
      .in('entity_id', shiftIds.slice(i, i + NOTE_ID_CHUNK));
    if (notesError) {
      console.error('[payroll] Failed to load shift notes:', { code: notesError.code, message: notesError.message });
      return { success: false, error: 'Failed to load payroll data: shift notes' };
    }
    // One note per shift (unique on entity_type, entity_id).
    for (const n of notes ?? []) noteByShift.set(n.entity_id, n.note);
  }
  for (const row of rows) {
    if (row.shiftId) row.note = noteByShift.get(row.shiftId) ?? null;
  }

  // Aggregate per-employee summaries for email body. Hours split into standard
  // vs premium so the accountant sees the breakdown; totalPay stays inclusive.
  const byEmployee = new Map<string, PayrollEmployeeSummary>();
  for (const row of rows) {
    // Back-compat guard mirrors the Excel builder: when a row carries no premium
    // fields, all its actual hours count as standard.
    const rowPremiumHours = row.premiumHours ?? 0;
    const rowStandardHours = row.standardHours ?? row.actualHours ?? 0;
    const existing = byEmployee.get(row.employeeId);
    if (existing) {
      existing.plannedHours += row.plannedHours ?? 0;
      existing.actualHours += row.actualHours ?? 0;
      existing.standardHours = (existing.standardHours ?? 0) + rowStandardHours;
      existing.premiumHours = (existing.premiumHours ?? 0) + rowPremiumHours;
      existing.totalPay = (existing.totalPay ?? 0) + (row.totalPay ?? 0);
      if (row.hourlyRate != null && !(existing.hourlyRates ?? []).includes(row.hourlyRate)) {
        existing.hourlyRates = [...(existing.hourlyRates ?? []), row.hourlyRate];
      }
      if (existing.hourlyRate == null) existing.hourlyRate = row.hourlyRate;
    } else {
      byEmployee.set(row.employeeId, {
        name: row.employeeName,
        plannedHours: row.plannedHours ?? 0,
        actualHours: row.actualHours ?? 0,
        standardHours: rowStandardHours,
        premiumHours: rowPremiumHours,
        hourlyRate: row.hourlyRate,
        hourlyRates: row.hourlyRate != null ? [row.hourlyRate] : [],
        totalPay: row.totalPay,
      });
    }
  }

  // Round aggregated hours to 2dp so floating-point accumulation doesn't leak
  // into the email figures.
  for (const summary of byEmployee.values()) {
    summary.plannedHours = Math.round(summary.plannedHours * 100) / 100;
    summary.actualHours = Math.round(summary.actualHours * 100) / 100;
    if (summary.standardHours != null) summary.standardHours = Math.round(summary.standardHours * 100) / 100;
    if (summary.premiumHours != null) summary.premiumHours = Math.round(summary.premiumHours * 100) / 100;
    if (summary.totalPay != null) summary.totalPay = Math.round(summary.totalPay * 100) / 100;
    summary.hourlyRates?.sort((x, y) => x - y);
  }

  return { success: true, data: rows, employees: Array.from(byEmployee.values()) };
}

// ---------------------------------------------------------------------------
// Approve a payroll month
// ---------------------------------------------------------------------------

export async function approvePayrollMonth(year: number, month: number): Promise<
  { success: true; data: PayrollMonthApproval } | { success: false; error: string }
> {
  const canApprove = await checkUserPermission('payroll', 'approve');
  if (!canApprove) return { success: false, error: 'Permission denied' };
  if (!isValidPayrollMonth(year, month)) return { success: false, error: 'Invalid payroll month' };

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  // A sent month keeps its approval as the record of what the accountant got. Approving again
  // would overwrite that snapshot, so it has to be reopened first.
  const lock = await payrollMonthLock(createAdminClient(), year, month);
  if (lock) return { success: false, error: lock };

  // Build snapshot at approval time
  const reviewData = await getPayrollMonthData(year, month);
  if (!reviewData.success) return { success: false, error: reviewData.error };
  if (reviewData.data.length === 0) {
    return { success: false, error: 'No payroll rows to approve' };
  }

  const blockers = payrollApprovalBlockers(reviewData.data);
  if (blockers) return { success: false, error: blockers };

  const snapshot = {
    rows: reviewData.data,
    employees: reviewData.employees,
    approved_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('payroll_month_approvals')
    .upsert({ year, month, approved_by: user.id, snapshot, stale_since: null }, { onConflict: 'year,month' })
    .select(APPROVAL_COLUMNS)
    .single();

  if (error) return { success: false, error: error.message };

  void logAuditEvent({
    user_id: user.id,
    operation_type: 'approve',
    resource_type: 'payroll_month',
    resource_id: payrollMonthKey(year, month),
    operation_status: 'success',
    new_values: { year, month },
  });

  revalidatePath('/rota/payroll');
  return { success: true, data: data as PayrollMonthApproval };
}

// ---------------------------------------------------------------------------
// Reopen a payroll month that has been approved (and perhaps sent)
// ---------------------------------------------------------------------------

/**
 * Clears a month's payroll approval, including one already emailed to the accountant, so its
 * figures can be corrected, approved again and resent. Needs payroll approve permission. The
 * old approval (when it was approved and sent, and whether pay had changed since) is kept in
 * the audit log.
 */
export async function reopenPayrollMonth(year: number, month: number): Promise<
  { success: true } | { success: false; error: string }
> {
  const canApprove = await checkUserPermission('payroll', 'approve');
  if (!canApprove) return { success: false, error: 'Permission denied' };
  if (!isValidPayrollMonth(year, month)) return { success: false, error: 'Invalid payroll month' };

  const sessionClient = await createClient();
  const { data: { user } } = await sessionClient.auth.getUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const supabase = createAdminClient();
  const { data: approval, error: loadError } = await supabase
    .from('payroll_month_approvals')
    .select('id, approved_at, approved_by, email_sent_at, email_sent_by, stale_since')
    .eq('year', year)
    .eq('month', month)
    .maybeSingle();
  if (loadError) return { success: false, error: 'The approval could not be loaded. Please try again.' };
  if (!approval) return { success: false, error: 'This month is not approved, so there is nothing to reopen.' };

  const { error: deleteError } = await supabase
    .from('payroll_month_approvals')
    .delete()
    .eq('id', approval.id);

  await logAuditEvent({
    user_id: user.id,
    ...(user.email && { user_email: user.email }),
    operation_type: 'reopen',
    resource_type: 'payroll_month',
    resource_id: payrollMonthKey(year, month),
    operation_status: deleteError ? 'failure' : 'success',
    ...(deleteError && { error_message: deleteError.message }),
    old_values: {
      approved_at: approval.approved_at,
      approved_by: approval.approved_by,
      email_sent_at: approval.email_sent_at,
      email_sent_by: approval.email_sent_by,
      stale_since: approval.stale_since,
    },
    new_values: { approval: null },
  }).catch(() => {});

  if (deleteError) {
    console.error('[payroll] Failed to reopen the month:', { year, month, code: deleteError.code, message: deleteError.message });
    return { success: false, error: 'The month could not be reopened. Please try again.' };
  }

  revalidatePath('/rota/payroll');
  return { success: true };
}

// ---------------------------------------------------------------------------
// Send accountant email with Excel attachment
// ---------------------------------------------------------------------------

export async function sendPayrollEmail(year: number, month: number): Promise<
  { success: true } | { success: false; error: string }
> {
  const canSend = await checkUserPermission('payroll', 'send');
  if (!canSend) return { success: false, error: 'Permission denied' };
  if (!isValidPayrollMonth(year, month)) return { success: false, error: 'Invalid payroll month' };

  const { accountantEmail: ACCOUNTANT_EMAIL, managerEmail: MANAGER_EMAIL } = await loadRotaSettings();
  if (!ACCOUNTANT_EMAIL) return { success: false, error: 'Accountant email is not configured — set it in Settings → Rota Settings' };

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const admin = createAdminClient();

  // Load approved snapshot
  const { data: approval, error: approvalError } = await admin
    .from('payroll_month_approvals')
    .select(APPROVAL_COLUMNS)
    .eq('year', year)
    .eq('month', month)
    .maybeSingle();

  if (approvalError) return { success: false, error: 'The approval could not be loaded. Please try again.' };
  if (!approval) return { success: false, error: 'Month has not been approved yet' };
  if (approval.email_sent_at) return { success: false, error: 'This month has already been sent to the accountant.' };

  // Claim the send before anything goes out: only one click (or tab) can set email_sent_at
  // from empty, so a double click can no longer email the accountant twice. Released below if
  // the send fails, so it can be tried again.
  const claimedAt = new Date().toISOString();
  const { data: claimed, error: claimError } = await admin
    .from('payroll_month_approvals')
    .update({ email_sent_at: claimedAt, email_sent_by: user.id })
    .eq('id', approval.id)
    .is('email_sent_at', null)
    .select('id')
    .maybeSingle();
  if (claimError) return { success: false, error: 'The payroll email could not be started. Please try again.' };
  if (!claimed) return { success: false, error: 'This month is already being sent, or has been sent, to the accountant.' };

  const releaseClaim = async (why: string) => {
    await settleWrite(
      admin
        .from('payroll_month_approvals')
        .update({ email_sent_at: null, email_sent_by: null })
        .eq('id', approval.id)
        .eq('email_sent_at', claimedAt),
      {
        table: 'payroll_month_approvals',
        what: 'Releasing the payroll email claim',
        ids: { year, month },
        note: `${why}; the month will show as sent although it was not`,
      },
    );
  };

  let result: Awaited<ReturnType<typeof sendEmail>>;
  let monthLabel: string;
  let ccEmails: string[];
  let snapshot: { rows: PayrollRow[]; employees: PayrollEmployeeSummary[] };
  try {
    snapshot = approval.snapshot as { rows: PayrollRow[]; employees: PayrollEmployeeSummary[] };

    // Load the payroll period to get the period_end date
    const period = await getOrCreatePayrollPeriodRecord(year, month);

    // Find employees leaving or already separated with employment_end_date within this payroll period
    const { data: leavingRaw } = await supabase
      .from('employees')
      .select('first_name, last_name, employment_end_date')
      .in('status', ['Started Separation', 'Former'])
      .not('employment_end_date', 'is', null)
      .gte('employment_end_date', period.period_start)
      .lte('employment_end_date', period.period_end);

    const leavingEmployees: LeavingEmployee[] = (leavingRaw ?? [])
      .filter(e => e.employment_end_date)
      .map(e => ({
        name: [e.first_name, e.last_name].filter(Boolean).join(' ') || 'Unknown',
        employmentEndDate: e.employment_end_date!,
      }));

    // Build Excel
    const xlsxBuffer = await buildPayrollWorkbook(year, month, snapshot.rows);
    const filename = getPayrollFilename(year, month);

    // Build email body
    monthLabel = payrollMonthLabel(year, month);
    const htmlBody = buildPayrollEmailHtml(year, month, snapshot.employees, leavingEmployees);

    // Get sender's email for CC
    const { data: senderProfile } = await supabase
      .from('profiles')
      .select('email')
      .eq('id', user.id)
      .maybeSingle();

    ccEmails = senderProfile?.email ? [senderProfile.email] : [];

    result = await sendEmail({
      to: ACCOUNTANT_EMAIL,
      cc: ccEmails,
      subject: `Payroll: ${monthLabel}`,
      html: htmlBody,
      attachments: [
        {
          name: filename,
          content: xlsxBuffer,
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
      ],
    });
  } catch (thrown) {
    console.error('[sendPayrollEmail] Building or sending the payroll email threw:', thrown instanceof Error ? thrown.message : String(thrown));
    await releaseClaim('the payroll email threw before it was sent');
    return { success: false, error: 'Email send failed' };
  }

  const logStatus = result.success ? 'sent' : 'failed';

  await settleRotaEmailLogWrite(
    supabase.from('rota_email_log').insert({
      email_type: 'payroll_export',
      entity_type: 'payroll_month',
      entity_id: approval.id,
      to_addresses: [ACCOUNTANT_EMAIL],
      cc_addresses: ccEmails,
      subject: `Payroll: ${monthLabel}`,
      status: logStatus,
      error_message: result.success ? null : result.error ?? null,
      message_id: result.success ? result.messageId ?? null : null,
      sent_by: user.id,
    }),
    { type: 'payroll_export', entityId: approval.id },
  );

  if (!result.success) {
    await releaseClaim('the payroll email failed');
    return { success: false, error: 'Email send failed' };
  }

  void logAuditEvent({
    user_id: user.id,
    operation_type: 'send',
    resource_type: 'payroll_month',
    resource_id: payrollMonthKey(year, month),
    operation_status: 'success',
    additional_info: { to: ACCOUNTANT_EMAIL, month_label: monthLabel },
  });

  // Alert the manager when anyone's pay this month, holiday pay included, is over the threshold.
  const overThreshold = earningsOverThreshold(snapshot.employees);

  if (overThreshold.length > 0 && MANAGER_EMAIL) {
    const alertHtml = buildEarningsAlertEmailHtml(year, month, overThreshold);
    const alertResult = await sendEmail({
      to: MANAGER_EMAIL,
      subject: `URGENT: Earnings alert (${overThreshold.length === 1 ? overThreshold[0].name : `${overThreshold.length} employees`} over £${EARNINGS_ALERT_THRESHOLD} in ${monthLabel})`,
      html: alertHtml,
    });
    // rota_email_log's email types have no earnings alert, so the result is logged here: a failed
    // alert used to vanish without trace.
    if (!alertResult.success) {
      console.error('[sendPayrollEmail] The earnings alert email failed:', { year, month, error: alertResult.error ?? null });
    } else {
      console.warn('[sendPayrollEmail] Earnings alert sent:', { year, month, employees: overThreshold.length, messageId: alertResult.messageId ?? null });
    }
  }

  revalidatePath('/rota/payroll');
  return { success: true };
}

// ---------------------------------------------------------------------------
// Reconciliation notes (per shift)
// ---------------------------------------------------------------------------

export async function upsertShiftNote(
  shiftId: string,
  note: string,
  year?: number,
  month?: number,
): Promise<{ success: true } | { success: false; error: string }> {
  const canApprove = await checkUserPermission('payroll', 'approve');
  if (!canApprove) return { success: false, error: 'Permission denied' };

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const admin = createAdminClient();

  // The note clears a missed shift for approval, so it is pay-affecting: refused for a sent
  // month, and it clears the approval of the month the shift is actually in.
  const { data: shift, error: shiftError } = await admin
    .from('rota_shifts')
    .select('id, shift_date')
    .eq('id', shiftId)
    .maybeSingle();
  if (shiftError) return { success: false, error: 'The shift could not be loaded. Please try again.' };
  if (!shift) return { success: false, error: 'Shift not found' };

  const lock = typeof year === 'number' && typeof month === 'number'
    ? (await payrollMonthLock(admin, year, month)) ?? (await sentPayrollLockForDate(admin, shift.shift_date))
    : await sentPayrollLockForDate(admin, shift.shift_date);
  if (lock) return { success: false, error: lock };

  const { data: previous, error: previousError } = await supabase
    .from('reconciliation_notes')
    .select('note')
    .eq('entity_type', 'shift')
    .eq('entity_id', shiftId)
    .maybeSingle();
  if (previousError) return { success: false, error: 'The existing note could not be loaded. Please try again.' };

  const trimmed = note.trim();
  if (trimmed) {
    // Atomic upsert — unique constraint on (entity_type, entity_id) ensures one note per entity
    const { error: upsertError } = await supabase
      .from('reconciliation_notes')
      .upsert(
        { entity_type: 'shift', entity_id: shiftId, note: trimmed, created_by: user.id, updated_at: new Date().toISOString() },
        { onConflict: 'entity_type,entity_id' },
      );
    if (upsertError) return { success: false, error: upsertError.message };
  } else {
    // Empty note — delete any existing note for this entity
    const { error: deleteError } = await supabase
      .from('reconciliation_notes')
      .delete()
      .eq('entity_type', 'shift')
      .eq('entity_id', shiftId);
    if (deleteError) return { success: false, error: deleteError.message };
  }

  void logAuditEvent({
    user_id: user.id,
    ...(user.email && { user_email: user.email }),
    operation_type: trimmed ? (previous ? 'update' : 'create') : 'delete',
    resource_type: 'payroll_shift_note',
    resource_id: shiftId,
    operation_status: 'success',
    old_values: { note: previous?.note ?? null },
    new_values: { note: trimmed || null },
    additional_info: { shift_date: shift.shift_date },
  });

  // Clear the approval of the month the shift is in, and of the month on screen when given.
  const screenMonth = typeof year === 'number' && typeof month === 'number' ? { year, month } : null;
  const [dateCleared, monthCleared] = await Promise.all([
    clearPayrollApprovalsForDate(admin, shift.shift_date, { shiftId }),
    screenMonth ? invalidatePayrollApproval(admin, screenMonth.year, screenMonth.month) : Promise.resolve(true),
  ]);
  revalidatePath('/rota/payroll');
  if (!monthCleared && screenMonth) {
    return { success: false, error: approvalNotClearedError(screenMonth.year, screenMonth.month, 'The note change was saved') };
  }
  if (!dateCleared) {
    return { success: false, error: payrollApprovalNotClearedWarning('The note change was saved', shift.shift_date) };
  }
  return { success: true };
}

// ---------------------------------------------------------------------------
// Edit actual times on a payroll row (creates session if none exists)
// ---------------------------------------------------------------------------

export async function updatePayrollRowTimes(
  sessionId: string | null,
  employeeId: string,
  workDate: string,
  clockInTime: string,        // HH:MM local
  clockOutTime: string | null, // HH:MM local or null
  year: number,
  month: number,
): Promise<{ success: true } | { success: false; error: string }> {
  const canApprove = await checkUserPermission('payroll', 'approve');
  if (!canApprove) return { success: false, error: 'Permission denied' };
  if (!isValidPayrollMonth(year, month)) return { success: false, error: 'Invalid payroll month' };

  const supabase = createAdminClient();
  const lock = (await payrollMonthLock(supabase, year, month)) ?? (await sentPayrollLockForDate(supabase, workDate));
  if (lock) return { success: false, error: lock };

  // The payroll screen edits times only — it never supplies a premium here.
  //  - UPDATE branch: omitting `premium` makes updateTimeclockSession PRESERVE the
  //    session's existing premium (re-clamped to the new interval), so a time edit
  //    never silently drops an override. Notes are passed as undefined for the same
  //    reason: the update leaves the session's notes as they are.
  //  - CREATE branch: omitting `premium` inserts the session with NO premium
  //    columns (all NULL). That is deliberate — the row carries no spurious premium
  //    and, because its premium columns are null, payroll resolves premium LIVE.
  //    Such a create is unlinked (no linked_shift_id), so under the linked-only rule
  //    it pays base unless it later gains its own explicit override — matching the
  //    portal. If the payroll screen ever edits premium, forward it via `premium`.
  // An existing session keeps its own work date. A clock-in just after midnight can be linked to
  // the previous evening's shift, and its payroll row then carries the shift's date; reading the
  // times on that date would move the session back a whole day.
  let sessionWorkDate = workDate;
  if (sessionId) {
    const { data: existing, error: existingError } = await supabase
      .from('timeclock_sessions')
      .select('work_date')
      .eq('id', sessionId)
      .maybeSingle();
    if (existingError) return { success: false, error: 'Could not load the clock-in to update. Please try again.' };
    if (!existing) return { success: false, error: 'Session not found' };
    sessionWorkDate = existing.work_date as string;
  }

  const result = sessionId
    ? await updateTimeclockSession(sessionId, sessionWorkDate, clockInTime, clockOutTime, undefined, { allowPayrollApprove: true })
    : await createTimeclockSession(employeeId, workDate, clockInTime, clockOutTime, undefined, { allowPayrollApprove: true });

  if (!result.success) return result;

  // Saving times on the payroll screen is a manager checking and agreeing them, so the
  // clock-in counts as checked and the saved times are what gets paid, as they are when a
  // manager approves a clock-in on the time clock page. A clock-in saved with no clock-out
  // has no finish time to agree, so it stays unchecked until the clock-out is in and checked.
  const savedSessionId = sessionId ?? (result.data as { id?: string } | undefined)?.id ?? null;
  if (savedSessionId && clockOutTime !== null) {
    const { error: reviewError } = await supabase
      .from('timeclock_sessions')
      .update({
        is_reviewed: true,
        pay_outside_rota: true,
      })
      .eq('id', savedSessionId);
    if (reviewError) {
      return { success: false, error: 'The new times were saved, but they could not be marked as checked. Please save again.' };
    }
  }

  const approvalCleared = await invalidatePayrollApproval(supabase, year, month);

  revalidatePath('/rota/payroll');
  if (!approvalCleared) {
    return { success: false, error: approvalNotClearedError(year, month, 'The new times were saved') };
  }
  return { success: true };
}

// ---------------------------------------------------------------------------
// Delete a payroll row: removes session if present, cancels shift if not
// ---------------------------------------------------------------------------

export async function deletePayrollRow(
  sessionId: string | null,
  shiftId: string | null,
  year: number,
  month: number,
): Promise<{ success: true } | { success: false; error: string }> {
  const canApprove = await checkUserPermission('payroll', 'approve');
  if (!canApprove) return { success: false, error: 'Permission denied' };
  if (!isValidPayrollMonth(year, month)) return { success: false, error: 'Invalid payroll month' };
  const sessionClient = await createClient();
  const { data: { user } } = await sessionClient.auth.getUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const supabase = createAdminClient();
  const monthLock = await payrollMonthLock(supabase, year, month);
  if (monthLock) return { success: false, error: monthLock };

  let affectedDate: string | null = null;
  let oldValues: Record<string, unknown> | undefined;

  if (sessionId) {
    const { data: session, error: sessionError } = await supabase
      .from('timeclock_sessions')
      .select('id, employee_id, work_date, clock_in_at, clock_out_at, linked_shift_id')
      .eq('id', sessionId)
      .maybeSingle();
    if (sessionError) return { success: false, error: 'The clock-in could not be loaded. Please try again.' };
    if (!session) return { success: false, error: 'Clock-in not found' };
    const dateLock = await sentPayrollLockForDate(supabase, session.work_date);
    if (dateLock) return { success: false, error: dateLock };
    affectedDate = session.work_date;
    oldValues = session;

    // deleteTimeclockSession clears the approval covering the session's own date.
    const result = await deleteTimeclockSession(sessionId, { allowPayrollApprove: true });
    if (!result.success) return result;
  } else if (shiftId) {
    // A row with no clock-in is a rota shift nobody clocked for. Deleting it cancels the shift,
    // so it must be a real, still-running shift inside this pay period.
    const [{ data: shift, error: shiftError }, period] = await Promise.all([
      supabase
        .from('rota_shifts')
        .select('id, employee_id, shift_date, start_time, end_time, status')
        .eq('id', shiftId)
        .maybeSingle(),
      getOrCreatePayrollPeriodRecord(year, month),
    ]);
    if (shiftError) return { success: false, error: 'The shift could not be loaded. Please try again.' };
    if (!shift) return { success: false, error: 'Shift not found' };
    if (shift.status === 'cancelled') return { success: false, error: 'This shift is already cancelled.' };
    if (shift.shift_date < period.period_start || shift.shift_date > period.period_end) {
      return { success: false, error: 'This shift is not in this pay period, so it cannot be removed from here.' };
    }
    const dateLock = await sentPayrollLockForDate(supabase, shift.shift_date);
    if (dateLock) return { success: false, error: dateLock };

    // The rota's own updateShift needs rota edit permission, which a payroll approver may not
    // have, so the cancel is written here, guarded on the status read above.
    const { data: cancelled, error } = await supabase
      .from('rota_shifts')
      .update({ status: 'cancelled' })
      .eq('id', shiftId)
      .eq('status', shift.status)
      .select('id')
      .maybeSingle();
    if (error) return { success: false, error: error.message };
    if (!cancelled) return { success: false, error: 'The shift changed while you were looking at it. Refresh and try again.' };
    affectedDate = shift.shift_date;
    oldValues = shift;
  } else {
    return { success: false, error: 'Nothing to delete' };
  }

  // Clear the approval of the month that holds the changed date (and this screen's month).
  const [dateCleared, monthCleared] = await Promise.all([
    affectedDate ? clearPayrollApprovalsForDate(supabase, affectedDate, { sessionId, shiftId }) : Promise.resolve(true),
    invalidatePayrollApproval(supabase, year, month),
  ]);
  const approvalCleared = dateCleared && monthCleared;

  // The delete has happened whatever became of the approval, so it is audited either way.
  await logAuditEvent({
    user_id: user.id,
    ...(user.email && { user_email: user.email }),
    operation_type: sessionId ? 'delete' : 'cancel',
    resource_type: sessionId ? 'timeclock_session' : 'rota_shift',
    resource_id: sessionId ?? shiftId ?? undefined,
    operation_status: 'success',
    old_values: oldValues,
    new_values: sessionId ? undefined : { status: 'cancelled' },
    additional_info: {
      source: 'payroll_row_delete',
      payroll_year: year,
      payroll_month: month,
    },
  }).catch(() => {});

  revalidatePath('/rota/payroll');
  if (!approvalCleared) {
    return { success: false, error: approvalNotClearedError(year, month, 'The row was deleted') };
  }
  return { success: true };
}
