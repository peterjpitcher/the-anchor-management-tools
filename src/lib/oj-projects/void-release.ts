import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * The monthly billing run locks the rows it bills with billing_run_id only: the
 * rows get their invoice_id when the invoice is sent. So a cron-made draft that
 * is voided before it is sent has no rows linked by invoice_id, and a void that
 * looks only at invoice_id leaves them locked and the run still pointing at the
 * void invoice (whose next retry would email it).
 *
 * These helpers cover that shape: they find the billing runs that hold the
 * invoice and work on the rows those runs still have locked.
 */
async function loadRunIdsHoldingInvoice(admin: SupabaseClient, invoiceId: string) {
  const { data, error } = await admin
    .from('oj_billing_runs')
    .select('id')
    .eq('invoice_id', invoiceId)
    .limit(50)
  if (error) return { error: error.message || 'Failed to load OJ billing runs for invoice' }
  return { runIds: (data || []).map((row: { id: string }) => String(row.id)) }
}

/** How many OJ rows are still locked by a billing run that holds this invoice. */
export async function countOjRowsHeldByRunsForInvoice(
  admin: SupabaseClient,
  invoiceId: string
): Promise<{ count: number } | { error: string }> {
  const runs = await loadRunIdsHoldingInvoice(admin, invoiceId)
  if ('error' in runs) return { error: runs.error as string }
  if (runs.runIds.length === 0) return { count: 0 }

  const [entries, instances] = await Promise.all([
    admin
      .from('oj_entries')
      .select('id', { count: 'exact', head: true })
      .in('billing_run_id', runs.runIds)
      .eq('status', 'billing_pending'),
    admin
      .from('oj_recurring_charge_instances')
      .select('id', { count: 'exact', head: true })
      .in('billing_run_id', runs.runIds)
      .eq('status', 'billing_pending'),
  ])
  if (entries.error) return { error: entries.error.message || 'Failed to check linked OJ Projects entries' }
  if (instances.error) return { error: instances.error.message || 'Failed to check linked OJ Projects recurring charges' }
  return { count: (entries.count ?? 0) + (instances.count ?? 0) }
}

/**
 * After an invoice is voided: puts the rows its billing runs still hold back in
 * the unbilled queue and clears the runs' link to the void invoice, so no run
 * ever emails it.
 */
export async function releaseOjRowsHeldByRunsForVoidedInvoice(
  admin: SupabaseClient,
  invoiceId: string
): Promise<{ success: true } | { error: string }> {
  const runs = await loadRunIdsHoldingInvoice(admin, invoiceId)
  if ('error' in runs) return { error: runs.error as string }
  if (runs.runIds.length === 0) return { success: true }

  const nowIso = new Date().toISOString()
  const patch = {
    status: 'unbilled',
    billing_run_id: null,
    invoice_id: null,
    billed_at: null,
    paid_at: null,
    updated_at: nowIso,
  }

  for (const table of ['oj_entries', 'oj_recurring_charge_instances'] as const) {
    const { error } = await admin
      .from(table)
      .update(patch)
      .in('billing_run_id', runs.runIds)
      .eq('status', 'billing_pending')
    if (error) return { error: error.message || `Failed to release ${table} rows after invoice void` }
  }

  const { error: runError } = await admin
    .from('oj_billing_runs')
    .update({
      invoice_id: null,
      error_message: 'Its invoice was voided; the items were released to be billed again',
      updated_at: nowIso,
    })
    .in('id', runs.runIds)
    .eq('invoice_id', invoiceId)
  if (runError) return { error: runError.message || 'Failed to unlink OJ billing runs from the voided invoice' }

  return { success: true }
}
