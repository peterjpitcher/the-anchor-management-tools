'use server';

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getCurrentUser } from '@/lib/supabase/current-user';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkUserPermission } from '@/app/actions/rbac';
import { logAuditEvent } from '@/app/actions/audit';
import { isCurrentStaff } from '@/lib/employees/current-staff';
import {
  bumpEmployeeCalendarTokenVersion,
  bumpRotaFeedTokenVersion,
} from '@/lib/portal/calendar-token-versions';

type ResetResult = { success: true } | { success: false; error: string };

/**
 * Reset a staff portal calendar link, so the old address stops working (for example after it was
 * shared by mistake). With no employeeId it resets the caller's own link; a member of staff may
 * only reset their own. Resetting someone else's link needs employees edit. The person has to
 * subscribe again with the new address shown on My Shifts.
 */
export async function resetPortalCalendarLink(employeeId?: string): Promise<ResetResult> {
  const refusal = readOnlyRefusal('rota')
  if (refusal) return { success: false, error: refusal }
  const parsedId = z.string().uuid().optional().safeParse(employeeId);
  if (!parsedId.success) return { success: false, error: 'Employee not found' };

  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const { data: own, error: ownError } = await createAdminClient()
    .from('employees')
    .select('employee_id, status, employment_end_date')
    .eq('auth_user_id', user.id)
    .in('status', ['Active', 'Started Separation'])
    .maybeSingle();
  if (ownError) {
    console.error('[calendar-link] Failed to load the caller\'s employee record:', { code: ownError.code, message: ownError.message });
    return { success: false, error: 'Could not reset the calendar link. Please try again.' };
  }
  const ownEmployeeId = own && isCurrentStaff(own) ? own.employee_id : null;

  const targetId = parsedId.data ?? ownEmployeeId;
  if (!targetId) return { success: false, error: 'Your account is not linked to an active employee profile' };

  if (targetId !== ownEmployeeId && !(await checkUserPermission('employees', 'edit', user.id))) {
    return { success: false, error: 'Permission denied' };
  }

  const result = await bumpEmployeeCalendarTokenVersion(targetId);
  if ('error' in result) return { success: false, error: result.error };

  void logAuditEvent({
    user_id: user.id,
    operation_type: 'update',
    resource_type: 'employee',
    resource_id: targetId,
    operation_status: 'success',
    additional_info: { action: 'reset_portal_calendar_link', version: result.version },
  });

  revalidatePath('/portal/shifts');
  return { success: true };
}

/**
 * Reset the caller's own rota calendar feed link (Rota, More, Subscribe to Calendar), so the old
 * address stops working. Needs rota view, the same as the feed itself.
 */
export async function resetRotaFeedLink(): Promise<ResetResult> {
  const refusal = readOnlyRefusal('rota')
  if (refusal) return { success: false, error: refusal }
  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Unauthorized' };
  if (!(await checkUserPermission('rota', 'view', user.id))) return { success: false, error: 'Permission denied' };

  const result = await bumpRotaFeedTokenVersion(user.id);
  if ('error' in result) return { success: false, error: result.error };

  void logAuditEvent({
    user_id: user.id,
    operation_type: 'update',
    resource_type: 'rota_feed_link',
    resource_id: user.id,
    operation_status: 'success',
    additional_info: { action: 'reset_rota_feed_link', version: result.version },
  });

  revalidatePath('/rota');
  return { success: true };
}
