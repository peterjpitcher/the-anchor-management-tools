'use server'

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getCurrentUser } from '@/lib/supabase/current-user';
import { PermissionService } from '@/services/permission';
import { checkUserPermission } from '@/app/actions/rbac';
import { getMgdYearlyTotals } from '@/app/actions/mgd';
import { getTodayIsoDate, isValidIsoDate } from '@/lib/dateUtils';
import { getDefaultSiteId } from '@/lib/cashing-up/default-site';
import { CashingUpService } from '@/services/cashing-up.service';
import { cashupDatabaseError } from '@/lib/cashing-up/database-error';
import { type CashupInsightsPeriod, type CashupStatus, type YearOnYearData, UpsertCashupSessionDTO } from '@/types/cashing-up';
import { parseUpsertCashupSession } from '@/lib/cashing-up/upsert-schema';
import { z } from 'zod';
import { revalidatePath, revalidateTag } from 'next/cache';
import { logAuditEvent } from '@/app/actions/audit';
import { AuditService } from '@/services/audit';
import { getErrorCode, getErrorMessage } from '@/lib/errors';
import { isMatchingCashupSubmissionRetry } from '@/lib/cashing-up/submission-retry';
import { cashupSalesGap, needsSalesGapNote, salesGapNoteMessage } from '@/lib/cashing-up/sales-gap';

const CASHUP_ALREADY_EXISTS_MESSAGE = 'A session for this site and date already exists.';
const CASHUP_ALREADY_EXISTS_HELP = 'A cash-up for this site and date already exists. Refresh the page to view it.';

function isCashupAlreadyExistsError(error: unknown): boolean {
  return getErrorCode(error) === 'P0001' && getErrorMessage(error) === CASHUP_ALREADY_EXISTS_MESSAGE;
}

type CashupSupabase = Awaited<ReturnType<typeof createClient>>;

/**
 * The status a save writes, worked out on the server (the screen's own status is never used):
 * - a new day, or an existing draft or submitted day, gets `intent` (a draft save, or a submit);
 * - an approved day needs `cashing_up` approve to change at all; a draft save keeps it approved,
 *   a submit sends it back to submitted;
 * - a locked or voided day is refused.
 */
async function resolveCashupSaveStatus(
  supabase: CashupSupabase,
  userId: string,
  existingId: string | undefined,
  intent: 'draft' | 'submitted',
): Promise<{ status: CashupStatus } | { error: string }> {
  if (!existingId) return { status: intent };

  const { data: existing, error } = await supabase
    .from('cashup_sessions')
    .select('status, voided_at')
    .eq('id', existingId)
    .maybeSingle();
  if (error) throw error;
  if (!existing) return { error: 'Session not found' };
  if (existing.voided_at) return { error: 'Voided sessions cannot be edited' };
  if (existing.status === 'locked') return { error: 'Locked sessions cannot be edited' };

  if (existing.status === 'approved') {
    const canApprove = await PermissionService.checkUserPermission('cashing_up', 'approve', userId);
    if (!canApprove) {
      return { error: 'This day is approved. Only someone who can approve cash-ups can change it.' };
    }
    return { status: intent === 'draft' ? 'approved' : 'submitted' };
  }

  return { status: intent };
}

const dailyTargetSchema = z.object({
  siteId: z.string().uuid('Choose a valid site'),
  date: z.string().refine(isValidIsoDate, 'The date must be a real date (YYYY-MM-DD)'),
  amount: z
    .number({ invalid_type_error: 'The target must be a number' })
    .finite('The target must be a number')
    .min(0, 'The target cannot be negative')
    .max(1_000_000, 'The target is too large')
    .transform((value) => Math.round(value * 100) / 100),
});

/**
 * Save a cash-up from the daily screen without submitting it. The status the screen sends is
 * ignored: a new day is saved as a draft, an existing draft or submitted day goes back to draft,
 * and an approved day stays approved, which only someone with `cashing_up` approve may do. A
 * locked or voided day cannot be saved. Needs `cashing_up` create (new day) or edit (existing).
 */
export async function upsertSessionAction(input: UpsertCashupSessionDTO, existingId?: string) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) {
    return { success: false, error: 'Unauthorized' };
  }

  const action = existingId ? 'edit' : 'create';
  const hasPermission = await PermissionService.checkUserPermission('cashing_up', action, user.id);
  if (!hasPermission) {
    return { success: false, error: 'Forbidden' };
  }

  const parsed = parseUpsertCashupSession(input);
  if (!parsed.success) return { success: false, error: parsed.error };
  const data = parsed.data;

  try {
    const resolved = await resolveCashupSaveStatus(supabase, user.id, existingId, 'draft');
    if ('error' in resolved) return { success: false, error: resolved.error };

    const result = await CashingUpService.upsertSession(supabase, { ...data, status: resolved.status }, user.id, existingId);
    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
    void logAuditEvent({
      operation_type: existingId ? 'update' : 'create',
      resource_type: 'cashup_session',
      resource_id: result?.id,
      operation_status: 'success',
      additional_info: { status: resolved.status },
    });
    return { success: true, data: result };
  } catch (error: unknown) {
    console.error('Upsert error:', error);
    return { success: false, error: getErrorMessage(error) };
  }
}

/**
 * Save and submit a cash-up for approval. Needs `cashing_up` create or edit, and submit. Changing a
 * day that is already approved also needs approve (it goes back to submitted); a locked or voided
 * day cannot be changed.
 */
export async function upsertAndSubmitSessionAction(input: UpsertCashupSessionDTO, existingId?: string) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) {
    return { success: false, error: 'Unauthorized' };
  }

  const action = existingId ? 'edit' : 'create';
  const [hasUpsertPermission, hasSubmitPermission] = await Promise.all([
    PermissionService.checkUserPermission('cashing_up', action, user.id),
    PermissionService.checkUserPermission('cashing_up', 'submit', user.id),
  ]);

  if (!hasUpsertPermission || !hasSubmitPermission) {
    return { success: false, error: 'Forbidden' };
  }

  const parsed = parseUpsertCashupSession(input);
  if (!parsed.success) return { success: false, error: parsed.error };
  const data = parsed.data;

  // A gap over £5 between till sales and takings needs the member of staff's own note (D33).
  const salesGap = cashupSalesGap(data);
  if (needsSalesGapNote(salesGap) && !data.gapNote?.trim()) {
    return { success: false, error: salesGapNoteMessage(salesGap as number) };
  }

  try {
    if (!existingId) {
      const existingSession = await CashingUpService.getSessionByDateAndSite(
        supabase,
        data.siteId,
        data.sessionDate
      );

      if (existingSession) {
        if (isMatchingCashupSubmissionRetry(existingSession, data, user.id)) {
          revalidatePath('/cashing-up');
          revalidateTag('dashboard', { expire: 0 });
          return { success: true, data: existingSession, recovered: true };
        }

        return { success: false, error: CASHUP_ALREADY_EXISTS_HELP };
      }
    }

    if (existingId) {
      const resolved = await resolveCashupSaveStatus(supabase, user.id, existingId, 'submitted');
      if ('error' in resolved) return { success: false, error: resolved.error };
    }

    const result = await CashingUpService.upsertSession(
      supabase,
      { ...data, status: 'submitted' },
      user.id,
      existingId
    );
    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
    void logAuditEvent({
      operation_type: 'submit',
      resource_type: 'cashup_session',
      resource_id: result.id,
      operation_status: 'success',
    });
    return { success: true, data: result };
  } catch (error: unknown) {
    if (!existingId && isCashupAlreadyExistsError(error)) {
      try {
        const existingSession = await CashingUpService.getSessionByDateAndSite(
          supabase,
          data.siteId,
          data.sessionDate
        );

        if (existingSession && isMatchingCashupSubmissionRetry(existingSession, data, user.id)) {
          revalidatePath('/cashing-up');
          revalidateTag('dashboard', { expire: 0 });
          return { success: true, data: existingSession, recovered: true };
        }
      } catch (lookupError: unknown) {
        console.error('Failed to recover duplicate cashup submission:', lookupError);
      }

      return { success: false, error: CASHUP_ALREADY_EXISTS_HELP };
    }

    console.error('Submit cashup error:', error);
    return { success: false, error: getErrorMessage(error) };
  }
}

export async function approveSessionAction(id: string) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) return { success: false, error: 'Unauthorized' };

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'approve', user.id);
  if (!hasPermission) return { success: false, error: 'Forbidden' };

  try {
    const result = await CashingUpService.approveSession(supabase, id, user.id);
    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
    void logAuditEvent({ operation_type: 'update', resource_type: 'cashup_session', operation_status: 'success' });
    return { success: true, data: result };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

export async function lockSessionAction(id: string) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) return { success: false, error: 'Unauthorized' };

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'lock', user.id);
  if (!hasPermission) return { success: false, error: 'Forbidden' };

  try {
    const result = await CashingUpService.lockSession(supabase, id, user.id);
    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
    void logAuditEvent({ operation_type: 'update', resource_type: 'cashup_session', operation_status: 'success' });
    return { success: true, data: result };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

export async function unlockSessionAction(id: string) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) return { success: false, error: 'Unauthorized' };

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'unlock', user.id);
  if (!hasPermission) return { success: false, error: 'Forbidden' };

  try {
    const result = await CashingUpService.unlockSession(supabase, id, user.id);
    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
    void logAuditEvent({ operation_type: 'update', resource_type: 'cashup_session', operation_status: 'success' });
    return { success: true, data: result };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

/**
 * Void a cash-up session: the record is kept for audit (greyed out in the UI)
 * but excluded from weekly totals. Requires cashing_up/manage; voiding an
 * approved session additionally requires approve, and a locked session unlock —
 * mirroring the approve/lock gating on those states.
 */
export async function voidCashupSession(
  { sessionId, reason }: { sessionId: string; reason: string }
): Promise<{ success?: boolean; error?: string }> {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) return { success: false, error: 'Unauthorized' };

  const hasManagePermission = await PermissionService.checkUserPermission('cashing_up', 'manage', user.id);
  if (!hasManagePermission) return { success: false, error: 'Forbidden' };

  const trimmedReason = reason?.trim();
  if (!trimmedReason) return { success: false, error: 'A reason is required to void a session' };

  try {
    const { data: session, error: fetchError } = await supabase
      .from('cashup_sessions')
      .select('id, status, voided_at')
      .eq('id', sessionId)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!session) return { success: false, error: 'Session not found' };
    if (session.voided_at) return { success: false, error: 'Session is already voided' };

    if (session.status === 'approved') {
      const canApprove = await PermissionService.checkUserPermission('cashing_up', 'approve', user.id);
      if (!canApprove) return { success: false, error: 'Approved sessions can only be voided by users with approve permission' };
    }
    if (session.status === 'locked') {
      const canUnlock = await PermissionService.checkUserPermission('cashing_up', 'unlock', user.id);
      if (!canUnlock) return { success: false, error: 'Locked sessions can only be voided by users with unlock permission' };
    }

    const { data: voidedRow, error: updateError } = await supabase
      .from('cashup_sessions')
      .update({
        voided_at: new Date().toISOString(),
        voided_by: user.id,
        void_reason: trimmedReason,
        updated_by_user_id: user.id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', sessionId)
      .is('voided_at', null)
      .select('id')
      .maybeSingle();

    if (updateError) throw cashupDatabaseError(updateError);
    if (!voidedRow) return { success: false, error: 'Session not found or already voided' };

    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
    void logAuditEvent({
      operation_type: 'void',
      resource_type: 'cashup_session',
      resource_id: sessionId,
      operation_status: 'success',
      additional_info: { reason: trimmedReason, previous_status: session.status },
    });
    return { success: true };
  } catch (error: unknown) {
    console.error('Void cashup error:', error);
    return { success: false, error: getErrorMessage(error) };
  }
}

/**
 * Take a day the till sent over by hand (A16): it becomes a normal draft the manager can edit,
 * submit and approve. The till's figures are kept on the row. Needs `cashing_up` `manage`, and
 * `approve` as well for an approved day (as voiding one does). The database function does the work
 * under a row lock and is granted to the service role only, so it is called with the admin client
 * after the checks here.
 */
export async function takeOverTillCashup(
  { sessionId, reason }: { sessionId: string; reason: string }
): Promise<{ success?: boolean; error?: string }> {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) return { success: false, error: 'Unauthorized' };

  const hasManagePermission = await PermissionService.checkUserPermission('cashing_up', 'manage', user.id);
  if (!hasManagePermission) return { success: false, error: 'Forbidden' };

  const trimmedReason = reason?.trim();
  if (!trimmedReason) return { success: false, error: 'Give a reason for taking this day over by hand.' };

  try {
    const { data: session, error: fetchError } = await supabase
      .from('cashup_sessions')
      .select('id, status, source, voided_at, till_reference')
      .eq('id', sessionId)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!session) return { success: false, error: 'Session not found' };
    if (session.source !== 'oj_epos') return { success: false, error: 'This day was not sent by the till.' };
    if (session.status === 'locked') return { success: false, error: 'Unlock this day first.' };

    if (session.status === 'approved') {
      const canApprove = await PermissionService.checkUserPermission('cashing_up', 'approve', user.id);
      if (!canApprove) {
        return { success: false, error: 'Approved days can only be taken over by users with approve permission' };
      }
    }

    // The database function writes the audit row (action, reason, previous status, whether it was
    // voided, the till reference) in the same transaction as the take-over, so a failed audit undoes
    // the take-over and a retry starts clean (LA18). These are the request details it adds.
    const requestContext = await AuditService.requestContext();
    await CashingUpService.takeOverTillSession(
      createAdminClient(),
      sessionId,
      user.id,
      trimmedReason,
      session.status,
      { user_email: user.email ?? null, ...requestContext },
    );

    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
    return { success: true };
  } catch (error: unknown) {
    console.error('Take over cashup error:', error);
    return { success: false, error: getErrorMessage(error) };
  }
}

export async function deleteSessionAction(id: string) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) return { success: false, error: 'Unauthorized' };

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'delete', user.id);
  if (!hasPermission) return { success: false, error: 'Forbidden' };

  try {
    const result = await CashingUpService.deleteSession(supabase, id);
    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
    void logAuditEvent({
      operation_type: 'delete',
      resource_type: 'cashup_session',
      resource_id: id,
      operation_status: 'success',
    });
    return { success: true, data: result };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

export async function getWeeklyDataAction(siteId: string, weekStartDate: string) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) return { success: false, error: 'Unauthorized' };

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'view', user.id);
  if (!hasPermission) return { success: false, error: 'Forbidden' };

  try {
    const data = await CashingUpService.getWeeklyData(supabase, siteId, weekStartDate);
    return { success: true, data };
  } catch (error: unknown) {
    return { success: false, error: getErrorMessage(error) };
  }
}

/**
 * Dashboard figures for a date range. `sites` is optional: pass the sites already read (id and
 * name) to save a re-read; they only label rows with a site name.
 */
export async function getDashboardDataAction(
  siteId?: string,
  fromDate?: string,
  toDate?: string,
  sites?: Array<{ id: string; name: string }>,
) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();

  if (!user) return { success: false, error: 'Unauthorized' };

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'view', user.id);
  if (!hasPermission) return { success: false, error: 'Forbidden' };

  try {
    const data = await CashingUpService.getDashboardData(supabase, siteId, fromDate, toDate, sites);
    return { success: true, data };
  } catch (error) {
    console.error('Error fetching dashboard data:', error);
    return { success: false, error: 'Failed to load dashboard data' };
  }
}

export async function getInsightsDataAction(siteId?: string, year?: number, period?: CashupInsightsPeriod) {
  try {
    const supabase = await createClient();
    const { user } = await getCurrentUser();

    if (!user) {
      return { success: false, error: 'Unauthorized' };
    }

    const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'view', user.id);
    if (!hasPermission) return { success: false, error: 'Forbidden' };

    // Default site if not provided
    let targetSiteId = siteId;
    if (!targetSiteId) {
      targetSiteId = (await getDefaultSiteId(supabase)) ?? undefined;
    }

    if (!targetSiteId) {
       return { success: false, error: 'No site found' };
    }

    const data = await CashingUpService.getInsightsData(supabase, targetSiteId, { year, period });
    return { success: true, data };
  } catch (error) {
    console.error('Error fetching insights data:', error);
    return { success: false, error: 'Failed to load insights data' };
  }
}

/**
 * Read-only. Year-on-year takings for the cash-up Insights page: for every calendar year from the
 * first cash-up to now, takings, the drinks / food / other split (inc. VAT), takings on days with no
 * split recorded ("unsplit"), cash-up day count and average daily takings, each for two windows:
 * `fullYear` and `sameDates` (1 January to the month and day of the latest cash-up, in every year).
 * Needs `cashing_up` view. Machine (MGD) net take and duty per year are added under `mgd` on each
 * year only when the caller also has `mgd` view; otherwise `mgdVisible` is false and no machine
 * figure is present at all. Not affected by the Insights period picker. Dates are London dates.
 */
export async function getYearOnYearAction(): Promise<{ success: true; data: YearOnYearData } | { success: false; error: string }> {
  try {
    const supabase = await createClient();
    const { user } = await getCurrentUser();

    if (!user) {
      return { success: false, error: 'Unauthorized' };
    }

    const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'view', user.id);
    if (!hasPermission) return { success: false, error: 'Forbidden' };

    const siteId = await getDefaultSiteId(supabase);
    if (!siteId) {
      return { success: false, error: 'No site found' };
    }

    const comparison = await CashingUpService.getYearlyComparison(supabase, siteId, getTodayIsoDate());

    // Machine figures are a separate permission. Check it here and never build them otherwise.
    const canViewMgd = comparison.lastSessionDate ? await checkUserPermission('mgd', 'view', user.id) : false;
    if (!canViewMgd) {
      return { success: true, data: { ...comparison, mgdVisible: false } };
    }

    const mgd = await getMgdYearlyTotals(comparison.lastSessionDate!.slice(5));
    if ('error' in mgd) {
      return { success: false, error: 'Failed to load year on year data' };
    }
    if (!mgd.visible) {
      return { success: true, data: { ...comparison, mgdVisible: false } };
    }

    const mgdByYear = new Map(mgd.data.map((entry) => [entry.year, entry]));
    const zero = { netTake: 0, duty: 0 };
    const years = comparison.years.map((year) => {
      const machine = mgdByYear.get(year.year);
      return {
        ...year,
        mgd: { fullYear: machine?.fullYear ?? zero, sameDates: machine?.sameDates ?? zero },
      };
    });
    return { success: true, data: { ...comparison, years, mgdVisible: true } };
  } catch (error) {
    console.error('Error fetching year on year data:', error);
    return { success: false, error: 'Failed to load year on year data' };
  }
}

export async function getDailyTargetAction(siteId: string, date: string) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'view', user.id);
  if (!hasPermission) return { success: false, error: 'Forbidden' };

  try {
    const target = await CashingUpService.getDailyTarget(supabase, siteId, date);
    return { success: true, data: target };
  } catch (error: unknown) {
    console.error('Error getting daily target:', error);
    return { success: false, error: getErrorMessage(error) };
  }
}

export async function setDailyTargetAction(siteId: string, date: string, amount: number) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'edit', user.id);
  if (!hasPermission) return { success: false, error: 'Insufficient permissions' };

  const parsed = dailyTargetSchema.safeParse({ siteId, date, amount });
  if (!parsed.success) return { success: false, error: parsed.error.errors[0]?.message ?? 'The target is not valid' };

  try {
    await CashingUpService.setDailyTarget(supabase, parsed.data.siteId, parsed.data.date, parsed.data.amount, user.id);
    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
    void logAuditEvent({
      operation_type: 'update',
      resource_type: 'cashup_target',
      operation_status: 'success',
      additional_info: { site_id: parsed.data.siteId, date: parsed.data.date, amount: parsed.data.amount },
    });
    return { success: true };
  } catch (error: unknown) {
    console.error('Error setting daily target:', error);
    return { success: false, error: getErrorMessage(error) };
  }
}

export async function getWeeklyProgressAction(siteId: string, date: string) {
  const supabase = await createClient();
  const { user } = await getCurrentUser();
  if (!user) return { success: false, error: 'Unauthorized' };

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'view', user.id);
  if (!hasPermission) return { success: false, error: 'Forbidden' };

  try {
    const data = await CashingUpService.getWeeklyProgress(supabase, siteId, date);
    return { success: true, data };
  } catch (error: unknown) {
    console.error('Error getting weekly progress:', error);
    return { success: false, error: getErrorMessage(error) };
  }
}
