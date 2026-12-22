import { SupabaseClient } from '@supabase/supabase-js';
import {
  UpsertCashupSessionDTO,
  CashupSession,
  CashupDashboardData,
  CashupInsightsData,
  YearlyComparison,
  YearlyComparisonWindow,
  YearlyComparisonYear,
  type CashupInsightsPeriod,
  type CashupSalesCategory,
} from '@/types/cashing-up';
import { addDays, endOfMonth, subDays, format, subMonths } from 'date-fns';
import { normalizeCashCountInputs } from '@/lib/cashing-up/cash-counts';
import { cashupDatabaseError } from '@/lib/cashing-up/database-error';
import { fetchAllRows } from '@/lib/supabase/paged-read';
import { CHART_SERIES } from '@/lib/brand/palette';
import { createAdminClient } from '@/lib/supabase/admin';
import { handCashupBlockedMessage, isHandCashupBlockedForDate } from '@/lib/till/cashup-go-live';

/**
 * A cash-up the till (OJ-EPOS) sent is read-only here: the till's count includes the float and a
 * save from the daily screen would change the cash figure by the float and wipe the till's rows.
 * The refusal sits in the service so every save path meets it (the actions and the import).
 */
export const TILL_SENT_CASHUP_MESSAGE =
  'This cash-up was sent by the till and cannot be changed here. To correct it, take it over by hand.';
export const TILL_SENT_CASHUP_DELETE_MESSAGE =
  'This cash-up was sent by the till and cannot be deleted here. To correct it, void it.';
export const TILL_TAKEN_OVER_DELETE_MESSAGE =
  'This day came from the till and was taken over by hand. It cannot be deleted. To correct it, edit it or void it.';

/** The sentences for the `TILL_CASHUP_TAKEOVER:<reason>` errors of till_cashup_take_over (A16). */
export const TILL_TAKEOVER_MESSAGES: Record<string, string> = {
  reason_required: 'Give a reason for taking this day over by hand.',
  not_till_sent: 'This day was not sent by the till.',
  locked: 'Unlock this day first.',
  changed: 'This day changed while you were taking it over. Refresh the page and try again.',
};

/**
 * The sentences for the `TILL_CASHUP_SAVE:<reason>` errors of till_cashup_save_taken_over (LA18): the
 * hand save of a day taken over from the till, whose cash figure the database works out.
 */
export const TILL_TAKEN_OVER_SAVE_MESSAGES: Record<string, string> = {
  count_below_float:
    'The count is less than the till float. Count the whole drawer, float included, or untick "My count includes the till float".',
  float_choice_required: 'Say whether your count includes the till float.',
  not_taken_over: 'This day was not taken over by hand. Refresh the page and try again.',
};

/** The request details for the audit row till_cashup_take_over writes in its own transaction (LA18). */
export interface TakeOverAuditContext {
  user_email?: string | null;
  ip_address?: string | null;
  user_agent?: string | null;
  additional_info?: Record<string, unknown>;
}

type ExistingCashupRow = {
  source?: string;
  till_taken_over_at?: string | null;
  till_count_includes_float?: boolean | null;
};

/**
 * Throws `message` when the row `id` was sent by the till. A failed read throws too, so a save is
 * never let through on a row whose source is unknown. A row that is not there passes: the write
 * that follows reports it in its own words.
 */
export const CASHUP_DELETE_DRAFT_ONLY_MESSAGE =
  'Only a draft cash-up can be deleted. Void a submitted or approved day instead, so the record is kept.';

async function refuseTillSent(
  supabase: SupabaseClient,
  id: string,
  message: string,
  takenOverMessage?: string,
): Promise<void> {
  const result = await supabase
    .from('cashup_sessions')
    .select(takenOverMessage ? 'source, till_taken_over_at' : 'source')
    .eq('id', id)
    .maybeSingle();
  if (result?.error) throw result.error;
  const row = result?.data as { source?: string; till_taken_over_at?: string | null } | null | undefined;
  if (row?.source === 'oj_epos') throw new Error(message);
  // A taken-over day holds the till's record in its snapshot, so it is never deleted (A16).
  if (takenOverMessage && row?.till_taken_over_at) throw new Error(takenOverMessage);
}

const SALES_CATEGORIES: CashupSalesCategory[] = ['drinks_sales', 'food_sales', 'other_sales'];
// The chart series the insights page draws: sky for drinks, the brand green for food, amber for other.
const SALES_CATEGORY_META: Record<CashupSalesCategory, { label: string; color: string }> = {
  drinks_sales: { label: 'Drinks', color: CHART_SERIES[1] },
  food_sales: { label: 'Food', color: CHART_SERIES[0] },
  other_sales: { label: 'Other', color: CHART_SERIES[2] },
};
const INSIGHTS_PERIOD_DAYS: Record<Exclude<CashupInsightsPeriod, '12m'>, number> = {
  '30d': 30,
  '90d': 90,
  '180d': 180,
  '365d': 365,
};

type CashupInsightsOptions = {
  year?: number;
  period?: CashupInsightsPeriod;
};
type ResolvedCashupInsightsOptions = {
  year?: number;
  period: CashupInsightsPeriod;
};
type JoinedSessionDateRow = {
  cashup_sessions?: { session_date?: string } | Array<{ session_date?: string }>;
};
type WeeklyPaymentBreakdownRow = JoinedSessionDateRow & {
  payment_type_code?: string | null;
  counted_amount?: number | string | null;
};
type InsightsPaymentBreakdownRow = {
  payment_type_label?: string | null;
  counted_amount?: number | null;
};
type YearlySessionRow = {
  session_date: string;
  total_counted_amount?: number | string | null;
};
type InsightsSalesBreakdownRow = JoinedSessionDateRow & {
  sales_category?: string | null;
  amount?: number | null;
};

function roundCurrency(value: number): number {
  return Number(value.toFixed(2));
}

/**
 * `allowNegative` is only for a day taken over from the till (LA18): the till sent a negative
 * category for a day of net refunds, and refusing it would leave that day unsaveable. A day typed
 * in by staff keeps refusing negatives.
 */
function normaliseSalesBreakdowns(
  salesBreakdowns: UpsertCashupSessionDTO['salesBreakdowns'],
  { allowNegative = false }: { allowNegative?: boolean } = {}
): Array<{ sales_category: CashupSalesCategory; amount: number }> {
  if (!salesBreakdowns) return [];

  const amounts = new Map<CashupSalesCategory, number>(
    SALES_CATEGORIES.map((category) => [category, 0])
  );

  for (const item of salesBreakdowns) {
    if (!SALES_CATEGORIES.includes(item.salesCategory)) {
      throw new Error('Invalid sales split category');
    }

    const amount = Number(item.amount);
    if (!Number.isFinite(amount) || (amount < 0 && !allowNegative)) {
      throw new Error('Sales split values must be valid positive numbers');
    }

    amounts.set(item.salesCategory, roundCurrency((amounts.get(item.salesCategory) ?? 0) + amount));
  }

  return SALES_CATEGORIES.map((category) => ({
    sales_category: category,
    amount: roundCurrency(amounts.get(category) ?? 0),
  }));
}

function parseLocalDate(dateStr: string): Date {
  return new Date(`${dateStr}T12:00:00`);
}

function monthKeyForDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function monthStartForDate(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function resolveInsightsOptions(input?: number | CashupInsightsOptions): ResolvedCashupInsightsOptions {
  if (typeof input === 'number') {
    return { year: input, period: '12m' };
  }

  return {
    year: input?.year,
    period: input?.period ?? '12m',
  };
}

function getInsightsDateWindow(options: ResolvedCashupInsightsOptions) {
  const today = new Date();

  if (options.year) {
    return {
      startDateStr: format(new Date(options.year, 0, 1), 'yyyy-MM-dd'),
      endDateStr: format(new Date(options.year, 11, 31), 'yyyy-MM-dd'),
    };
  }

  if (options.period === '12m') {
    return {
      startDateStr: format(monthStartForDate(subMonths(today, 11)), 'yyyy-MM-dd'),
      endDateStr: format(today, 'yyyy-MM-dd'),
    };
  }

  const dayCount = INSIGHTS_PERIOD_DAYS[options.period];
  return {
    startDateStr: format(subDays(today, dayCount - 1), 'yyyy-MM-dd'),
    endDateStr: format(today, 'yyyy-MM-dd'),
  };
}

function buildMonthBuckets(startDateStr: string, endDateStr: string, year?: number) {
  const buckets: Array<{ key: string; monthStart: string; monthLabel: string; date: Date }> = [];
  const startMonth = monthStartForDate(parseLocalDate(startDateStr));
  const endMonth = monthStartForDate(parseLocalDate(endDateStr));

  for (let date = startMonth; date <= endMonth; date = new Date(date.getFullYear(), date.getMonth() + 1, 1)) {
    buckets.push({
      key: monthKeyForDate(date),
      monthStart: format(date, 'yyyy-MM-dd'),
      monthLabel: date.toLocaleString('default', year ? { month: 'short' } : { month: 'short', year: '2-digit' }),
      date,
    });
  }

  return buckets;
}

function getJoinedSessionDate(row: JoinedSessionDateRow): string | null {
  const joinedSession = Array.isArray(row.cashup_sessions) ? row.cashup_sessions[0] : row.cashup_sessions;
  return joinedSession?.session_date ?? null;
}

export class CashingUpService {
  static async getInsightsData(supabase: SupabaseClient, siteId: string, optionsOrYear?: number | CashupInsightsOptions): Promise<CashupInsightsData> {
    // DEF-M02: use format() (local time) instead of toISOString() (UTC) to avoid date boundary shift
    const insightsOptions = resolveInsightsOptions(optionsOrYear);
    const { startDateStr, endDateStr } = getInsightsDateWindow(insightsOptions);
    const monthBuckets = buildMonthBuckets(startDateStr, endDateStr, insightsOptions.year);

    // Fetch Sessions and targets
    const [sessionsRes, targetsRes] = await Promise.all([
      supabase
        .from('cashup_sessions')
        .select('session_date, total_counted_amount, total_variance_amount')
        .eq('site_id', siteId)
        .is('voided_at', null)
        .gte('session_date', startDateStr)
        .lte('session_date', endDateStr),
      supabase
        .from('cashup_targets')
        .select('day_of_week, target_amount, effective_from')
        .eq('site_id', siteId)
        .lte('effective_from', endDateStr)
        .order('effective_from', { ascending: false }),
    ]);

    if (sessionsRes.error) throw sessionsRes.error;
    if (targetsRes.error) throw targetsRes.error;

    const sessions = sessionsRes.data ?? [];
    const targetRows = targetsRes.data ?? [];

    // Fetch Breakdowns for Payment Mix and Sales Mix.
    // A 12-month window already matches more than the 1,000 rows Supabase returns per
    // request, and it never gets shorter, so both breakdown reads page through the set
    // rather than silently showing a mix built from an arbitrary slice of it. They keep
    // throwing on failure, which is the contract the caller already relies on. The Sales Mix
    // uses the gross (inc. VAT) split only, so it agrees with takings and the year-on-year card.
    // Voided cash-ups are left out of both mixes, as they are from the takings read above,
    // so the cards on this page describe the same sessions.
    const [breakdowns, salesBreakdowns] = await Promise.all([
      fetchAllRows<InsightsPaymentBreakdownRow>(
        (from, to) =>
          supabase
            .from('cashup_payment_breakdowns')
            .select('payment_type_label, counted_amount, cashup_sessions!inner(site_id, session_date)')
            .eq('cashup_sessions.site_id', siteId)
            .is('cashup_sessions.voided_at', null)
            .gte('cashup_sessions.session_date', startDateStr)
            .lte('cashup_sessions.session_date', endDateStr)
            .order('id')
            .range(from, to),
        { label: 'cash-up insights payment breakdowns' }
      ),
      fetchAllRows<InsightsSalesBreakdownRow>(
        (from, to) =>
          supabase
            .from('cashup_sales_breakdowns')
            .select('sales_category, amount, cashup_sessions!inner(site_id, session_date)')
            .eq('cashup_sessions.site_id', siteId)
            .is('cashup_sessions.voided_at', null)
            .gte('cashup_sessions.session_date', startDateStr)
            .lte('cashup_sessions.session_date', endDateStr)
            .order('id')
            .range(from, to),
        { label: 'cash-up insights sales breakdowns' }
      ),
    ]);

    // --- 1. Day of Week Analysis ---
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const dayStats = new Map<number, { count: number; takings: number; variance: number }>();

    sessions?.forEach(s => {
      // DEF-M02: T12:00:00 prevents UTC midnight parsing from shifting the day-of-week
      const date = new Date(s.session_date + 'T12:00:00');
      const day = date.getDay();
      const current = dayStats.get(day) || { count: 0, takings: 0, variance: 0 };
      
      dayStats.set(day, {
        count: current.count + 1,
        takings: current.takings + (s.total_counted_amount || 0),
        variance: current.variance + (s.total_variance_amount || 0) // Use absolute variance? Usually net is better for "profitability", absolute for "risk". User asked for "Performance" and "Discrepancies". Let's keep signed variance for "Avg Variance" to see bias, but maybe magnitude elsewhere. Request says "Average Variance".
      });
    });

    // Sort by Monday (1) to Sunday (0) or standard week? Let's do Monday first.
    const sortedDays = [1, 2, 3, 4, 5, 6, 0]; 
    const dayOfWeekData = sortedDays.map(d => {
      const stats = dayStats.get(d) || { count: 0, takings: 0, variance: 0 };
      return {
        dayName: days[d],
        avgTakings: stats.count ? stats.takings / stats.count : 0,
        avgVariance: stats.count ? stats.variance / stats.count : 0
      };
    });

    // --- 2. Payment Mix ---
    const mixMap = new Map<string, number>();
    let totalMix = 0;

    breakdowns?.forEach(b => {
      const val = b.counted_amount || 0;
      const label = b.payment_type_label || 'Unknown';
      mixMap.set(label, (mixMap.get(label) || 0) + val);
      totalMix += val;
    });

    const paymentMixData = Array.from(mixMap.entries()).map(([label, value]) => ({
      label,
      value,
      percentage: totalMix ? (value / totalMix) * 100 : 0,
      color: label.toLowerCase().includes('cash') ? CHART_SERIES[0] : (label.toLowerCase().includes('card') ? CHART_SERIES[1] : CHART_SERIES[2])
    })).sort((a, b) => b.value - a.value);

    // --- 3. Sales Mix ---
    const salesMixMap = new Map<CashupSalesCategory, number>(
      SALES_CATEGORIES.map((category) => [category, 0])
    );
    const salesMixMonthMap = new Map<string, Record<CashupSalesCategory, number>>(
      monthBuckets.map((bucket) => [
        bucket.key,
        { drinks_sales: 0, food_sales: 0, other_sales: 0 },
      ])
    );
    let totalSalesMix = 0;
    const addSalesMixAmount = (category: CashupSalesCategory, amount: number, dateStr?: string | null) => {
      const value = Number(amount || 0);
      salesMixMap.set(category, roundCurrency((salesMixMap.get(category) ?? 0) + value));
      totalSalesMix += value;

      if (!dateStr) return;
      const monthTotals = salesMixMonthMap.get(monthKeyForDate(parseLocalDate(dateStr)));
      if (!monthTotals) return;
      monthTotals[category] = roundCurrency(monthTotals[category] + value);
    };

    salesBreakdowns.forEach((breakdown) => {
      const category = breakdown.sales_category as CashupSalesCategory;
      if (!SALES_CATEGORIES.includes(category)) return;

      const sessionDate = getJoinedSessionDate(breakdown);
      if (!sessionDate) return;

      addSalesMixAmount(category, Number(breakdown.amount || 0), sessionDate);
    });

    const salesMixData = SALES_CATEGORIES.map((category) => {
      const value = roundCurrency(salesMixMap.get(category) ?? 0);
      const meta = SALES_CATEGORY_META[category];

      return {
        label: meta.label,
        value,
        percentage: totalSalesMix ? (value / totalSalesMix) * 100 : 0,
        color: meta.color,
      };
    });
    const salesMixMonthlyData = monthBuckets.map((bucket) => {
      const totals = salesMixMonthMap.get(bucket.key) ?? { drinks_sales: 0, food_sales: 0, other_sales: 0 };
      const drinksSales = roundCurrency(totals.drinks_sales);
      const foodSales = roundCurrency(totals.food_sales);
      const otherSales = roundCurrency(totals.other_sales);
      const totalSales = roundCurrency(drinksSales + foodSales + otherSales);

      return {
        monthStart: bucket.monthStart,
        monthLabel: bucket.monthLabel,
        drinksSales,
        foodSales,
        otherSales,
        totalSales,
        drinksPercentage: totalSales ? (drinksSales / totalSales) * 100 : 0,
        foodPercentage: totalSales ? (foodSales / totalSales) * 100 : 0,
        otherPercentage: totalSales ? (otherSales / totalSales) * 100 : 0,
      };
    });

    // --- 4. Monthly Growth ---
    const monthStats = new Map<string, number>();
    
    sessions.forEach(s => {
      const d = new Date(s.session_date + 'T12:00:00');
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; // YYYY-MM
      monthStats.set(key, (monthStats.get(key) || 0) + (s.total_counted_amount || 0));
    });

    const todayStr = format(new Date(), 'yyyy-MM-dd');
    const todayDate = new Date(todayStr + 'T12:00:00');
    const rangeStartDate = parseLocalDate(startDateStr);
    const rangeEndDate = parseLocalDate(endDateStr);
    const getTargetAmount = (dateStr: string): number => {
      const dayOfWeek = new Date(dateStr + 'T12:00:00').getDay();
      const match = targetRows.find(t => t.day_of_week === dayOfWeek && t.effective_from <= dateStr);
      return match ? Number(match.target_amount || 0) : 0;
    };
    const latestSessionDateByMonth = sessions.reduce((map, session) => {
      const d = new Date(session.session_date + 'T12:00:00');
      const key = monthKeyForDate(d);
      const current = map.get(key);
      if (!current || session.session_date > current) map.set(key, session.session_date);
      return map;
    }, new Map<string, string>());

    const getMonthlyTarget = (monthDate: Date) => {
      const key = monthKeyForDate(monthDate);
      const monthStart = new Date(monthDate.getFullYear(), monthDate.getMonth(), 1);
      const monthEnd = endOfMonth(monthStart);
      const latestSessionDate = latestSessionDateByMonth.get(key);
      const isCurrentMonth = key === monthKeyForDate(todayDate);

      const targetStart = monthStart < rangeStartDate ? rangeStartDate : monthStart;
      let targetEnd = monthEnd > rangeEndDate ? rangeEndDate : monthEnd;

      if (targetStart > todayDate || targetStart > targetEnd) {
        return 0;
      }

      if (targetEnd > todayDate) {
        targetEnd = todayDate;
      }
      if (isCurrentMonth && latestSessionDate && latestSessionDate <= todayStr) {
        const latestDate = parseLocalDate(latestSessionDate);
        if (latestDate < targetEnd) targetEnd = latestDate;
      }

      let total = 0;
      for (let d = targetStart; d <= targetEnd; d = addDays(d, 1)) {
        total += getTargetAmount(format(d, 'yyyy-MM-dd'));
      }
      return total;
    };

    const monthlyGrowthData = monthBuckets.map((bucket) => ({
      monthLabel: bucket.monthLabel,
      totalTakings: monthStats.get(bucket.key) || 0,
      targetTakings: getMonthlyTarget(bucket.date),
    }));

    return {
      dayOfWeek: dayOfWeekData,
      paymentMix: paymentMixData,
      salesMix: salesMixData,
      salesMixMonthly: salesMixMonthlyData,
      monthlyGrowth: monthlyGrowthData
    };
  }

  /**
   * Takings, food and drink split and day counts per calendar year, for the "Year on year" card.
   *
   * Takings come from `cashup_sessions.total_counted_amount` (non-voided, inc. VAT) and the split
   * from `cashup_sales_breakdowns` (also gross, so drinks + food + other + unsplit = takings, give
   * or take small recording differences). Nothing here uses the till's net-of-VAT imports.
   * `unsplit` is takings on days with no split rows at all (before September 2020, or an unsplit day).
   *
   * Each year from the earliest cash-up year to the year of `todayIso` has two windows:
   * `fullYear` (1 January to 31 December, the current year being part-way) and `sameDates`
   * (1 January to the month and day of the latest cash-up, in every year). Dates are handled as
   * yyyy-mm-dd strings and compared as "MM-DD", so there is no time zone and 29 February needs no
   * special case (a leap day simply falls inside or outside the cut-off).
   *
   * @param todayIso Today's London date (yyyy-mm-dd), from `getTodayIsoDate`; only sets the last year.
   */
  static async getYearlyComparison(supabase: SupabaseClient, siteId: string, todayIso: string): Promise<YearlyComparison> {
    const currentYear = Number(todayIso.slice(0, 4));

    const [sessions, splitRows] = await Promise.all([
      fetchAllRows<YearlySessionRow>(
        (from, to) =>
          supabase
            .from('cashup_sessions')
            .select('session_date, total_counted_amount')
            .eq('site_id', siteId)
            .is('voided_at', null)
            .order('session_date')
            .order('id')
            .range(from, to),
        { label: 'cash-up yearly sessions' }
      ),
      fetchAllRows<InsightsSalesBreakdownRow>(
        (from, to) =>
          supabase
            .from('cashup_sales_breakdowns')
            .select('sales_category, amount, cashup_sessions!inner(site_id, session_date, voided_at)')
            .eq('cashup_sessions.site_id', siteId)
            .is('cashup_sessions.voided_at', null)
            .order('id')
            .range(from, to),
        { label: 'cash-up yearly sales breakdowns' }
      ),
    ]);

    if (sessions.length === 0) {
      return { years: [], lastSessionDate: null, currentYear };
    }

    let firstDate = sessions[0].session_date;
    let lastSessionDate = sessions[0].session_date;
    for (const session of sessions) {
      if (session.session_date < firstDate) firstDate = session.session_date;
      if (session.session_date > lastSessionDate) lastSessionDate = session.session_date;
    }
    const cutoffMmDd = lastSessionDate.slice(5);
    const firstYear = Number(firstDate.slice(0, 4));
    const lastYear = Math.max(currentYear, Number(lastSessionDate.slice(0, 4)));

    type Totals = { takings: number; drinks: number; food: number; other: number; unsplit: number; sessionDays: number };
    const emptyTotals = (): Totals => ({ takings: 0, drinks: 0, food: 0, other: 0, unsplit: 0, sessionDays: 0 });
    const full = new Map<number, Totals>();
    const same = new Map<number, Totals>();
    for (let year = firstYear; year <= lastYear; year++) {
      full.set(year, emptyTotals());
      same.set(year, emptyTotals());
    }

    // Dates with at least one non-zero split figure. A cash-up saved without a split still stores
    // three zero rows, so a day whose rows are all zero counts as unsplit, keeping the stacked
    // split equal to takings. Negative rows (refunds) still mark the day as split.
    const splitDates = new Set<string>();
    for (const row of splitRows) {
      const date = getJoinedSessionDate(row);
      if (date && Number(row.amount || 0) !== 0) splitDates.add(date);
    }

    const windowsFor = (date: string): Totals[] => {
      const year = Number(date.slice(0, 4));
      const windows: Totals[] = [];
      const fullTotals = full.get(year);
      if (fullTotals) windows.push(fullTotals);
      const sameTotals = same.get(year);
      if (sameTotals && date.slice(5) <= cutoffMmDd) windows.push(sameTotals);
      return windows;
    };

    for (const session of sessions) {
      const takings = Number(session.total_counted_amount || 0);
      const hasSplit = splitDates.has(session.session_date);
      for (const totals of windowsFor(session.session_date)) {
        totals.takings += takings;
        // Average daily takings is per trading day: a cash-up with nothing taken (closed) is left out.
        if (takings !== 0) totals.sessionDays += 1;
        if (!hasSplit) totals.unsplit += takings;
      }
    }

    for (const row of splitRows) {
      const date = getJoinedSessionDate(row);
      if (!date) continue;
      const amount = Number(row.amount || 0);
      for (const totals of windowsFor(date)) {
        if (row.sales_category === 'drinks_sales') totals.drinks += amount;
        else if (row.sales_category === 'food_sales') totals.food += amount;
        else if (row.sales_category === 'other_sales') totals.other += amount;
      }
    }

    const toWindow = (totals: Totals, periodStart: string, periodEnd: string): YearlyComparisonWindow => ({
      takings: roundCurrency(totals.takings),
      drinks: roundCurrency(totals.drinks),
      food: roundCurrency(totals.food),
      other: roundCurrency(totals.other),
      unsplit: roundCurrency(totals.unsplit),
      sessionDays: totals.sessionDays,
      avgDaily: totals.sessionDays ? roundCurrency(totals.takings / totals.sessionDays) : 0,
      periodStart,
      periodEnd,
    });

    const years: YearlyComparisonYear[] = [];
    for (let year = firstYear; year <= lastYear; year++) {
      years.push({
        year,
        fullYear: toWindow(full.get(year) ?? emptyTotals(), `${year}-01-01`, `${year}-12-31`),
        sameDates: toWindow(same.get(year) ?? emptyTotals(), `${year}-01-01`, `${year}-${cutoffMmDd}`),
      });
    }

    return { years, lastSessionDate, currentYear };
  }

  static async getSession(supabase: SupabaseClient, id: string) {
    const { data, error } = await supabase
      .from('cashup_sessions')
      .select(`
        *,
        cashup_payment_breakdowns (*),
        cashup_cash_counts (*),
        cashup_sales_breakdowns (*)
      `)
      .eq('id', id)
      .single();
    
    if (error) throw error;
    return data;
  }

  static async getSessionByDateAndSite(supabase: SupabaseClient, siteId: string, sessionDate: string) {
    const { data, error } = await supabase
      .from('cashup_sessions')
      .select(`
        *,
        cashup_payment_breakdowns (*),
        cashup_cash_counts (*),
        cashup_sales_breakdowns (*)
      `)
      .eq('site_id', siteId)
      .eq('session_date', sessionDate)
      .maybeSingle(); // Use maybeSingle as a session might not exist
    
    if (error) throw error;
    return data;
  }

  static async upsertSession(supabase: SupabaseClient, data: UpsertCashupSessionDTO, userId: string, existingId?: string) {
    let existing: ExistingCashupRow | null = null;
    if (existingId) {
      // A failed read throws, so a save is never let through on a row whose source is unknown.
      const result = await supabase
        .from('cashup_sessions')
        .select('source, till_taken_over_at, till_count_includes_float')
        .eq('id', existingId)
        .maybeSingle();
      if (result?.error) throw result.error;
      existing = (result?.data as ExistingCashupRow | null | undefined) ?? null;
      if (existing?.source === 'oj_epos') throw new Error(TILL_SENT_CASHUP_MESSAGE);
    }
    // From the till's go-live date a new hand cash-up would block the till's own (TILL_CASHUP_FROM).
    // Editing a row that already exists, or a day taken over from the till, is still allowed.
    if (!existingId && isHandCashupBlockedForDate(data.sessionDate)) {
      throw new Error(handCashupBlockedMessage());
    }
    const salesBreakdownRows = normaliseSalesBreakdowns(data.salesBreakdowns, {
      allowNegative: Boolean(existingId && existing?.till_taken_over_at),
    });
    const paymentBreakdowns = data.paymentBreakdowns.map(b => ({
      payment_type_code: b.paymentTypeCode,
      payment_type_label: b.paymentTypeLabel,
      expected_amount: b.expectedAmount,
      counted_amount: b.countedAmount,
      variance_amount: b.countedAmount - b.expectedAmount
    }));

    const cashCounts = normalizeCashCountInputs(data.cashCounts).map(c => ({
      denomination: c.denomination,
      quantity: c.quantity,
      total_amount: c.totalAmount
    }));

    // A day taken over from the till (LA18): the database works the cash figure out from the
    // denominations and the row's float, and stores whether the count includes the float, in one
    // transaction. The cash figure the screen sends is not used. Service role only, so the admin client.
    if (existingId && existing?.till_taken_over_at) {
      const { data: savedId, error: saveError } = await createAdminClient().rpc('till_cashup_save_taken_over', {
        p_session_id: existingId,
        p_status: data.status || 'draft',
        p_notes: data.notes ?? null,
        p_payment_breakdowns: paymentBreakdowns,
        p_cash_counts: cashCounts,
        p_sales_breakdowns: salesBreakdownRows,
        p_user_id: userId,
        p_count_includes_float: data.cashCountIncludesFloat ?? existing.till_count_includes_float ?? null,
      });
      if (saveError) {
        const match = /TILL_CASHUP_SAVE:([a-z_]+)/.exec(saveError.message ?? '');
        const sentence = match ? TILL_TAKEN_OVER_SAVE_MESSAGES[match[1]] : undefined;
        if (sentence) throw new Error(sentence);
        throw saveError;
      }
      if (!savedId) {
        throw new Error('Failed to save cash-up session');
      }
      return this.getSession(supabase, savedId);
    }

    const { data: sessionId, error } = await supabase.rpc('upsert_cashup_session_atomic', {
      p_existing_id: existingId ?? null,
      p_site_id: data.siteId,
      p_session_date: data.sessionDate,
      p_status: data.status || 'draft',
      p_notes: data.notes ?? null,
      p_payment_breakdowns: paymentBreakdowns,
      p_cash_counts: cashCounts,
      p_sales_breakdowns: salesBreakdownRows,
      p_user_id: userId,
    });

    if (error) {
      throw cashupDatabaseError(error);
    }
    if (!sessionId) {
      throw new Error('Failed to save cash-up session');
    }

    return this.getSession(supabase, sessionId);
  }

  /**
   * A manager takes a till-sent day over by hand (A16): one database function under a row lock turns
   * it into a manual draft and keeps the till's figures in `till_snapshot`. `expectedStatus` is the
   * status the caller's permission checks were made on; if the day moved since, the function refuses.
   * Call it with the admin client: the function is granted to the service role only.
   */
  static async takeOverTillSession(
    supabase: SupabaseClient,
    id: string,
    userId: string,
    reason: string,
    expectedStatus: string,
    audit: TakeOverAuditContext | null = null,
  ) {
    // The function writes the take-over's audit row in its own transaction, with these details.
    const { data: sessionId, error } = await supabase.rpc('till_cashup_take_over', {
      p_session_id: id,
      p_user_id: userId,
      p_reason: reason,
      p_expected_status: expectedStatus,
      p_audit: audit,
    });

    if (error) {
      const match = /TILL_CASHUP_TAKEOVER:([a-z_]+)/.exec(error.message ?? '');
      const sentence = match ? TILL_TAKEOVER_MESSAGES[match[1]] : undefined;
      if (sentence) throw new Error(sentence);
      throw error;
    }
    if (!sessionId) {
      throw new Error('Failed to take the cash-up over by hand');
    }

    return this.getSession(supabase, sessionId);
  }

  static async submitSession(supabase: SupabaseClient, id: string, userId: string) {
    const { data: updatedRow, error } = await supabase
      .from('cashup_sessions')
      .update({ 
        status: 'submitted',
        approved_by_user_id: null,
        updated_by_user_id: userId, 
        updated_at: new Date().toISOString() 
      })
      .eq('id', id)
      .eq('status', 'draft') // Can only submit drafts
      .select('id')
      .maybeSingle();
    
    if (error) throw cashupDatabaseError(error);
    if (!updatedRow) throw new Error('Session not found or not in draft status');
    return this.getSession(supabase, id);
  }

  static async approveSession(supabase: SupabaseClient, id: string, userId: string) {
    const { data: updatedRow, error } = await supabase
      .from('cashup_sessions')
      .update({ 
        status: 'approved', 
        approved_by_user_id: userId,
        updated_by_user_id: userId, 
        updated_at: new Date().toISOString() 
      })
      .eq('id', id)
      .eq('status', 'submitted') // Can only approve submitted
      .select('id')
      .maybeSingle();
    
    if (error) throw cashupDatabaseError(error);
    if (!updatedRow) throw new Error('Session not found or not in submitted status');
    return this.getSession(supabase, id);
  }

  static async lockSession(supabase: SupabaseClient, id: string, userId: string) {
    const { data: updatedRow, error } = await supabase
      .from('cashup_sessions')
      .update({ status: 'locked', updated_by_user_id: userId, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('status', 'approved') // DEF-C04: can only lock approved sessions
      .select('id')
      .maybeSingle();

    if (error) throw cashupDatabaseError(error);
    if (!updatedRow) throw new Error('Session not found or not in approved status');
    return this.getSession(supabase, id);
  }

  static async unlockSession(supabase: SupabaseClient, id: string, userId: string) {
    const { data: updatedRow, error } = await supabase
      .from('cashup_sessions')
      .update({ status: 'approved', updated_by_user_id: userId, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('status', 'locked')
      .select('id')
      .maybeSingle();
    
    if (error) throw cashupDatabaseError(error);
    if (!updatedRow) throw new Error('Session not found or not locked');
    return this.getSession(supabase, id);
  }

  static async deleteSession(supabase: SupabaseClient, id: string) {
    await refuseTillSent(supabase, id, TILL_SENT_CASHUP_DELETE_MESSAGE, TILL_TAKEN_OVER_DELETE_MESSAGE);
    const { data: deletedRow, error } = await supabase
      .from('cashup_sessions')
      .delete()
      .eq('id', id)
      // Only a draft is ever deleted. A submitted, approved or locked day is money someone has
      // signed off: it is voided instead, which keeps the record for audit.
      .eq('status', 'draft')
      .select('id')
      .maybeSingle();

    if (error) throw cashupDatabaseError(error);
    if (!deletedRow) throw new Error(CASHUP_DELETE_DRAFT_ONLY_MESSAGE);
    return deletedRow;
  }

  static async getWeeklyData(supabase: SupabaseClient, siteId: string, weekStartDate: string) {
    // Compute the week end date (DEF-M02: use format() to avoid UTC toISOString shift)
    const weekEndDate = (() => {
      const d = new Date(weekStartDate + 'T12:00:00');
      d.setDate(d.getDate() + 6);
      return format(d, 'yyyy-MM-dd');
    })();

    // Fetch view rows, targets, and payment breakdowns in parallel (N+1 fix: one query per source)
    const [viewRes, targetsRes, breakdownsRes] = await Promise.all([
      supabase
        .from('cashup_weekly_view')
        .select('*')
        .eq('site_id', siteId)
        .eq('week_start_date', weekStartDate)
        .order('session_date', { ascending: true }),
      supabase
        .from('cashup_targets')
        .select('day_of_week, target_amount, effective_from')
        .eq('site_id', siteId)
        .lte('effective_from', weekEndDate)
        .order('effective_from', { ascending: false }),
      supabase
        .from('cashup_payment_breakdowns')
        .select('payment_type_code, counted_amount, cashup_sessions!inner(site_id, session_date)')
        .eq('cashup_sessions.site_id', siteId)
        .gte('cashup_sessions.session_date', weekStartDate)
        .lte('cashup_sessions.session_date', weekEndDate),
    ]);

    if (viewRes.error) throw viewRes.error;
    if (breakdownsRes.error) throw breakdownsRes.error;

    const targetRows = targetsRes.data ?? [];
    const paymentTotalsByDate = new Map<string, { cash: number; card: number; stripe: number }>();
    for (const breakdown of (breakdownsRes.data ?? []) as WeeklyPaymentBreakdownRow[]) {
      const sessionDate = getJoinedSessionDate(breakdown);
      if (!sessionDate) continue;

      const totals = paymentTotalsByDate.get(sessionDate) ?? { cash: 0, card: 0, stripe: 0 };
      const amount = Number(breakdown.counted_amount ?? 0);
      if (!Number.isFinite(amount)) continue;

      switch (breakdown.payment_type_code) {
        case 'CASH':
          totals.cash = roundCurrency(totals.cash + amount);
          break;
        case 'CARD':
          totals.card = roundCurrency(totals.card + amount);
          break;
        // The till sends phone payments (Stripe) as their own ONLINE row. They are in the day's
        // total, so they belong in the Stripe bucket or cash + non-cash stops adding up.
        case 'STRIPE':
        case 'ONLINE':
          totals.stripe = roundCurrency(totals.stripe + amount);
          break;
      }

      paymentTotalsByDate.set(sessionDate, totals);
    }

    const getTargetAmount = (sessionDate: string): number => {
      const dow = parseLocalDate(sessionDate).getDay();
      const match = targetRows.find(t => t.day_of_week === dow && t.effective_from <= sessionDate);
      return match?.target_amount ?? 0;
    };

    return (viewRes.data ?? []).map((row) => {
      const totalExpected = Number(row.total_expected_amount ?? 0);
      const totalCounted = Number(row.total_counted_amount ?? 0);
      const target = getTargetAmount(row.session_date);
      const paymentTotals = paymentTotalsByDate.get(row.session_date) ?? { cash: 0, card: 0, stripe: 0 };
      return {
        ...row,
        total_expected_amount: totalExpected,
        total_counted_amount: totalCounted,
        total_variance_amount: roundCurrency(totalCounted - totalExpected),
        cash_counted_amount: paymentTotals.cash,
        card_counted_amount: paymentTotals.card,
        stripe_counted_amount: paymentTotals.stripe,
        non_cash_counted_amount: roundCurrency(paymentTotals.card + paymentTotals.stripe),
        target_amount: target,
        variance_vs_target: roundCurrency(totalCounted - target),
      };
    });
  }

  /**
   * `knownSites` lets a caller that has already read the sites (the dashboard page, once for both the
   * selected and the comparison year) skip re-reading them here. Omitted, they are read.
   */
  static async getDashboardData(
    supabase: SupabaseClient,
    siteId?: string,
    fromDate?: string,
    toDate?: string,
    knownSites?: Array<{ id: string; name: string }>,
  ): Promise<CashupDashboardData> {
    // DEF-S01–S05: replaced stub values with real aggregations; fetch sites in parallel
    let sessionQuery = supabase
      .from('cashup_sessions')
      .select('total_counted_amount, total_variance_amount, session_date, site_id, status, notes, cashup_payment_breakdowns(payment_type_code, counted_amount)')
      .is('voided_at', null);
    if (siteId) sessionQuery = sessionQuery.eq('site_id', siteId);
    if (fromDate) sessionQuery = sessionQuery.gte('session_date', fromDate);
    if (toDate) sessionQuery = sessionQuery.lte('session_date', toDate);

    let targetQuery = supabase
      .from('cashup_targets')
      .select('site_id, day_of_week, target_amount, effective_from')
      .order('effective_from', { ascending: false });
    if (siteId) targetQuery = targetQuery.eq('site_id', siteId);

    const [{ data, error }, { data: allTargets }, { data: sites }] = await Promise.all([
      sessionQuery.order('session_date', { ascending: false }),
      targetQuery,
      knownSites
        ? Promise.resolve({ data: knownSites })
        : supabase.from('sites').select('id, name'),
    ]);

    if (error) throw error;

    const sessions = data || [];
    const targetRows = allTargets ?? [];
    const siteMap = new Map<string, string>((sites ?? []).map(s => [s.id, s.name]));

    const getTargetAmountForSession = (sessionSiteId: string, sessionDate: string): number => {
      const dow = new Date(sessionDate + 'T12:00:00').getDay(); // DEF-M02: noon avoids UTC boundary shift
      const match = targetRows.find(
        t => t.site_id === sessionSiteId && t.day_of_week === dow && t.effective_from <= sessionDate
      );
      return match?.target_amount ?? 0;
    };

    const getWeekStart = (sessionDate: string): Date => {
      const date = new Date(sessionDate + 'T12:00:00');
      const day = date.getDay();
      const daysSinceMonday = day === 0 ? 6 : day - 1;
      date.setDate(date.getDate() - daysSinceMonday);
      return date;
    };

    const sessionsWithTarget = sessions.map((s) => {
      const target = getTargetAmountForSession(s.site_id, s.session_date);
      const breakdowns = (s.cashup_payment_breakdowns as any[]) || []; // any: Supabase doesn't narrow nested join types
      const cashTotal = breakdowns.find((b: any) => b.payment_type_code === 'CASH')?.counted_amount || 0;
      const cardTotal = breakdowns.find((b: any) => b.payment_type_code === 'CARD')?.counted_amount || 0;
      // The till's ONLINE row (phone payments, Stripe) counts as Stripe, as in the weekly view.
      const stripeTotal = breakdowns
        .filter((b: any) => b.payment_type_code === 'STRIPE' || b.payment_type_code === 'ONLINE')
        .reduce((sum: number, b: any) => roundCurrency(sum + Number(b.counted_amount || 0)), 0);
      return { ...s, target, cashTotal, cardTotal, stripeTotal };
    });

    const takingsBySiteDate = new Map<string, number>();
    for (const session of sessionsWithTarget) {
      takingsBySiteDate.set(
        `${session.site_id}|${session.session_date}`,
        (takingsBySiteDate.get(`${session.site_id}|${session.session_date}`) ?? 0) + (session.total_counted_amount || 0),
      );
    }

    const getAccruedTargetPerformance = (sessionSiteId: string, sessionDate: string) => {
      const weekStart = getWeekStart(sessionDate);
      const sessionDay = new Date(sessionDate + 'T12:00:00');
      let accruedTarget = 0;
      let accruedTakings = 0;

      for (let date = weekStart; date <= sessionDay; date = addDays(date, 1)) {
        const dateStr = format(date, 'yyyy-MM-dd');
        accruedTarget += getTargetAmountForSession(sessionSiteId, dateStr);
        accruedTakings += takingsBySiteDate.get(`${sessionSiteId}|${dateStr}`) ?? 0;
      }

      return {
        accruedTarget,
        accruedTakings,
        targetPerformancePercent: accruedTarget > 0 ? (accruedTakings / accruedTarget) * 100 : null,
      };
    };

    const totalTakings = sessionsWithTarget.reduce((sum, s) => sum + (s.total_counted_amount || 0), 0);
    const totalTarget = sessionsWithTarget.reduce((sum, s) => sum + s.target, 0);
    const totalVariance = sessionsWithTarget.reduce((sum, s) => sum + (s.total_variance_amount || 0), 0);
    const sessionsWithTakings = sessionsWithTarget.filter(s => (s.total_counted_amount || 0) > 0);

    // DEF-S03: payment mix from in-memory breakdown data (no additional DB query needed)
    const mixMap = new Map<string, number>();
    for (const s of sessionsWithTarget) {
      mixMap.set('CASH', (mixMap.get('CASH') || 0) + s.cashTotal);
      mixMap.set('CARD', (mixMap.get('CARD') || 0) + s.cardTotal);
      mixMap.set('STRIPE', (mixMap.get('STRIPE') || 0) + s.stripeTotal);
    }
    const paymentMix = Array.from(mixMap.entries())
      .filter(([, v]) => v > 0)
      .map(([paymentTypeCode, amount]) => ({ paymentTypeCode, amount }));

    // DEF-S04: top sites by net variance, computed from in-memory data
    const siteVarianceMap = new Map<string, number>();
    for (const s of sessionsWithTarget) {
      siteVarianceMap.set(s.site_id, (siteVarianceMap.get(s.site_id) || 0) + (s.total_variance_amount || 0));
    }
    const topSitesByVariance = Array.from(siteVarianceMap.entries())
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
      .slice(0, 5)
      .map(([id, totalVariance]) => ({ siteId: id, siteName: siteMap.get(id) || id, totalVariance }));

    // DEF-S05: compliance grouped by site, counting submitted/approved days
    const complianceBySite = new Map<string, { submitted: number; approved: number; total: number }>();
    for (const s of sessionsWithTarget) {
      const entry = complianceBySite.get(s.site_id) || { submitted: 0, approved: 0, total: 0 };
      entry.total++;
      if (['submitted', 'approved', 'locked'].includes(s.status as string)) entry.submitted++;
      if (['approved', 'locked'].includes(s.status as string)) entry.approved++;
      complianceBySite.set(s.site_id, entry);
    }
    const compliance = Array.from(complianceBySite.entries()).map(([id, counts]) => ({
      siteId: id,
      siteName: siteMap.get(id) || id,
      expectedDays: counts.total,
      submittedDays: counts.submitted,
      approvedDays: counts.approved,
    }));

    // DEF-S01: expectedDays from explicit date range or fall back to actual session count
    const expectedDays = fromDate && toDate
      ? Math.round((new Date(toDate + 'T12:00:00').getTime() - new Date(fromDate + 'T12:00:00').getTime()) / 86400000) + 1
      : sessions.length;

    return {
      kpis: {
        totalTakings,
        totalTarget,
        averageDailyTakings: sessionsWithTakings.length ? totalTakings / sessionsWithTakings.length : 0,
        totalVariance,
        highVarianceDays: sessionsWithTarget.filter(s => Math.abs(s.total_variance_amount || 0) > 50).length,
        daysWithSubmittedSessions: sessions.length,
        expectedDays,
      },
      charts: {
        dailyTakings: sessionsWithTarget.map(s => ({ date: s.session_date, siteId: s.site_id, totalTakings: s.total_counted_amount, target: s.target })),
        dailyVariance: sessionsWithTarget.map(s => ({ date: s.session_date, totalVariance: s.total_variance_amount || 0 })),
        paymentMix, // DEF-S03: real data from breakdowns
        topSitesByVariance, // DEF-S04: real data aggregated by site
      },
      tables: {
        variance: sessionsWithTarget.map(s => {
          const targetPerformance = getAccruedTargetPerformance(s.site_id, s.session_date);

          return {
            siteId: s.site_id,
            siteName: siteMap.get(s.site_id) || s.site_id, // DEF-S02: real site name via sites join
            sessionDate: s.session_date,
            totalTakings: s.total_counted_amount,
            variance: s.total_variance_amount || 0,
            variancePercent: s.total_counted_amount ? ((s.total_variance_amount || 0) / s.total_counted_amount) * 100 : 0,
            status: s.status as any,
            notes: s.notes,
            cashTotal: s.cashTotal,
            cardTotal: s.cardTotal,
            stripeTotal: s.stripeTotal,
            dailyTarget: s.target,
            ...targetPerformance,
          };
        }),
        compliance, // DEF-S05: real compliance data
      },
    };
  }

  static async getDailyTarget(supabase: SupabaseClient, siteId: string, date: string): Promise<number> {
    const dayOfWeek = new Date(date + 'T12:00:00').getDay(); // DEF-M02: noon avoids UTC boundary shift
    
    const { data, error } = await supabase
      .from('cashup_targets')
      .select('target_amount')
      .eq('site_id', siteId)
      .eq('day_of_week', dayOfWeek)
      .lte('effective_from', date)
      .order('effective_from', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error('Error fetching daily target:', error);
      return 0;
    }

    return data?.target_amount || 0;
  }

  static async setDailyTarget(supabase: SupabaseClient, siteId: string, date: string, amount: number, userId: string) {
    const dayOfWeek = new Date(date + 'T12:00:00').getDay(); // DEF-M02: noon avoids UTC boundary shift

    // DEF-H06: upsert instead of insert to handle duplicate calls for same date
    const { error } = await supabase
      .from('cashup_targets')
      .upsert(
        {
          site_id: siteId,
          day_of_week: dayOfWeek,
          target_amount: amount,
          effective_from: date,
          created_by: userId,
        },
        { onConflict: 'site_id, day_of_week, effective_from' }
      );

    if (error) throw error;
    return true;
  }

  static async setWeeklyTargets(
    supabase: SupabaseClient, 
    siteId: string, 
    targets: { dayOfWeek: number; amount: number }[], 
    effectiveDate: string, 
    userId: string
  ) {
    const rows = targets.map(t => ({
      site_id: siteId,
      day_of_week: t.dayOfWeek,
      target_amount: t.amount,
      effective_from: effectiveDate,
      created_by: userId
    }));

    const { error } = await supabase
      .from('cashup_targets')
      .upsert(rows, { onConflict: 'site_id, day_of_week, effective_from' });

    if (error) throw error;
    return true;
  }

  static async getWeeklyProgress(supabase: SupabaseClient, siteId: string, date: string) {
    const requestedDate = new Date(date + 'T12:00:00'); // DEF-M02: noon avoids UTC boundary shift
    const day = requestedDate.getDay();
    const diff = requestedDate.getDate() - day + (day === 0 ? -6 : 1); // Adjust when day is Sunday
    const weekStart = new Date(requestedDate);
    weekStart.setDate(diff);
    const weekStartStr = format(weekStart, 'yyyy-MM-dd');

    const latestCompleted = subDays(new Date(), 1);
    const targetDate = requestedDate > latestCompleted ? latestCompleted : requestedDate;

    if (targetDate < weekStart) {
      return { weekStart: weekStartStr, dailyProgress: [] };
    }

    // Generate dates from Monday to the latest completed date for this week
    const dates: string[] = [];
    const d = new Date(weekStart);

    while (d <= targetDate) {
      dates.push(format(d, 'yyyy-MM-dd')); // DEF-M02: format() uses local time, not UTC
      d.setDate(d.getDate() + 1);
    }

    const fromStr = dates[0];
    const toStr = dates[dates.length - 1];
    const weekEndDate = toStr.split('T')[0];

    // Parallelise: fetch all targets and all sessions in one query each
    const dayOfWeeks = dates.map(ds => parseLocalDate(ds).getDay());
    const [targetsData, sessionsData] = await Promise.all([
      supabase
        .from('cashup_targets')
        .select('day_of_week, target_amount, effective_from')
        .eq('site_id', siteId)
        .in('day_of_week', [...new Set(dayOfWeeks)])
        .lte('effective_from', toStr)
        .order('effective_from', { ascending: false }),
      supabase
        .from('cashup_sessions')
        .select('session_date, total_counted_amount')
        .eq('site_id', siteId)
        .is('voided_at', null)
        .gte('session_date', fromStr)
        .lte('session_date', weekEndDate),
    ]);

    // Build a map of session_date -> total_counted_amount
    const sessionMap = new Map<string, number | null>();
    for (const s of sessionsData.data ?? []) {
      sessionMap.set(s.session_date, s.total_counted_amount ?? null);
    }

    // For each date, pick the most-recent target effective on or before that date
    const targetRows = targetsData.data ?? [];
    const getTargetAmount = (ds: string): number => {
      const dow = parseLocalDate(ds).getDay();
      const match = targetRows.find(t => t.day_of_week === dow && t.effective_from <= ds);
      return match?.target_amount ?? 0;
    };

    const progress = dates.map(dStr => ({
      date: dStr,
      target: getTargetAmount(dStr),
      actual: sessionMap.has(dStr) ? (sessionMap.get(dStr) ?? null) : null,
    }));

    return { weekStart: weekStartStr, dailyProgress: progress };
  }

  static async getWeeklyReportData(supabase: SupabaseClient, siteId: string, weekStartDate: string) {
    // 1. Generate all 7 dates for the week (DEF-M02: noon + format() avoids UTC boundary shift)
    const start = new Date(weekStartDate + 'T12:00:00');
    const dates: string[] = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      dates.push(format(d, 'yyyy-MM-dd'));
    }
    const endDate = dates[6];

    // 2. Fetch sessions and targets in parallel — one query each instead of N getDailyTarget() calls
    const dayOfWeeks = dates.map(ds => parseLocalDate(ds).getDay());
    const [sessionsRes, targetsRes] = await Promise.all([
      supabase
        .from('cashup_sessions')
        .select(`
          session_date,
          status,
          notes,
          total_expected_amount,
          total_counted_amount,
          total_variance_amount,
          cashup_payment_breakdowns (
            payment_type_code,
            expected_amount,
            counted_amount,
            variance_amount
          ),
          cashup_cash_counts (
            denomination,
            quantity,
            total_amount
          )
        `)
        .eq('site_id', siteId)
        .is('voided_at', null)
        .gte('session_date', weekStartDate)
        .lte('session_date', endDate)
        .order('session_date', { ascending: true }),
      supabase
        .from('cashup_targets')
        .select('day_of_week, target_amount, effective_from')
        .eq('site_id', siteId)
        .in('day_of_week', [...new Set(dayOfWeeks)])
        .lte('effective_from', endDate)
        .order('effective_from', { ascending: false }),
    ]);

    if (sessionsRes.error) throw sessionsRes.error;
    if (targetsRes.error) throw targetsRes.error;

    const sessions = sessionsRes.data ?? [];
    const targetRows = targetsRes.data ?? [];

    // Pick the most-recent target effective on or before each date
    const getTargetAmount = (ds: string): number => {
      const dow = parseLocalDate(ds).getDay();
      const match = targetRows.find(t => t.day_of_week === dow && t.effective_from <= ds);
      return match?.target_amount ?? 0;
    };

    // 3. Build targets array first so accumulation is deterministic
    const targets = dates.map(getTargetAmount);

    let runningTarget = 0;
    let runningRevenue = 0;

    return dates.map((date, index) => {
      const session = sessions?.find(s => s.session_date === date);
      const dailyTarget = targets[index];

      const cash = session?.cashup_payment_breakdowns.find(b => b.payment_type_code === 'CASH');
      const card = session?.cashup_payment_breakdowns.find(b => b.payment_type_code === 'CARD');
      // STRIPE from a hand cash-up, ONLINE (phone payments, Stripe) from the till.
      const stripeRows = session?.cashup_payment_breakdowns.filter(
        b => b.payment_type_code === 'STRIPE' || b.payment_type_code === 'ONLINE'
      ) ?? [];

      const cashExpected = Number(cash?.expected_amount ?? 0);
      const cashActual = Number(cash?.counted_amount ?? 0);
      const cardExpected = Number(card?.expected_amount ?? 0);
      const cardActual = Number(card?.counted_amount ?? 0);
      const stripeActual = roundCurrency(stripeRows.reduce((sum, b) => sum + Number(b.counted_amount ?? 0), 0));
      const totalExpected = Number(session?.total_expected_amount ?? 0);
      const totalActual = Number(session?.total_counted_amount ?? 0);

      runningTarget = roundCurrency(runningTarget + dailyTarget);
      runningRevenue = roundCurrency(runningRevenue + totalActual);

      return {
        date,
        status: session?.status || 'missing',
        notes: session?.notes || null,

        cash_expected: cashExpected,
        cash_actual: cashActual,

        card_expected: cardExpected,
        card_actual: cardActual,

        stripe_actual: stripeActual,

        total_expected: totalExpected,
        total_actual: totalActual,
        total_variance: roundCurrency(totalActual - totalExpected),

        daily_target: dailyTarget,
        accumulated_target: runningTarget,
        accumulated_revenue: runningRevenue,

        cash_counts: session?.cashup_cash_counts.map(c => ({
          denomination: c.denomination,
          total: c.total_amount
        })) || []
      };
    });
  }
}
