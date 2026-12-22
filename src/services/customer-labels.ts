import { createAdminClient } from '@/lib/supabase/admin';
import { fetchAllRows } from '@/lib/supabase/paged-read';
import { logger } from '@/lib/logger';

type AdminClient = ReturnType<typeof createAdminClient>;

/**
 * A customer counts as "new" for 30 days after they are created. That is the
 * same window `apply_customer_labels_retroactively` uses when it adds the
 * label, expressed as `created_at >= CURRENT_DATE - INTERVAL '30 days'`. The
 * RPC only ever inserts, so without the sweep in expireNewCustomerLabels the
 * label stays on forever (514 of 631 assignments were stale when this was
 * written).
 */
const NEW_CUSTOMER_LABEL_NAME = 'New Customer';
const NEW_CUSTOMER_WINDOW_DAYS = 30;

/** Ids travel in the query string, so keep each delete batch small. */
const DELETE_CHUNK_SIZE = 100;

export type AppliedLabelSummary = {
  customer_id: string;
  applied_labels: string[];
};

export type ApplyLabelsResult = {
  /** Labels actually added by this run, grouped by customer */
  applied: AppliedLabelSummary[];
  /** "New Customer" assignments removed because the customer is no longer new */
  expiredNewCustomer: number;
  /**
   * True when rebuild_customer_category_stats failed. The labels were still applied, but
   * against the stats as they stood before this run, so callers must report it rather than
   * claim a clean run.
   */
  statsRebuildFailed: boolean;
};

function resolveRelation<T>(relation: T | T[] | null): T | null {
  if (!relation) return null;
  return Array.isArray(relation) ? relation[0] ?? null : relation;
}

/**
 * Midnight UTC, `days` ago, in milliseconds. Mirrors Postgres
 * `CURRENT_DATE - INTERVAL 'n days'` exactly (the database runs in UTC), so the
 * expiry sweep can never remove a label the RPC would immediately add back.
 */
function midnightUtcDaysAgoMs(days: number): number {
  const now = new Date();
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  cutoff.setUTCDate(cutoff.getUTCDate() - days);
  return cutoff.getTime();
}

export class CustomerLabelService {
  /**
   * Refreshes the category stats, applies the automatic labels, then expires
   * the "New Customer" label for anyone who has aged out of the window.
   *
   * `apply_customer_labels_retroactively` returns void, so the only way to
   * report what it did is to diff the assignments table around the call.
   */
  static async applyLabelsRetroactively(): Promise<ApplyLabelsResult> {
    const admin = createAdminClient();

    // The live function is rebuild_customer_category_stats. This used to call
    // backfill_customer_category_stats, which does not exist, so the step
    // silently failed and the labels were applied against stale stats.
    const { data: rebuiltCount, error: rebuildError } = await admin
      .rpc('rebuild_customer_category_stats');

    // Labels are still applied against the existing stats, but the failure is returned so the
    // caller can report it instead of claiming a clean run.
    const statsRebuildFailed = Boolean(rebuildError);
    if (rebuildError) {
      logger.error('Rebuilding customer category stats failed; applying labels against the previous stats', {
        error: new Error(rebuildError.message),
      });
    } else {
      logger.info('Rebuilt customer category stats', { metadata: { count: rebuiltCount ?? 0 } });
    }

    // Watermark read from the database clock (assigned_at defaults to now()),
    // so the diff below cannot be skewed by the app server's clock.
    const { data: latestBefore, error: watermarkError } = await admin
      .from('customer_label_assignments')
      .select('assigned_at')
      .order('assigned_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (watermarkError) throw watermarkError;

    const { error } = await admin.rpc('apply_customer_labels_retroactively');
    if (error) throw error;

    const applied = await CustomerLabelService.collectLabelsAppliedSince(
      admin,
      latestBefore?.assigned_at ?? null
    );
    const expiredNewCustomer = await CustomerLabelService.expireNewCustomerLabels(admin);

    return { applied, expiredNewCustomer, statsRebuildFailed };
  }

  /** Everything auto-assigned after `watermark`, grouped by customer. */
  private static async collectLabelsAppliedSince(
    admin: AdminClient,
    watermark: string | null
  ): Promise<AppliedLabelSummary[]> {
    type AssignmentRow = {
      customer_id: string;
      label: { name: string } | { name: string }[] | null;
    };

    const rows = await fetchAllRows<AssignmentRow>((from, to) => {
      // assigned_at alone is not a stable sort: one RPC call stamps every row it inserts with
      // the same now(), so id breaks the tie and pages neither overlap nor skip.
      const query = admin
        .from('customer_label_assignments')
        .select('customer_id, label:customer_labels(name)')
        .eq('auto_assigned', true)
        .order('assigned_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to);

      // No watermark means the table was empty before this run, so every row is new.
      return watermark ? query.gt('assigned_at', watermark) : query;
    }, { label: 'labels applied since watermark' });

    const appliedByCustomer = new Map<string, string[]>();
    for (const row of rows) {
      const name = resolveRelation(row.label)?.name;
      if (!name) continue;

      const existing = appliedByCustomer.get(row.customer_id);
      if (existing) {
        existing.push(name);
      } else {
        appliedByCustomer.set(row.customer_id, [name]);
      }
    }

    return Array.from(appliedByCustomer.entries()).map(([customer_id, applied_labels]) => ({
      customer_id,
      applied_labels
    }));
  }

  /** Drops the auto-applied "New Customer" label once the customer is no longer new. */
  private static async expireNewCustomerLabels(admin: AdminClient): Promise<number> {
    const { data: label, error: labelError } = await admin
      .from('customer_labels')
      .select('id')
      .eq('name', NEW_CUSTOMER_LABEL_NAME)
      .maybeSingle();

    if (labelError) throw labelError;
    if (!label) return 0;

    type AssignmentWithCustomer = {
      customer_id: string;
      customer: { created_at: string | null } | { created_at: string | null }[] | null;
    };

    const assignments = await fetchAllRows<AssignmentWithCustomer>((from, to) =>
      admin
        .from('customer_label_assignments')
        .select('customer_id, customer:customers!inner(created_at)')
        .eq('label_id', label.id)
        .eq('auto_assigned', true)
        .order('customer_id', { ascending: true })
        .range(from, to),
      { label: 'New Customer label assignments' }
    );

    const cutoffMs = midnightUtcDaysAgoMs(NEW_CUSTOMER_WINDOW_DAYS);
    const staleCustomerIds = Array.from(
      new Set(
        assignments
          .filter((row) => {
            const createdAt = resolveRelation(row.customer)?.created_at;
            const createdAtMs = createdAt ? Date.parse(createdAt) : Number.NaN;
            // An unreadable creation date does not prove the customer is stale,
            // so leave the label alone rather than guess.
            return Number.isFinite(createdAtMs) && createdAtMs < cutoffMs;
          })
          .map((row) => row.customer_id)
      )
    );

    if (staleCustomerIds.length === 0) return 0;

    let removed = 0;
    for (let i = 0; i < staleCustomerIds.length; i += DELETE_CHUNK_SIZE) {
      const chunk = staleCustomerIds.slice(i, i + DELETE_CHUNK_SIZE);
      const { data: deleted, error: deleteError } = await admin
        .from('customer_label_assignments')
        .delete()
        .eq('label_id', label.id)
        // Only ever undo what the automation did; a manually applied label stays.
        .eq('auto_assigned', true)
        .in('customer_id', chunk)
        .select('customer_id');

      if (deleteError) throw deleteError;
      removed += deleted?.length ?? 0;
    }

    return removed;
  }
}
