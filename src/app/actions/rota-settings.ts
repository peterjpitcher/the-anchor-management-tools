'use server';

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { checkUserPermission } from '@/app/actions/rbac';
import { revalidatePath } from 'next/cache';
import { logAuditEvent } from '@/app/actions/audit';
import { isValidEmailAddress } from '@/lib/notifications/channel';
import { loadRotaSettings, MANAGER_EMAIL_SETTING_KEY, type RotaSettings } from '@/lib/rota/settings-loader';

export type { RotaSettings } from '@/lib/rota/settings-loader';

/**
 * A blank address is allowed: it clears the setting so the resolver falls back to
 * the environment variable. Anything else has to look like an address, because a
 * typo here silently sends every rota alert nowhere.
 */
function emailError(label: string, value: string): string | null {
  if (!value) return null;
  if (!isValidEmailAddress(value)) return `${label} is not a valid email address`;
  return null;
}

/**
 * Rota settings for the settings screen (and agents). Checked: the result carries
 * the manager and accountant email addresses. Server code that only needs the
 * holiday year or wage target reads `loadRotaSettings` from
 * `@/lib/rota/settings-loader` instead.
 */
export async function getRotaSettings(): Promise<RotaSettings> {
  const canManage = await checkUserPermission('settings', 'manage');
  if (!canManage) throw new Error('Insufficient permissions');
  return loadRotaSettings();
}

export async function updateRotaSettings(
  settings: Partial<RotaSettings>,
): Promise<{ success: true } | { success: false; error: string }> {
  const refusal = readOnlyRefusal('rota')
  if (refusal) return { success: false, error: refusal }
  const canManage = await checkUserPermission('settings', 'manage');
  if (!canManage) return { success: false, error: 'Permission denied' };
  const sessionClient = await createClient();
  const { data: { user } } = await sessionClient.auth.getUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const supabase = createAdminClient();

  const upserts: { key: string; value: Record<string, unknown>; description?: string }[] = [];

  if (settings.holidayYearStartMonth !== undefined) {
    upserts.push({ key: 'rota_holiday_year_start_month', value: { value: settings.holidayYearStartMonth } });
  }
  if (settings.holidayYearStartDay !== undefined) {
    upserts.push({ key: 'rota_holiday_year_start_day', value: { value: settings.holidayYearStartDay } });
  }
  if (settings.defaultHolidayDays !== undefined) {
    upserts.push({ key: 'rota_default_holiday_days', value: { value: settings.defaultHolidayDays } });
  }
  if (settings.managerEmail !== undefined) {
    const managerEmail = settings.managerEmail.trim();
    const managerEmailError = emailError('Rota manager alert email', managerEmail);
    if (managerEmailError) return { success: false, error: managerEmailError };
    upserts.push({ key: MANAGER_EMAIL_SETTING_KEY, value: { value: managerEmail } });
  }
  if (settings.accountantEmail !== undefined) {
    const accountantEmail = settings.accountantEmail.trim();
    const accountantEmailError = emailError('Payroll accountant email', accountantEmail);
    if (accountantEmailError) return { success: false, error: accountantEmailError };
    upserts.push({ key: 'payroll_accountant_email', value: { value: accountantEmail } });
  }
  if (settings.wageTargetPercent !== undefined) {
    upserts.push({ key: 'rota_wage_target_percent', value: { value: settings.wageTargetPercent } });
  }

  for (const row of upserts) {
    const { error } = await supabase
      .from('system_settings')
      .upsert({ key: row.key, value: row.value }, { onConflict: 'key' });
    if (error) return { success: false, error: error.message };
  }

  if (upserts.length > 0) {
    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'update',
      resource_type: 'rota_settings',
      operation_status: 'success',
      new_values: {
        changed_keys: upserts.map(row => row.key),
      },
    }).catch(() => {});
  }

  revalidatePath('/settings/rota');
  revalidatePath('/rota');
  return { success: true };
}
