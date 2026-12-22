'use server'

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { checkUserPermission } from './rbac'
import { logAuditEvent } from './audit'
import { revalidatePath } from 'next/cache'
import { FinancialService, type PnlDashboardData } from '@/services/financials'
import { type PLTimeframe } from '@/types/database'
import { type PnlTimeframeKey } from '@/lib/pnl/constants'
import { getErrorMessage } from '@/lib/errors';
import { z } from 'zod'

export type { PnlDashboardData, PnlTimeframeKey }

export async function getPlDashboardData(): Promise<PnlDashboardData> {
  const canView = await checkUserPermission('receipts', 'view')
  if (!canView) throw new Error('Insufficient permissions')
  return await FinancialService.getPlDashboardData();
}

/** The screen sends one entry per metric; 200 is well above that and stops an oversized write. */
const MAX_SAVE_ENTRIES = 200

const saveEntriesSchema = z
  .array(
    z.object({
      metric: z.string().min(1).max(100),
      timeframe: z.enum(['1m', '3m', '12m']),
      value: z.number().finite().nullable(),
    })
  )
  .max(MAX_SAVE_ENTRIES, `At most ${MAX_SAVE_ENTRIES} values can be saved at once`)

type SaveEntry = { metric: string; timeframe: PLTimeframe; value: number | null }

function parseSavePayload(formData: FormData): SaveEntry[] {
  const raw = formData.get('data')
  if (typeof raw !== 'string') {
    throw new Error('Invalid payload')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('Invalid data format')
  }
  const result = saveEntriesSchema.safeParse(parsed)
  if (!result.success) {
    throw new Error(result.error.issues[0]?.message ?? 'Invalid payload structure')
  }
  return result.data
}

export async function savePlTargetsAction(formData: FormData) {
  const refusal = readOnlyRefusal('finance')
  if (refusal) return { error: refusal }
  const canManage = await checkUserPermission('receipts', 'manage')
  if (!canManage) return { error: 'Insufficient permissions' }
  try {
    const entries = parseSavePayload(formData)
    const changes = await FinancialService.savePlTargets(entries);
    revalidatePath('/receipts/pnl')
    await logAuditEvent({
      operation_type: 'update',
      resource_type: 'pl_targets',
      operation_status: 'success',
      old_values: Object.fromEntries(changes.map((change) => [`${change.metric}:${change.timeframe}`, change.old])),
      new_values: Object.fromEntries(changes.map((change) => [`${change.metric}:${change.timeframe}`, change.new])),
      additional_info: {
        entries_submitted: entries.length,
        values_changed: changes.length,
      },
    })
    return { success: true }
  } catch (error: unknown) {
    console.error('Failed to save P&L targets:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function savePlManualActualsAction(formData: FormData) {
  const refusal = readOnlyRefusal('finance')
  if (refusal) return { error: refusal }
  const canManage = await checkUserPermission('receipts', 'manage')
  if (!canManage) return { error: 'Insufficient permissions' }
  try {
    const entries = parseSavePayload(formData)
    const changes = await FinancialService.savePlManualActuals(entries);
    revalidatePath('/receipts/pnl')
    await logAuditEvent({
      operation_type: 'update',
      resource_type: 'pl_manual_actuals',
      operation_status: 'success',
      old_values: Object.fromEntries(changes.map((change) => [`${change.metric}:${change.timeframe}`, change.old])),
      new_values: Object.fromEntries(changes.map((change) => [`${change.metric}:${change.timeframe}`, change.new])),
      additional_info: {
        entries_submitted: entries.length,
        values_changed: changes.length,
      },
    })
    return { success: true }
  } catch (error: unknown) {
    console.error('Failed to save manual P&L inputs:', error)
    return { error: getErrorMessage(error) }
  }
}