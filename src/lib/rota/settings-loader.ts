import 'server-only';

import { createAdminClient } from '@/lib/supabase/admin';

/**
 * Rota settings, read without a permission check.
 *
 * Server-only: staff portal pages, leave and payroll actions and the rota pages
 * need the holiday year and wage target whatever the caller's permissions, so
 * they read through here. The exported server action `getRotaSettings`
 * (`src/app/actions/rota-settings.ts`) wraps this with a settings permission
 * check, because it is callable from any browser and the result carries the
 * manager and accountant email addresses.
 */

/**
 * The key the shared resolver in `src/lib/rota/manager-email.ts` reads. The
 * settings screen writes it, every rota notification path reads it through that
 * resolver, so the two must never drift apart.
 */
export const MANAGER_EMAIL_SETTING_KEY = 'rota_manager_email';

export type RotaSettings = {
  holidayYearStartMonth: number; // 1–12
  holidayYearStartDay: number;   // 1–31
  defaultHolidayDays: number;
  managerEmail: string;
  accountantEmail: string;
  wageTargetPercent: number;
};

const DEFAULTS: RotaSettings = {
  // Deliberately 1 January, not the UK statutory 6 April: the owner's decision is
  // that the holiday year runs with the financial year. The live setting already
  // says 1 January, so this only matters when the setting is missing. Please do not
  // "correct" it back to 6 April.
  holidayYearStartMonth: 1,
  holidayYearStartDay: 1,
  defaultHolidayDays: 25,
  managerEmail: process.env.ROTA_MANAGER_EMAIL ?? '',
  accountantEmail: process.env.PAYROLL_ACCOUNTANT_EMAIL ?? '',
  wageTargetPercent: 25,
};

async function readSetting(
  supabase: ReturnType<typeof createAdminClient>,
  key: string,
): Promise<{ value: unknown } | null> {
  const { data } = await supabase
    .from('system_settings')
    .select('value')
    .eq('key', key)
    .single();
  return data ? (data.value as { value: unknown }) : null;
}

export async function loadRotaSettings(): Promise<RotaSettings> {
  const supabase = createAdminClient();

  const [month, day, days, manager, accountant, wageTarget] = await Promise.all([
    readSetting(supabase, 'rota_holiday_year_start_month'),
    readSetting(supabase, 'rota_holiday_year_start_day'),
    readSetting(supabase, 'rota_default_holiday_days'),
    readSetting(supabase, MANAGER_EMAIL_SETTING_KEY),
    readSetting(supabase, 'payroll_accountant_email'),
    readSetting(supabase, 'rota_wage_target_percent'),
  ]);

  return {
    holidayYearStartMonth: (month?.value as number) ?? DEFAULTS.holidayYearStartMonth,
    holidayYearStartDay:   (day?.value as number)   ?? DEFAULTS.holidayYearStartDay,
    defaultHolidayDays:    (days?.value as number)  ?? DEFAULTS.defaultHolidayDays,
    // DB value takes precedence; fall back to env vars
    managerEmail:    ((manager?.value as string) || DEFAULTS.managerEmail),
    accountantEmail: ((accountant?.value as string) || DEFAULTS.accountantEmail),
    wageTargetPercent: Number(wageTarget?.value ?? DEFAULTS.wageTargetPercent),
  };
}
