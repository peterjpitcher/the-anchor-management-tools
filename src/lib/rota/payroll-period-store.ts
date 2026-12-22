import { createAdminClient } from '@/lib/supabase/admin';
import { getTodayIsoDate } from '@/lib/dateUtils';
import {
  addPayrollMonths,
  getPayrollMonthForIsoDate,
  PAYROLL_PERIOD_FUTURE_MONTHS,
  planNewPayrollPeriodDates,
} from '@/lib/rota/payroll-periods';

const PERIOD_COLUMNS = 'id, year, month, period_start, period_end';

export type PayrollPeriodRecord = {
  id: string;
  year: number;
  month: number;
  period_start: string;
  period_end: string;
};

export async function getOrCreatePayrollPeriodRecord(year: number, month: number): Promise<PayrollPeriodRecord> {
  const supabase = createAdminClient();

  // Fast path: the period almost always already exists (and callers fan this out for
  // several months on every rota page render + cron). Select first so an existing
  // period does not attempt a guaranteed-failing INSERT, which logged a unique-constraint
  // violation on every call.
  const { data: existing } = await supabase
    .from('payroll_periods')
    .select('id, year, month, period_start, period_end')
    .eq('year', year)
    .eq('month', month)
    .maybeSingle();

  if (existing) return existing as PayrollPeriodRecord;

  // A new month joins up with its neighbours, so no day falls between two periods.
  const previousMonth = addPayrollMonths({ year, month }, -1);
  const nextMonth = addPayrollMonths({ year, month }, 1);
  const [previousResult, nextResult] = await Promise.all([
    supabase
      .from('payroll_periods')
      .select(PERIOD_COLUMNS)
      .eq('year', previousMonth.year)
      .eq('month', previousMonth.month)
      .maybeSingle(),
    supabase
      .from('payroll_periods')
      .select(PERIOD_COLUMNS)
      .eq('year', nextMonth.year)
      .eq('month', nextMonth.month)
      .maybeSingle(),
  ]);
  if (previousResult.error || nextResult.error) {
    throw new Error((previousResult.error ?? nextResult.error)!.message);
  }

  const planned = planNewPayrollPeriodDates(year, month, previousResult.data ?? null, nextResult.data ?? null);
  if (!planned) {
    throw new Error(`The pay period for ${year}-${String(month).padStart(2, '0')} cannot be created: its neighbouring months leave no days for it.`);
  }
  const { period_start, period_end } = planned;

  const { data: created, error: insertError } = await supabase
    .from('payroll_periods')
    .insert({ year, month, period_start, period_end })
    .select('id, year, month, period_start, period_end')
    .single();

  if (!insertError) return created as PayrollPeriodRecord;

  // Lost a genuine first-creation race — the row now exists, so re-select it.
  if (insertError.code === '23505') {
    const { data: raced, error: selectError } = await supabase
      .from('payroll_periods')
      .select('id, year, month, period_start, period_end')
      .eq('year', year)
      .eq('month', month)
      .single();

    if (selectError || !raced) throw new Error(selectError?.message ?? 'Failed to fetch existing payroll period');
    return raced as PayrollPeriodRecord;
  }

  throw new Error(insertError.message);
}

export async function getOrCreatePayrollPeriodForDateRecord(anchorDateIso: string = getTodayIsoDate()): Promise<PayrollPeriodRecord> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from('payroll_periods')
    .select('id, year, month, period_start, period_end')
    .lte('period_start', anchorDateIso)
    .gte('period_end', anchorDateIso)
    .order('period_start', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (data) return data as PayrollPeriodRecord;

  const { year, month } = getPayrollMonthForIsoDate(anchorDateIso);
  return getOrCreatePayrollPeriodRecord(year, month);
}

export async function ensurePayrollPeriodsAheadRecords(
  anchorDateIso: string = getTodayIsoDate(),
  futureMonths: number = PAYROLL_PERIOD_FUTURE_MONTHS,
): Promise<PayrollPeriodRecord[]> {
  const supabase = createAdminClient();
  const currentPeriod = await getOrCreatePayrollPeriodForDateRecord(anchorDateIso);
  const wanted = Array.from({ length: futureMonths }, (_, index) => addPayrollMonths(currentPeriod, index + 1));

  // One read for the months that already exist (almost always all of them).
  const { data: existing, error } = await supabase
    .from('payroll_periods')
    .select(PERIOD_COLUMNS)
    .gt('period_start', currentPeriod.period_start)
    .order('period_start')
    .limit(futureMonths + 2);
  if (error) throw new Error(error.message);
  const byMonth = new Map((existing ?? []).map(p => [`${p.year}-${p.month}`, p as PayrollPeriodRecord]));

  // Missing months are created in order, so each one starts the day after the one before.
  const futurePeriods: PayrollPeriodRecord[] = [];
  for (const { year, month } of wanted) {
    futurePeriods.push(byMonth.get(`${year}-${month}`) ?? (await getOrCreatePayrollPeriodRecord(year, month)));
  }

  return [currentPeriod, ...futurePeriods];
}
