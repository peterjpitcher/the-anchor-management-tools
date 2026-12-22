export const PAYROLL_PERIOD_FUTURE_MONTHS = 3;

export type PayrollMonth = {
  year: number;
  month: number;
};

export type PayrollMonthOption = {
  label: string;
  value: string;
};

function isoDate(d: Date): string {
  return d.toISOString().split('T')[0];
}

function monthIndex(period: PayrollMonth): number {
  return period.year * 12 + (period.month - 1);
}

export function addPayrollMonths(period: PayrollMonth, offset: number): PayrollMonth {
  const d = new Date(Date.UTC(period.year, period.month - 1 + offset, 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

export function getPayrollMonthForIsoDate(anchorDateIso: string): PayrollMonth {
  const [year, month, day] = anchorDateIso.split('-').map(Number);
  let periodYear = year;
  let periodMonth = month;

  if (day >= 25) {
    periodMonth += 1;
    if (periodMonth === 13) {
      periodMonth = 1;
      periodYear += 1;
    }
  }

  return { year: periodYear, month: periodMonth };
}

export function getDefaultPayrollPeriodDates(year: number, month: number): {
  period_start: string;
  period_end: string;
} {
  const end = new Date(Date.UTC(year, month - 1, 24));
  const start = new Date(Date.UTC(year, month - 2, 25));

  return {
    period_start: isoDate(start),
    period_end: isoDate(end),
  };
}

function shiftIsoDay(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

/**
 * The dates for a payroll month being created for the first time. Periods must join up with no
 * gap and no overlap, because a day between two periods vanishes from the staff portal and from
 * both months' pay. So a new month starts the day after the previous month ends, and ends the day
 * before the next month starts, when those months exist; the 25th-to-24th default fills in
 * whichever side has no neighbour. Returns null when the neighbours leave no room for a period
 * that ends after it starts (the table's rule), so the caller refuses rather than overlap.
 */
export function planNewPayrollPeriodDates(
  year: number,
  month: number,
  previous: { period_end: string } | null,
  next: { period_start: string } | null,
): { period_start: string; period_end: string } | null {
  const defaults = getDefaultPayrollPeriodDates(year, month);
  const period_start = previous ? shiftIsoDay(previous.period_end, 1) : defaults.period_start;
  let period_end = next ? shiftIsoDay(next.period_start, -1) : defaults.period_end;
  // With only a previous neighbour that ended late, the default end may fall before the start:
  // keep the month a month long instead.
  if (!next && period_end <= period_start) {
    const end = new Date(`${period_start}T00:00:00Z`);
    end.setUTCMonth(end.getUTCMonth() + 1);
    end.setUTCDate(end.getUTCDate() - 1);
    period_end = isoDate(end);
  }
  if (period_end <= period_start) return null;
  return { period_start, period_end };
}

function formatPayrollMonthLabel(year: number, month: number): string {
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function buildPayrollMonthOptions(
  currentPeriod: PayrollMonth,
  futureMonths: number = PAYROLL_PERIOD_FUTURE_MONTHS,
): PayrollMonthOption[] {
  const latestPeriod = addPayrollMonths(currentPeriod, futureMonths);
  const latestIndex = monthIndex(latestPeriod);
  const firstYear = currentPeriod.year - 1;
  const options: PayrollMonthOption[] = [];

  for (let year = latestPeriod.year; year >= firstYear; year--) {
    for (let month = 12; month >= 1; month--) {
      const period = { year, month };
      if (monthIndex(period) > latestIndex) continue;

      options.push({
        label: formatPayrollMonthLabel(year, month),
        value: `?year=${year}&month=${month}`,
      });
    }
  }

  return options;
}
