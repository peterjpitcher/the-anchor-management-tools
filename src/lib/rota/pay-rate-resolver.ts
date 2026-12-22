import { differenceInYears, parseISO } from 'date-fns';

/**
 * The one rule for which hourly rate an employee is paid on a date. Payroll
 * (getPayrollMonthData), the Pay tab and worker agreement (getHourlyRate), the staff portal
 * (getBatchHourlyRates) and the pay-change letters (signing/pay-change) all call it, so they
 * can never disagree.
 *
 * The rule (owner decision, December 2026): pay the HIGHER of the employee's personal rate and
 * the age-band rate in force on that date. A personal rate set above minimum wage used to win
 * for ever, so when the National Living Wage rose past it, or the employee had a birthday into
 * a higher band, payroll quietly paid below the legal minimum.
 */

export type PayRateSource = 'override' | 'age_band';

export type ResolvedHourlyRate = {
  rate: number;
  source: PayRateSource;
  /** Which row the rate came from, so a change of band or personal rate can be told apart. */
  sourceKey: string;
};

export type RateRow = { hourly_rate: number | string; effective_from: string };
export type AgeBandRow = { id: string; min_age: number; max_age: number | null };

export type EmployeeRateInputs = {
  /** This employee's personal rates, in any order. */
  overrides: readonly RateRow[];
  dateOfBirth: string | null;
  /** Active age bands. */
  bands: readonly AgeBandRow[];
  /** Each band's rates, in any order. */
  bandRates: ReadonlyMap<string, readonly RateRow[]>;
};

/** The row with the latest effective_from on or before the date, whatever order the rows are in. */
export function latestEffective<T extends { effective_from: string }>(rows: readonly T[], date: string): T | null {
  let best: T | null = null;
  for (const row of rows) {
    if (row.effective_from > date) continue;
    if (!best || row.effective_from > best.effective_from) best = row;
  }
  return best;
}

function toRate(value: number | string): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The age-band rate in force on the date, or null when there is no date of birth, band or rate. */
export function ageBandRateOn(
  inputs: Pick<EmployeeRateInputs, 'dateOfBirth' | 'bands' | 'bandRates'>,
  date: string,
): ResolvedHourlyRate | null {
  if (!inputs.dateOfBirth) return null;
  const age = differenceInYears(parseISO(date), parseISO(inputs.dateOfBirth));
  const band = inputs.bands.find(b => age >= b.min_age && (b.max_age === null || age <= b.max_age));
  if (!band) return null;
  const row = latestEffective(inputs.bandRates.get(band.id) ?? [], date);
  const rate = row ? toRate(row.hourly_rate) : null;
  if (rate == null) return null;
  return { rate, source: 'age_band', sourceKey: `band:${band.id}` };
}

/** The personal rate in force on the date, or null. */
export function overrideRateOn(overrides: readonly RateRow[], date: string): ResolvedHourlyRate | null {
  const row = latestEffective(overrides, date);
  const rate = row ? toRate(row.hourly_rate) : null;
  if (!row || rate == null) return null;
  return { rate, source: 'override', sourceKey: `override:${row.effective_from}` };
}

/** The higher of the two. A tie is reported as the personal rate. */
export function higherRate(
  override: ResolvedHourlyRate | null,
  band: ResolvedHourlyRate | null,
): ResolvedHourlyRate | null {
  if (!override) return band;
  if (!band) return override;
  return band.rate > override.rate ? band : override;
}

/**
 * The rate an hourly employee is paid on the date: the higher of their personal rate and their
 * age-band rate. Null when neither can be found. Salaried staff are the caller's check.
 */
export function resolveHourlyRateOn(inputs: EmployeeRateInputs, date: string): ResolvedHourlyRate | null {
  return higherRate(overrideRateOn(inputs.overrides, date), ageBandRateOn(inputs, date));
}

/** Groups rate rows by a key (employee_id or band_id), for building EmployeeRateInputs in bulk. */
export function groupRateRows<T extends RateRow>(
  rows: readonly T[],
  keyOf: (row: T) => string,
): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}
