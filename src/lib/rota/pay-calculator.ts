import type { SupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';
import { differenceInYears, parseISO } from 'date-fns';

// The pure arithmetic lives in ./pay-math so that CLIENT components can import
// it without dragging in @/lib/supabase/server. Everything there is re-exported
// here, so existing server-side importers of this module are unchanged.
// New client-side callers should import '@/lib/rota/pay-math' directly.
export * from './pay-math';

/** The rate in force, or null when the employee is salaried or no rate can be determined. */
type HourlyRate = { rate: number; source: 'override' | 'age_band' };

/**
 * What getHourlyRate found. A read that failed is an error, never "no rate": a failed override
 * read used to fall through to the age-band rate, so the Pay tab showed the wrong rate as current.
 */
export type HourlyRateLookup =
  | { success: true; data: HourlyRate | null }
  | { success: false; error: string };

function rateReadFailed(what: string, error: { code?: string; message?: string }): HourlyRateLookup {
  console.error(`[getHourlyRate] Failed to read ${what}:`, { code: error.code, message: error.message });
  return { success: false, error: `The current hourly rate could not be worked out because the ${what} could not be loaded.` };
}

/**
 * Calculates the hourly rate for a given employee on a given shift date.
 *
 * Priority:
 * 1. Employee-specific override (employee_rate_overrides), latest effective_from <= shiftDate
 * 2. Age-band rate (pay_age_bands + pay_band_rates), band matched to employee age on shift date
 *
 * Returns data null if the employee is salaried, or if no rate can be determined.
 * Callers should surface null rates as data completeness warnings, and errors as errors.
 *
 * `client` is for system callers with no signed-in manager (a cron, or the automatic new starter
 * documents): they pass the service role client, because the rate tables are closed to anyone
 * else (20261103070932_employee_rate_overrides_rls.sql) and a session client would read "no rate".
 * Left out, it is the signed-in user's client, as before.
 */
export async function getHourlyRate(
  employeeId: string,
  shiftDate: string, // ISO date string e.g. "2026-03-01"
  client?: SupabaseClient,
): Promise<HourlyRateLookup> {
  const supabase = client ?? (await createClient());

  // maybeSingle throughout: most employees have no pay settings row and no override, and
  // .single() logged a 406 for every one of them.

  // 1. Check pay type
  const { data: paySettings, error: paySettingsError } = await supabase
    .from('employee_pay_settings')
    .select('pay_type')
    .eq('employee_id', employeeId)
    .maybeSingle();

  if (paySettingsError) return rateReadFailed('pay settings', paySettingsError);
  if (paySettings?.pay_type === 'salaried') return { success: true, data: null };

  // 2. Check for employee-specific override
  const { data: override, error: overrideError } = await supabase
    .from('employee_rate_overrides')
    .select('hourly_rate')
    .eq('employee_id', employeeId)
    .lte('effective_from', shiftDate)
    .order('effective_from', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (overrideError) return rateReadFailed('individual rate overrides', overrideError);
  if (override) {
    return { success: true, data: { rate: Number(override.hourly_rate), source: 'override' } };
  }

  // 3 to 5. The age-band rate
  return getAgeBandRate(employeeId, shiftDate, supabase);
}

/**
 * The age-band rate alone (steps 3 to 5 of getHourlyRate), for a caller that has already read the
 * employee's pay settings and rate overrides: the Pay tab reads those for display, then works out
 * the current rate from them with resolveHourlyRate, running this alongside rather than after.
 */
export async function getAgeBandRate(
  employeeId: string,
  shiftDate: string,
  client?: SupabaseClient,
): Promise<HourlyRateLookup> {
  const supabase = client ?? (await createClient());

  // 3. Determine age on shift date
  const { data: employee, error: employeeError } = await supabase
    .from('employees')
    .select('date_of_birth')
    .eq('employee_id', employeeId)
    .maybeSingle();

  if (employeeError) return rateReadFailed('date of birth', employeeError);
  if (!employee?.date_of_birth) return { success: true, data: null };

  const ageOnShiftDate = differenceInYears(parseISO(shiftDate), parseISO(employee.date_of_birth));

  // 4. Find matching age band
  const { data: bands, error: bandsError } = await supabase
    .from('pay_age_bands')
    .select('id, min_age, max_age')
    .eq('is_active', true);

  if (bandsError) return rateReadFailed('pay age bands', bandsError);

  const matchingBand = bands?.find(band =>
    ageOnShiftDate >= band.min_age &&
    (band.max_age === null || ageOnShiftDate <= band.max_age),
  );

  if (!matchingBand) return { success: true, data: null };

  // 5. Find latest effective rate for the band on or before shift date
  const { data: bandRate, error: bandRateError } = await supabase
    .from('pay_band_rates')
    .select('hourly_rate')
    .eq('band_id', matchingBand.id)
    .lte('effective_from', shiftDate)
    .order('effective_from', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (bandRateError) return rateReadFailed('pay band rates', bandRateError);
  if (!bandRate) return { success: true, data: null };

  return { success: true, data: { rate: Number(bandRate.hourly_rate), source: 'age_band' } };
}

/**
 * getHourlyRate's answer from rows already loaded: the pay type, every rate override (any order)
 * and the age-band lookup. Salaried has no rate; the latest override on or before the date wins;
 * otherwise the age-band rate. A failed age-band lookup is only an error when it is needed.
 */
export function resolveHourlyRate(input: {
  payType: 'hourly' | 'salaried' | null | undefined;
  overrides: ReadonlyArray<{ hourly_rate: number | string; effective_from: string }>;
  shiftDate: string;
  ageBand: HourlyRateLookup;
}): HourlyRateLookup {
  if (input.payType === 'salaried') return { success: true, data: null };

  let latest: { hourly_rate: number | string; effective_from: string } | null = null;
  for (const override of input.overrides) {
    if (override.effective_from <= input.shiftDate && (!latest || override.effective_from > latest.effective_from)) {
      latest = override;
    }
  }
  if (latest) return { success: true, data: { rate: Number(latest.hourly_rate), source: 'override' } };

  return input.ageBand;
}

export interface RateResolver {
  /** Resolve hourly rate for a specific date. Returns null if no rate found or employee is salaried. */
  resolve: (shiftDate: string) => { rate: number; source: 'override' | 'age_band' } | null;
  /** Whether the employee is salaried (no hourly rate applies) */
  isSalaried: boolean;
  /** Whether the employee has pay_type = 'hourly' (summary card should show) */
  isHourly: boolean;
}

/**
 * Pre-fetches all rate data for an employee and returns a resolver function
 * that can determine the hourly rate for any date without additional DB calls.
 *
 * Use this instead of calling getHourlyRate() in a loop.
 */
export async function getBatchHourlyRates(employeeId: string): Promise<RateResolver> {
  const supabase = await createClient();

  // Fetch employee-specific data and age bands in parallel
  // Note: pay_type default 'hourly' must match the same default in portal/shifts/page.tsx
  // maybeSingle: an employee with no pay settings row is normal, and .single() logged a 406.
  const [paySettingsRes, overridesRes, employeeRes, bandsRes] = await Promise.all([
    supabase
      .from('employee_pay_settings')
      .select('pay_type')
      .eq('employee_id', employeeId)
      .maybeSingle(),
    supabase
      .from('employee_rate_overrides')
      .select('hourly_rate, effective_from')
      .eq('employee_id', employeeId)
      .order('effective_from', { ascending: false }),
    supabase
      .from('employees')
      .select('date_of_birth')
      .eq('employee_id', employeeId)
      .maybeSingle(),
    supabase
      .from('pay_age_bands')
      .select('id, min_age, max_age')
      .eq('is_active', true),
  ]);

  const payType = paySettingsRes.data?.pay_type ?? 'hourly';
  const isSalaried = payType === 'salaried';
  const isHourly = payType === 'hourly';

  if (isSalaried) {
    return {
      resolve: () => null,
      isSalaried: true,
      isHourly: false,
    };
  }

  const overrides = overridesRes.data ?? [];
  const dob = employeeRes.data?.date_of_birth ?? null;
  const bands = bandsRes.data ?? [];

  // Fetch band rates only for active bands to avoid unbounded table scan
  const bandIds = bands.map(b => b.id);
  const bandRatesByBand: Map<string, Array<{ hourly_rate: number; effective_from: string }>> = new Map();
  if (bandIds.length > 0) {
    const { data: bandRatesData } = await supabase
      .from('pay_band_rates')
      .select('band_id, hourly_rate, effective_from')
      .in('band_id', bandIds)
      .order('effective_from', { ascending: false });

    // Group by band_id for unambiguous per-band lookup
    for (const r of bandRatesData ?? []) {
      const existing = bandRatesByBand.get(r.band_id);
      if (existing) {
        existing.push({ hourly_rate: Number(r.hourly_rate), effective_from: r.effective_from });
      } else {
        bandRatesByBand.set(r.band_id, [{ hourly_rate: Number(r.hourly_rate), effective_from: r.effective_from }]);
      }
    }
  }

  const resolve = (shiftDate: string): { rate: number; source: 'override' | 'age_band' } | null => {
    // 1. Check for employee-specific override
    const override = overrides.find(o => o.effective_from <= shiftDate);
    if (override) {
      return { rate: Number(override.hourly_rate), source: 'override' };
    }

    // 2. Determine age on shift date and find matching band
    if (!dob) return null;

    const ageOnShiftDate = differenceInYears(parseISO(shiftDate), parseISO(dob));

    const matchingBand = bands.find(band =>
      ageOnShiftDate >= band.min_age &&
      (band.max_age === null || ageOnShiftDate <= band.max_age),
    );

    if (!matchingBand) return null;

    // 3. Find latest effective rate for the band on or before shift date
    const rates = bandRatesByBand.get(matchingBand.id);
    if (!rates) return null;

    // Rates are already sorted by effective_from DESC, so first match is most recent
    const bandRate = rates.find(r => r.effective_from <= shiftDate);
    if (!bandRate) return null;

    return { rate: bandRate.hourly_rate, source: 'age_band' };
  };

  return { resolve, isSalaried, isHourly };
}
