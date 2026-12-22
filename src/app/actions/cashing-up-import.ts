'use server'

import { createClient } from '@/lib/supabase/server';
import { getErrorMessage } from '@/lib/errors';
import { CashingUpService } from '@/services/cashing-up.service';
import { PermissionService } from '@/services/permission';
import { UpsertCashupSessionDTO } from '@/types/cashing-up';
import { z } from 'zod';
import { revalidatePath, revalidateTag } from 'next/cache';
import { logAuditEvent } from '@/app/actions/audit';
import { parseImportDate } from '@/lib/cashing-up/import-parse';

/** Most rows one call takes; the import screen sends them in batches of 50. */
const MAX_IMPORT_ROWS_PER_CALL = 100;
/** Far above any real day's takings: a bigger figure is a typing slip. */
const MAX_IMPORT_AMOUNT = 10_000_000;

export interface ImportRow {
  date: string;
  siteName?: string;
  cashCounted?: number; // Mapped from 'Cash' or 'Actual Cash'
  cashExpected?: number; // Mapped from 'Expected Cash' (or the older 'Z Report Cash' header)
  card: number;
  stripe: number;
  notes?: string;
  cashCounts?: Record<number, number>; // Optional: Denomination value -> total amount
}

export interface ImportResult {
  success: boolean;
  summary: {
    total: number;
    succeeded: number;
    failed: number;
  };
  errors: string[];
}

const importAmount = (label: string) =>
  z.number({ invalid_type_error: `${label} must be a number` })
    .finite(`${label} must be a number`)
    .min(0, `${label} must be 0 or more`)
    .max(MAX_IMPORT_AMOUNT, `${label} is too large`)
    .transform((value) => Math.round(value * 100) / 100);

const importRowSchema = z.object({
  date: z.string().min(1, 'Date is required'),
  siteName: z.string().max(200).optional(),
  cashCounted: importAmount('Cash counted').optional(),
  cashExpected: importAmount('Cash expected').optional(),
  card: importAmount('Card'),
  stripe: importAmount('Stripe'),
  notes: z.string().max(10_000).optional(),
  cashCounts: z.record(z.string(), importAmount('Denomination totals')).optional(),
});

/**
 * Import past cash-ups from a spreadsheet (the import screen sends up to 100 rows a call). Needs
 * `cashing_up` create. Rows are imported as approved only when the caller also has approve;
 * otherwise as submitted, for an approver to check. A date that already has a cash-up is refused,
 * never overwritten. Dates are YYYY-MM-DD or the UK DD/MM/YYYY; anything else is refused.
 */
export async function importCashupHistoryAction(rows: ImportRow[]): Promise<ImportResult> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  
  if (!user) {
    return { success: false, summary: { total: 0, succeeded: 0, failed: 0 }, errors: ['Unauthorized'] };
  }

  const hasPermission = await PermissionService.checkUserPermission('cashing_up', 'create', user.id);
  if (!hasPermission) {
    return { success: false, summary: { total: 0, succeeded: 0, failed: 0 }, errors: ['Forbidden'] };
  }

  if (!Array.isArray(rows) || rows.length > MAX_IMPORT_ROWS_PER_CALL) {
    return {
      success: false,
      summary: { total: 0, succeeded: 0, failed: 0 },
      errors: [`Send at most ${MAX_IMPORT_ROWS_PER_CALL} rows at a time`],
    };
  }

  // Approved only for someone who could approve the days by hand; otherwise an approver checks them.
  const canApprove = await PermissionService.checkUserPermission('cashing_up', 'approve', user.id);
  const importStatus = canApprove ? 'approved' : 'submitted';

  // Fetch all sites for mapping; the oldest is the default, as on every cashing-up screen.
  const { data: sites, error: sitesError } = await supabase
    .from('sites')
    .select('id, name')
    .order('created_at', { ascending: true });
  if (sitesError || !sites || sites.length === 0) {
    return { success: false, summary: { total: 0, succeeded: 0, failed: 0 }, errors: ['Failed to fetch sites or no sites defined'] };
  }
  
  const defaultSite = sites[0];

  const results = {
    total: rows.length,
    succeeded: 0,
    failed: 0,
  };
  const errors: string[] = [];

  for (let i = 0; i < rows.length; i++) {
    const parsed = importRowSchema.safeParse(rows[i]);
    if (!parsed.success) {
      results.failed++;
      errors.push(`Row ${i + 1}: ${parsed.error.errors[0]?.message ?? 'Invalid row'}`);
      continue;
    }

    const row = parsed.data;
    
    try {
      // 1. Match Site
      let site = defaultSite;
      if (row.siteName && row.siteName.trim() !== '') {
         const found = sites.find(s => s.name.toLowerCase() === row.siteName!.toLowerCase().trim());
         if (found) {
           site = found;
         } else {
           throw new Error(`Site not found: "${row.siteName}"`);
         }
      }

      // 2. Validate Date: YYYY-MM-DD or UK DD/MM/YYYY only, never new Date()'s month-first guess.
      const isoDate = parseImportDate(row.date);
      if (!isoDate) {
        throw new Error(`Invalid date: "${row.date}". Use YYYY-MM-DD or DD/MM/YYYY.`);
      }

      // 3. Prepare DTO
      // Process denomination totals if available.
      const cashCounts: UpsertCashupSessionDTO['cashCounts'] = [];
      let calculatedCashTotal = 0;

      if (row.cashCounts) {
        for (const [denom, value] of Object.entries(row.cashCounts)) {
          const denomination = parseFloat(denom);
          const totalAmount = Number(value);
          if (!Number.isFinite(denomination) || denomination <= 0) {
            throw new Error(`Invalid denomination: "${denom}"`);
          }
          
          if (totalAmount > 0) {
            cashCounts.push({ denomination, totalAmount });
            calculatedCashTotal += totalAmount;
          }
        }
      }

      // Determine Cash Counted
      let finalCashCounted = row.cashCounted ?? 0;
      if (calculatedCashTotal > 0) {
        if (row.cashCounted !== undefined && Math.abs(row.cashCounted - calculatedCashTotal) > 0.01) {
          throw new Error(
            `Cash total ${row.cashCounted.toFixed(2)} does not match denomination total ${calculatedCashTotal.toFixed(2)}`
          );
        }
        finalCashCounted = calculatedCashTotal;
      }

      // Determine Cash Expected (the till's cashing up figure)
      // If not provided, assume 0 variance (equal to counted)
      const finalCashExpected = row.cashExpected !== undefined ? row.cashExpected : finalCashCounted;

      const dto: UpsertCashupSessionDTO = {
        siteId: site.id,
        sessionDate: isoDate,
        status: importStatus,
        notes: row.notes || 'Historic Import',
        paymentBreakdowns: [
          {
            paymentTypeCode: 'CASH',
            paymentTypeLabel: 'Cash',
            expectedAmount: finalCashExpected, 
            countedAmount: finalCashCounted,
          },
          {
            paymentTypeCode: 'CARD',
            paymentTypeLabel: 'Card',
            expectedAmount: row.card,
            countedAmount: row.card,
          },
          {
            paymentTypeCode: 'STRIPE',
            paymentTypeLabel: 'Stripe',
            expectedAmount: row.stripe,
            countedAmount: row.stripe,
          }
        ],
        cashCounts
      };

      // 4. Upsert
      await CashingUpService.upsertSession(supabase, dto, user.id);
      results.succeeded++;

    } catch (err: unknown) {
      results.failed++;
      errors.push(`Row ${i + 1} (${row.date}): ${err instanceof Error ? err.message : getErrorMessage(err)}`);
    }
  }

  if (results.succeeded > 0) {
    revalidatePath('/cashing-up');
    revalidateTag('dashboard', { expire: 0 });
  }
  void logAuditEvent({
    operation_type: 'import',
    resource_type: 'cashup_session',
    operation_status: results.failed === 0 ? 'success' : 'failure',
    additional_info: { ...results, status: importStatus },
  });

  return {
    success: true,
    summary: results,
    errors
  };
}
