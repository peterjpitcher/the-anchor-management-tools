import { User as SupabaseUser } from '@supabase/supabase-js';

export type CashupStatus = 'draft' | 'submitted' | 'approved' | 'locked';
export type CashupSalesCategory = 'drinks_sales' | 'food_sales' | 'other_sales';
export type CashupInsightsPeriod = '30d' | '90d' | '180d' | '365d' | '12m';

/** What the till sent, kept once when a manager took the day over by hand (A16). */
export interface TillCashupSnapshot {
  taken_at_status: CashupStatus;
  notes: string | null;
  total_expected_amount: number;
  total_counted_amount: number;
  total_variance_amount: number;
  approved_by_user_id: string | null;
  voided_at: string | null;
  voided_by: string | null;
  void_reason: string | null;
  payment_breakdowns: Array<{
    payment_type_code: string;
    payment_type_label: string;
    expected_amount: number;
    counted_amount: number;
    variance_amount: number;
  }>;
  cash_counts: Array<{ denomination: number; quantity: number; total_amount: number }>;
  sales_breakdowns: Array<{ sales_category: CashupSalesCategory; amount: number }>;
}

export interface CashupSession {
  id: string;
  site_id: string;
  session_date: string; // YYYY-MM-DD
  status: CashupStatus;
  prepared_by_user_id: string;
  approved_by_user_id: string | null;
  total_expected_amount: number;
  total_counted_amount: number;
  total_variance_amount: number;
  notes: string | null;
  voided_at?: string | null;
  voided_by?: string | null;
  void_reason?: string | null;
  /** Who wrote the cash-up: 'manual' (the daily screen or an import) or 'oj_epos' (the till, read-only here). */
  source?: 'manual' | 'oj_epos';
  till_reference?: string | null;
  till_close_no?: number | null;
  till_closed_by_employee_id?: string | null;
  /** Cash in the counted drawer that is not this session's takings, in pounds. */
  till_float_amount?: number | null;
  /** The till's discretionary service charge for the day, in pounds, kept apart from sales. */
  till_service_charge_amount?: number | null;
  /** Set when a manager took a till-sent day over by hand (A16): when, who, why, and what the till sent. */
  till_taken_over_at?: string | null;
  till_taken_over_by?: string | null;
  till_takeover_reason?: string | null;
  till_snapshot?: TillCashupSnapshot | null;
  /**
   * On a day taken over by hand (LA18): true when the drawer count includes the till float, which is
   * taken off to give the cash figure; false when the count is cash only. Null on every other day.
   */
  till_count_includes_float?: boolean | null;
  created_at: string;
  created_by_user_id: string;
  updated_at: string;
  updated_by_user_id: string;
  cashup_payment_breakdowns: CashupPaymentBreakdown[]; // Added
  cashup_cash_counts: CashupCashCount[]; // Added
  cashup_sales_breakdowns: CashupSalesBreakdown[];
}

interface CashupPaymentBreakdown {
  id: string;
  cashup_session_id: string;
  payment_type_code: string;
  payment_type_label: string;
  expected_amount: number;
  counted_amount: number;
  variance_amount: number;
}

interface CashupCashCount {
  id: string;
  cashup_session_id: string;
  denomination: number;
  quantity: number;
  total_amount: number;
}

interface CashupSalesBreakdown {
  id: string;
  cashup_session_id: string;
  sales_category: CashupSalesCategory;
  amount: number;
  created_at?: string;
  updated_at?: string;
}

interface CashupWeeklyView {
  site_id: string;
  week_start_date: string;
  session_date: string;
  status: CashupStatus;
  total_expected_amount: number;
  total_counted_amount: number;
  total_variance_amount: number;
  cash_counted_amount?: number;
  card_counted_amount?: number;
  stripe_counted_amount?: number;
  non_cash_counted_amount?: number;
}

// DTOs for API/Actions

export interface UpsertCashupSessionDTO {
  siteId: string;
  sessionDate: string;
  status?: CashupStatus;
  notes?: string | null;
  paymentBreakdowns: {
    paymentTypeCode: string;
    paymentTypeLabel: string;
    expectedAmount: number;
    countedAmount: number;
  }[];
  cashCounts: {
    denomination: number;
    totalAmount: number;
  }[];
  salesBreakdowns?: {
    salesCategory: CashupSalesCategory;
    amount: number;
  }[];
  /**
   * The note the member of staff wrote themselves, without the auto-detected events added to
   * `notes`. Read only to check that a gap over £5 between till sales and takings is explained
   * at submit (BK-119, D33); it is saved as part of `notes`, not on its own.
   */
  gapNote?: string | null;
  /**
   * Only for a day taken over from the till (LA18): whether the denominations include the till float.
   * The server works the cash figure out from this and the row's float; the screen's own cash figure
   * is not used for such a day. Left out, the choice stored on the row stands.
   */
  cashCountIncludesFloat?: boolean;
}

interface CashupDashboardStats {
  totalTakings: number;
  totalTarget: number;
  averageDailyTakings: number;
  totalVariance: number;
  highVarianceDays: number;
  daysWithSubmittedSessions: number;
  expectedDays: number;
}

export interface CashupDashboardData {
  kpis: CashupDashboardStats;
  charts: {
    dailyTakings: { date: string; siteId: string; totalTakings: number; target: number }[];
    dailyVariance: { date: string; totalVariance: number }[];
    paymentMix: { paymentTypeCode: string; amount: number }[];
    topSitesByVariance: { siteId: string; siteName: string; totalVariance: number }[];
  };
  tables: {
    variance: {
      siteId: string;
      siteName: string;
      sessionDate: string;
      totalTakings: number;
      variance: number;
      variancePercent: number;
      status: CashupStatus;
      notes: string | null;
      cashTotal: number;
      cardTotal: number;
      stripeTotal: number;
      dailyTarget: number;
      accruedTarget: number;
      accruedTakings: number;
      targetPerformancePercent: number | null;
    }[];
    compliance: {
      siteId: string;
      siteName: string;
      expectedDays: number;
      submittedDays: number;
      approvedDays: number;
    }[];
  };
}

export interface CashupInsightsData {
  dayOfWeek: {
    dayName: string;
    avgTakings: number;
    avgVariance: number;
  }[];
  paymentMix: {
    label: string;
    value: number;
    percentage: number;
    color: string;
  }[];
  salesMix: {
    label: string;
    value: number;
    percentage: number;
    color: string;
  }[];
  salesMixMonthly: {
    monthStart: string;
    monthLabel: string;
    drinksSales: number;
    foodSales: number;
    otherSales: number;
    totalSales: number;
    drinksPercentage: number;
    foodPercentage: number;
    otherPercentage: number;
  }[];
  monthlyGrowth: {
    monthLabel: string;
    totalTakings: number;
    targetTakings?: number;
    previousYearTakings?: number;
  }[];
}

/** One calendar year's figures for one comparison window (the whole year, or 1 January to a cut-off date). All amounts are inc. VAT. */
export interface YearlyComparisonWindow {
  /** Sum of `total_counted_amount` over non-voided cash-ups in the window. */
  takings: number;
  /** Sums of the sales split rows in the window. Rows can be negative (refunds). */
  drinks: number;
  food: number;
  other: number;
  /** Takings on days that have no sales split rows at all (before September 2020, or a day nobody split). */
  unsplit: number;
  /** Number of non-voided cash-up days in the window with takings (closed days are left out). */
  sessionDays: number;
  /** `takings / sessionDays`, 0 when there are no days. */
  avgDaily: number;
  /** First and last calendar dates the window covers (yyyy-mm-dd), whether or not a cash-up exists on them. */
  periodStart: string;
  periodEnd: string;
}

export interface YearlyComparisonYear {
  year: number;
  fullYear: YearlyComparisonWindow;
  /** 1 January to the same month and day in every year, taken from the latest cash-up date. */
  sameDates: YearlyComparisonWindow;
}

export interface YearlyComparison {
  years: YearlyComparisonYear[];
  /** The latest non-voided cash-up date (yyyy-mm-dd), or null when there are none. */
  lastSessionDate: string | null;
  /** The London calendar year of "today". */
  currentYear: number;
}

/** Machine (MGD) figures for one window: what the machines took after prizes, and the duty on it. */
export interface MgdYearlyWindow {
  netTake: number;
  duty: number;
}

export interface MgdYearlyTotals {
  year: number;
  fullYear: MgdYearlyWindow;
  sameDates: MgdYearlyWindow;
}

/** A year of the year-on-year view. `mgd` is present only when the viewer may see machine figures. */
export interface YearOnYearYear extends YearlyComparisonYear {
  mgd?: { fullYear: MgdYearlyWindow; sameDates: MgdYearlyWindow };
}

export interface YearOnYearData {
  years: YearOnYearYear[];
  lastSessionDate: string | null;
  currentYear: number;
  /** True only when the viewer has `mgd` view; when false no machine figure is present anywhere in `years`. */
  mgdVisible: boolean;
}
