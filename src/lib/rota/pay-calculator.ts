import type { SupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';
import { groupRateRows, resolveHourlyRateOn, type EmployeeRateInputs } from './pay-rate-resolver';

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

function rateReadFailed(what: string, error: { code?: string; message?: string }): { success: false; error: string } {
  console.error(`[getHourlyRate] Failed to read ${what}:`, { code: error.code, message: error.message });
  return { success: false, error: `The current hourly rate could not be worked out because the ${what} could not be loaded.` };
}

/**
 * Calculates the hourly rate for a given employee on a given shift date.
 *
 * The rate is the HIGHER of the employee's personal rate (employee_rate_overrides, latest
 * effective_from <= shiftDate) and their age-band rate on that date (pay_age_bands +
 * pay_band_rates), through the shared resolver in ./pay-rate-resolver.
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
  const loaded = await loadEmployeeRateInputs(supabase, employeeId);
  if (!loaded.success) return loaded;
  if (loaded.payType === 'salaried') return { success: true, data: null };
  return { success: true, data: strip(resolveHourlyRateOn(loaded.inputs, shiftDate)) };
}

function strip(rate: { rate: number; source: 'override' | 'age_band' } | null): HourlyRate | null {
  return rate ? { rate: rate.rate, source: rate.source } : null;
}

type LoadedRateInputs =
  | { success: true; payType: string; inputs: EmployeeRateInputs }
  | { success: false; error: string };

/**
 * Everything the shared rate rule needs for one employee, read in two round trips. A read that
 * fails is returned as an error, never as "no rate".
 */
async function loadEmployeeRateInputs(supabase: SupabaseClient, employeeId: string): Promise<LoadedRateInputs> {
  // maybeSingle: most employees have no pay settings row, and .single() logged a 406 for each.
  // Note: pay_type default 'hourly' must match the same default in portal/shifts/page.tsx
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

  if (paySettingsRes.error) return rateReadFailed('pay settings', paySettingsRes.error);
  const payType = (paySettingsRes.data?.pay_type as string | undefined) ?? 'hourly';
  const empty: EmployeeRateInputs = { overrides: [], dateOfBirth: null, bands: [], bandRates: new Map() };
  if (payType === 'salaried') return { success: true, payType, inputs: empty };
  if (overridesRes.error) return rateReadFailed('individual rate overrides', overridesRes.error);
  if (employeeRes.error) return rateReadFailed('date of birth', employeeRes.error);
  if (bandsRes.error) return rateReadFailed('pay age bands', bandsRes.error);

  const bands = bandsRes.data ?? [];
  let bandRates = new Map<string, Array<{ band_id: string; hourly_rate: number; effective_from: string }>>();
  // Band rates only for active bands, to avoid an unbounded table scan.
  if (bands.length > 0) {
    const { data: bandRatesData, error: bandRatesError } = await supabase
      .from('pay_band_rates')
      .select('band_id, hourly_rate, effective_from')
      .in('band_id', bands.map(b => b.id))
      .order('effective_from', { ascending: false });
    if (bandRatesError) return rateReadFailed('pay band rates', bandRatesError);
    bandRates = groupRateRows(bandRatesData ?? [], row => row.band_id);
  }

  return {
    success: true,
    payType,
    inputs: {
      overrides: overridesRes.data ?? [],
      dateOfBirth: employeeRes.data?.date_of_birth ?? null,
      bands,
      bandRates,
    },
  };
}

export interface RateResolver {
  /** Resolve hourly rate for a specific date. Returns null if no rate found or employee is salaried. */
  resolve: (shiftDate: string) => { rate: number; source: 'override' | 'age_band' } | null;
  /** Whether the employee is salaried (no hourly rate applies) */
  isSalaried: boolean;
  /** Whether the employee has pay_type = 'hourly' (summary card should show) */
  isHourly: boolean;
  /**
   * Set when the rate data could not be read. resolve() then returns null for every date, so the
   * caller must show this rather than pay figures of £0.
   */
  error: string | null;
}

/**
 * Pre-fetches all rate data for an employee and returns a resolver function
 * that can determine the hourly rate for any date without additional DB calls.
 * Same rule as getHourlyRate (the higher of personal and age-band rate).
 *
 * Use this instead of calling getHourlyRate() in a loop.
 */
export async function getBatchHourlyRates(employeeId: string, client?: SupabaseClient): Promise<RateResolver> {
  // The staff portal passes the service-role client: staff cannot read pay tables themselves, and
  // the portal has already resolved the employee id from the signed-in session.
  const supabase = client ?? await createClient();
  const loaded = await loadEmployeeRateInputs(supabase, employeeId);
  if (!loaded.success) {
    return { resolve: () => null, isSalaried: false, isHourly: false, error: loaded.error };
  }
  if (loaded.payType === 'salaried') {
    return { resolve: () => null, isSalaried: true, isHourly: false, error: null };
  }
  const { inputs } = loaded;
  return {
    resolve: (shiftDate: string) => strip(resolveHourlyRateOn(inputs, shiftDate)),
    isSalaried: false,
    isHourly: loaded.payType === 'hourly',
    error: null,
  };
}
