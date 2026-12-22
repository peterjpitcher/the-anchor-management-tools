'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { getMgdQuarter, getCurrentMgdQuarter } from '@/lib/mgd/quarterMapping'
import { countCollectionsInPeriod } from '@/lib/mgd/collectionCounts'
import { mgdCollectionWriteErrorMessage } from '@/lib/mgd/returnLock'
import { fetchAllRows, type PagedReadResult } from '@/lib/supabase/paged-read'
import { getTodayIsoDate, isValidIsoDate } from '@/lib/dateUtils'
import type { MgdYearlyTotals } from '@/types/cashing-up'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MgdCollection {
  id: string
  collection_date: string
  net_take: number
  mgd_amount: number
  vat_on_supplier: number
  notes: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface MgdReturn {
  id: string
  period_start: string
  period_end: string
  total_net_take: number
  total_mgd: number
  total_vat_on_supplier: number
  status: 'open' | 'submitted' | 'paid'
  submitted_at: string | null
  submitted_by: string | null
  date_paid: string | null
  machine_count: number
  created_at: string
  updated_at: string
  collection_count?: number
}

type ActionResult<T = undefined> = Promise<
  { success: true; data?: T } | { error: string }
>

// ---------------------------------------------------------------------------
// Insight Types
// ---------------------------------------------------------------------------

export type MgdGranularity = 'quarterly' | 'annually' | 'all'

interface MgdInsightBar {
  label: string
  periodStart: string
  netTake: number
  mgdAmount: number
  vatOnSupplier: number
}

interface MgdInsightTotals {
  totalNetTake: number
  totalMgd: number
  totalVatOnSupplier: number
}

export interface MgdInsightsData {
  /** Bars for the granularity asked for. */
  bars: MgdInsightBar[]
  totals: MgdInsightTotals
  /**
   * Bars for every granularity, worked out from the same single read, so the insights page can
   * switch period without reading the collections again.
   */
  barsByGranularity: Record<MgdGranularity, MgdInsightBar[]>
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function requireMgdViewPermission(): Promise<
  { userId: string } | { error: string }
> {
  const { user } = await getCurrentUser()
  if (!user) return { error: 'Not authenticated' }

  const allowed = await checkUserPermission('mgd', 'view', user.id)
  if (!allowed) return { error: 'Insufficient permissions' }

  return { userId: user.id }
}

async function requireMgdManagePermission(): Promise<
  { userId: string } | { error: string }
> {
  const { user } = await getCurrentUser()
  if (!user) return { error: 'Not authenticated' }

  const allowed = await checkUserPermission('mgd', 'manage', user.id)
  if (!allowed) return { error: 'Insufficient permissions' }

  return { userId: user.id }
}

// ---------------------------------------------------------------------------
// Validation Schemas
// ---------------------------------------------------------------------------

/** The largest value a numeric(10,2) column holds. */
const MAX_MONEY = 99_999_999.99
const MAX_NOTES_LENGTH = 2000

/** True when the number has no more than two decimal places (allowing for float noise). */
function hasAtMostTwoDecimals(value: number): boolean {
  return Math.abs(value * 100 - Math.round(value * 100)) < 1e-6
}

const moneySchema = (label: string) =>
  z
    .number({ required_error: `${label} is required`, invalid_type_error: `${label} must be a number` })
    .finite(`${label} must be a number`)
    .min(0, `${label} must be 0 or more`)
    .max(MAX_MONEY, `${label} is too large`)
    .refine(hasAtMostTwoDecimals, `${label} can have at most 2 decimal places`)

/** A real calendar date (YYYY-MM-DD) that is not after today in London. */
const pastOrTodayDateSchema = (label: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${label}: invalid date format`)
    .refine(isValidIsoDate, `${label}: not a real date`)
    .refine((value) => value <= getTodayIsoDate(), `${label} cannot be in the future`)

const collectionSchema = z.object({
  collection_date: pastOrTodayDateSchema('Collection date'),
  net_take: moneySchema('Net take'),
  vat_on_supplier: moneySchema('VAT on supplier'),
  notes: z
    .string()
    .max(MAX_NOTES_LENGTH, `Notes can be at most ${MAX_NOTES_LENGTH} characters`)
    .optional()
    .nullable(),
})

const updateCollectionSchema = collectionSchema.extend({
  id: z.string().uuid(),
})

const updateReturnStatusSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['open', 'submitted', 'paid']),
  date_paid: pastOrTodayDateSchema('Date paid').optional().nullable(),
  confirm_reopen_from_paid: z.boolean().optional(),
})

const updateMachineCountSchema = z.object({
  id: z.string().uuid(),
  machine_count: z
    .number()
    .int('Machine count must be a whole number')
    .min(0, 'Machine count must be 0 or more'),
})

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Fetch collections, optionally filtered by return period.
 */
export async function getCollections(
  periodStart?: string,
  periodEnd?: string
): ActionResult<MgdCollection[]> {
  const auth = await requireMgdViewPermission()
  if ('error' in auth) return { error: auth.error }

  const db = createAdminClient()
  // Read in pages: an unpaged select stops silently at 1,000 rows. `id` breaks ties between
  // collections on the same date so pages neither overlap nor skip. The query is rebuilt for each
  // page because a Supabase builder runs only once.
  try {
    const data = await fetchAllRows<MgdCollection>(
      (from, to) => {
        let query = db
          .from('mgd_collections')
          .select('id, collection_date, net_take, mgd_amount, vat_on_supplier, notes, created_by, created_at, updated_at')
          .order('collection_date', { ascending: false })
          .order('id', { ascending: false })

        if (periodStart && periodEnd) {
          // Filter collections by date range (no FK between tables)
          query = query
            .gte('collection_date', periodStart)
            .lte('collection_date', periodEnd)
        }

        return query.range(from, to) as unknown as PromiseLike<PagedReadResult<MgdCollection>>
      },
      { label: 'MGD collections' }
    )
    return { success: true, data }
  } catch (readError) {
    return { error: readError instanceof Error ? readError.message : 'Failed to load collections' }
  }
}

/**
 * Fetch all returns ordered by period_start DESC, with collection count.
 */
export async function getReturns(): ActionResult<MgdReturn[]> {
  const auth = await requireMgdViewPermission()
  if ('error' in auth) return { error: auth.error }

  const db = createAdminClient()
  const { data, error } = await db
    .from('mgd_returns')
    .select('*')
    .order('period_start', { ascending: false })

  if (error) return { error: error.message }

  // Count collections per return period using date ranges (no FK relationship).
  // One paged read of every collection date, counted in memory, instead of one
  // count query per return in series.
  let collectionDates: string[]
  try {
    const rows = await fetchAllRows<{ collection_date: string }>(
      (from, to) =>
        db
          .from('mgd_collections')
          .select('collection_date')
          .order('collection_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      { label: 'MGD collection dates' }
    )
    collectionDates = rows.map((row) => row.collection_date)
  } catch (readError) {
    return { error: readError instanceof Error ? readError.message : 'Failed to load collections' }
  }

  const returns: MgdReturn[] = []
  for (const r of data ?? []) {
    const count = countCollectionsInPeriod(collectionDates, {
      period_start: r.period_start as string,
      period_end: r.period_end as string,
    })

    returns.push({
      id: r.id as string,
      period_start: r.period_start as string,
      period_end: r.period_end as string,
      total_net_take: (r.total_net_take ?? 0) as number,
      total_mgd: (r.total_mgd ?? 0) as number,
      total_vat_on_supplier: (r.total_vat_on_supplier ?? 0) as number,
      status: r.status as MgdReturn['status'],
      submitted_at: r.submitted_at as string | null,
      submitted_by: r.submitted_by as string | null,
      date_paid: r.date_paid as string | null,
      machine_count: (r.machine_count ?? 1) as number,
      created_at: r.created_at as string,
      updated_at: r.updated_at as string,
      collection_count: count,
    })
  }

  return { success: true, data: returns }
}

/**
 * Fetch the return for the current MGD quarter.
 * If none exists yet, returns null — the trigger will auto-create it
 * when the first collection is inserted.
 */
export async function getCurrentReturn(): ActionResult<MgdReturn | null> {
  const auth = await requireMgdViewPermission()
  if ('error' in auth) return { error: auth.error }

  const { periodStart, periodEnd } = getCurrentMgdQuarter()
  const db = createAdminClient()

  const { data, error } = await db
    .from('mgd_returns')
    .select('*')
    .eq('period_start', periodStart)
    .eq('period_end', periodEnd)
    .maybeSingle()

  if (error) return { error: error.message }
  if (!data) return { success: true, data: null }

  // Count collections in this period using date range (no FK relationship)
  const { count } = await db
    .from('mgd_collections')
    .select('*', { count: 'exact', head: true })
    .gte('collection_date', periodStart)
    .lte('collection_date', periodEnd)

  return {
    success: true,
    data: {
      id: data.id as string,
      period_start: data.period_start as string,
      period_end: data.period_end as string,
      total_net_take: (data.total_net_take ?? 0) as number,
      total_mgd: (data.total_mgd ?? 0) as number,
      total_vat_on_supplier: (data.total_vat_on_supplier ?? 0) as number,
      status: data.status as MgdReturn['status'],
      submitted_at: data.submitted_at as string | null,
      submitted_by: data.submitted_by as string | null,
      date_paid: data.date_paid as string | null,
      machine_count: (data.machine_count ?? 1) as number,
      created_at: data.created_at as string,
      updated_at: data.updated_at as string,
      collection_count: count ?? 0,
    } as MgdReturn,
  }
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/**
 * Create a new MGD collection. Rejects if the return for the collection's
 * date period is 'submitted' or 'paid'.
 */
export async function createCollection(formData: {
  collection_date: string
  net_take: number
  vat_on_supplier: number
  notes?: string | null
}): ActionResult<MgdCollection> {
  const auth = await requireMgdManagePermission()
  if ('error' in auth) return { error: auth.error }

  const parsed = collectionSchema.safeParse(formData)
  if (!parsed.success) {
    return { error: parsed.error.errors.map((e) => e.message).join(', ') }
  }

  const { collection_date, net_take, vat_on_supplier, notes } = parsed.data

  // Determine the quarter for the collection date
  const [y, m, d] = collection_date.split('-').map(Number)
  const quarter = getMgdQuarter(new Date(y, m - 1, d))

  // Check if the return for this period is locked
  const db = createAdminClient()
  const { data: existingReturn } = await db
    .from('mgd_returns')
    .select('id, status')
    .eq('period_start', quarter.periodStart)
    .eq('period_end', quarter.periodEnd)
    .maybeSingle()

  if (existingReturn && (existingReturn.status === 'submitted' || existingReturn.status === 'paid')) {
    return {
      error: `Cannot add collections to a ${existingReturn.status} return. Reopen the return first.`,
    }
  }

  const { data, error } = await db
    .from('mgd_collections')
    .insert({
      collection_date,
      net_take,
      vat_on_supplier,
      notes: notes ?? null,
      created_by: auth.userId,
    })
    .select()
    .single()

  if (error) return { error: mgdCollectionWriteErrorMessage(error.message) }

  await logAuditEvent({
    user_id: auth.userId,
    operation_type: 'create',
    resource_type: 'mgd_collection',
    resource_id: data.id,
    operation_status: 'success',
    new_values: { collection_date, net_take, vat_on_supplier },
  })

  revalidatePath('/mgd')
  return { success: true, data: data as MgdCollection }
}

/**
 * Update an existing MGD collection.
 * Rejects if the return is 'submitted' or 'paid'.
 */
export async function updateCollection(formData: {
  id: string
  collection_date: string
  net_take: number
  vat_on_supplier: number
  notes?: string | null
}): ActionResult<MgdCollection> {
  const auth = await requireMgdManagePermission()
  if ('error' in auth) return { error: auth.error }

  const parsed = updateCollectionSchema.safeParse(formData)
  if (!parsed.success) {
    return { error: parsed.error.errors.map((e) => e.message).join(', ') }
  }

  const { id, collection_date, net_take, vat_on_supplier, notes } = parsed.data
  const db = createAdminClient()

  // Fetch current collection
  const { data: existing, error: fetchErr } = await db
    .from('mgd_collections')
    .select('*')
    .eq('id', id)
    .single()

  if (fetchErr || !existing) return { error: 'Collection not found' }

  // Check if the source period is locked
  const [ey, em] = (existing.collection_date as string).split('-').map(Number)
  const sourceQuarter = getMgdQuarter(new Date(ey, em - 1, 1))
  const { data: sourceReturn } = await db
    .from('mgd_returns')
    .select('id, status')
    .eq('period_start', sourceQuarter.periodStart)
    .eq('period_end', sourceQuarter.periodEnd)
    .maybeSingle()

  if (sourceReturn && (sourceReturn.status === 'submitted' || sourceReturn.status === 'paid')) {
    return {
      error: `Cannot edit collections in a ${sourceReturn.status} return. Reopen the return first.`,
    }
  }

  // Also check the target period (if date changed, collections move periods via trigger)
  const [y, m, d] = collection_date.split('-').map(Number)
  const targetQuarter = getMgdQuarter(new Date(y, m - 1, d))
  const { data: targetReturn } = await db
    .from('mgd_returns')
    .select('id, status')
    .eq('period_start', targetQuarter.periodStart)
    .eq('period_end', targetQuarter.periodEnd)
    .maybeSingle()

  if (targetReturn && (targetReturn.status === 'submitted' || targetReturn.status === 'paid')) {
    return {
      error: `Cannot move collection into a ${targetReturn.status} return period.`,
    }
  }

  const { data: updated, error: updateErr } = await db
    .from('mgd_collections')
    .update({
      collection_date,
      net_take,
      vat_on_supplier,
      notes: notes ?? null,
    })
    .eq('id', id)
    .select()
    .single()

  if (updateErr) return { error: mgdCollectionWriteErrorMessage(updateErr.message) }

  await logAuditEvent({
    user_id: auth.userId,
    operation_type: 'update',
    resource_type: 'mgd_collection',
    resource_id: id,
    operation_status: 'success',
    old_values: {
      collection_date: existing.collection_date,
      net_take: existing.net_take,
      vat_on_supplier: existing.vat_on_supplier,
    },
    new_values: { collection_date, net_take, vat_on_supplier },
  })

  revalidatePath('/mgd')
  return { success: true, data: updated as MgdCollection }
}

/**
 * Delete a collection. Rejects if return is submitted/paid.
 */
export async function deleteCollection(id: string): ActionResult {
  const auth = await requireMgdManagePermission()
  if ('error' in auth) return { error: auth.error }

  if (!id || !z.string().uuid().safeParse(id).success) {
    return { error: 'Invalid collection ID' }
  }

  const db = createAdminClient()

  const { data: existing, error: fetchErr } = await db
    .from('mgd_collections')
    .select('*')
    .eq('id', id)
    .single()

  if (fetchErr || !existing) return { error: 'Collection not found' }

  // Check if the period is locked
  const [dy, dm] = (existing.collection_date as string).split('-').map(Number)
  const delQuarter = getMgdQuarter(new Date(dy, dm - 1, 1))
  const { data: delReturn } = await db
    .from('mgd_returns')
    .select('id, status')
    .eq('period_start', delQuarter.periodStart)
    .eq('period_end', delQuarter.periodEnd)
    .maybeSingle()

  if (delReturn && (delReturn.status === 'submitted' || delReturn.status === 'paid')) {
    return {
      error: `Cannot delete collections from a ${delReturn.status} return. Reopen the return first.`,
    }
  }

  const { error: delErr } = await db
    .from('mgd_collections')
    .delete()
    .eq('id', id)

  if (delErr) return { error: mgdCollectionWriteErrorMessage(delErr.message) }

  await logAuditEvent({
    user_id: auth.userId,
    operation_type: 'delete',
    resource_type: 'mgd_collection',
    resource_id: id,
    operation_status: 'success',
    old_values: {
      collection_date: existing.collection_date,
      net_take: existing.net_take,
    },
  })

  revalidatePath('/mgd')
  return { success: true }
}

/**
 * Update return status with lifecycle enforcement:
 *   open -> submitted: set submitted_at, submitted_by
 *   submitted -> paid: set date_paid (required)
 *   submitted -> open: clear submitted_at/submitted_by (reopen for corrections)
 *   paid -> open: requires confirm_reopen_from_paid flag (destructive)
 */
export async function updateReturnStatus(formData: {
  id: string
  status: 'open' | 'submitted' | 'paid'
  date_paid?: string | null
  confirm_reopen_from_paid?: boolean
}): ActionResult<MgdReturn> {
  const auth = await requireMgdManagePermission()
  if ('error' in auth) return { error: auth.error }

  const parsed = updateReturnStatusSchema.safeParse(formData)
  if (!parsed.success) {
    return { error: parsed.error.errors.map((e) => e.message).join(', ') }
  }

  const { id, status: newStatus, date_paid, confirm_reopen_from_paid } = parsed.data
  const db = createAdminClient()

  const { data: existing, error: fetchErr } = await db
    .from('mgd_returns')
    .select('*')
    .eq('id', id)
    .single()

  if (fetchErr || !existing) return { error: 'Return not found' }

  const currentStatus = existing.status as string

  // Validate lifecycle transitions
  const validTransitions: Record<string, string[]> = {
    open: ['submitted'],
    submitted: ['paid', 'open'],
    paid: ['open'],
  }

  if (!validTransitions[currentStatus]?.includes(newStatus)) {
    return {
      error: `Cannot transition from '${currentStatus}' to '${newStatus}'.`,
    }
  }

  // paid -> open requires explicit confirmation
  if (currentStatus === 'paid' && newStatus === 'open' && !confirm_reopen_from_paid) {
    return {
      error: 'Reopening a paid return requires explicit confirmation.',
    }
  }

  // submitted -> paid requires date_paid
  if (currentStatus === 'submitted' && newStatus === 'paid' && !date_paid) {
    return { error: 'Date paid is required when marking a return as paid.' }
  }

  // Build the update payload
  const updatePayload: Record<string, unknown> = { status: newStatus }

  if (currentStatus === 'open' && newStatus === 'submitted') {
    updatePayload.submitted_at = new Date().toISOString()
    updatePayload.submitted_by = auth.userId
  }

  if (currentStatus === 'submitted' && newStatus === 'paid') {
    updatePayload.date_paid = date_paid
  }

  if (newStatus === 'open') {
    // Reopening — clear submission/payment metadata
    updatePayload.submitted_at = null
    updatePayload.submitted_by = null
    updatePayload.date_paid = null
  }

  const { data: updated, error: updateErr } = await db
    .from('mgd_returns')
    .update(updatePayload)
    .eq('id', id)
    .select()
    .single()

  if (updateErr) return { error: updateErr.message }

  await logAuditEvent({
    user_id: auth.userId,
    operation_type: 'update',
    resource_type: 'mgd_return',
    resource_id: id,
    operation_status: 'success',
    old_values: {
      status: currentStatus,
      submitted_at: existing.submitted_at,
      submitted_by: existing.submitted_by,
      date_paid: existing.date_paid,
    },
    new_values: {
      status: updated.status,
      submitted_at: updated.submitted_at,
      submitted_by: updated.submitted_by,
      date_paid: updated.date_paid,
    },
  })

  revalidatePath('/mgd')
  return { success: true, data: updated as MgdReturn }
}

/**
 * Set the number of dutiable machines available for play at the end of the
 * period (MGD7 Box 1). Editable only while the return is open — a submitted or
 * paid return must be reopened first, mirroring collection edit rules.
 */
export async function updateReturnMachineCount(formData: {
  id: string
  machine_count: number
}): ActionResult<MgdReturn> {
  const auth = await requireMgdManagePermission()
  if ('error' in auth) return { error: auth.error }

  const parsed = updateMachineCountSchema.safeParse(formData)
  if (!parsed.success) {
    return { error: parsed.error.errors.map((e) => e.message).join(', ') }
  }

  const { id, machine_count } = parsed.data
  const db = createAdminClient()

  const { data: existing, error: fetchErr } = await db
    .from('mgd_returns')
    .select('*')
    .eq('id', id)
    .single()

  if (fetchErr || !existing) return { error: 'Return not found' }

  if (existing.status === 'submitted' || existing.status === 'paid') {
    return {
      error: `Cannot change the machine count on a ${existing.status} return. Reopen the return first.`,
    }
  }

  const { data: updated, error: updateErr } = await db
    .from('mgd_returns')
    .update({ machine_count })
    .eq('id', id)
    .select()
    .single()

  if (updateErr) return { error: updateErr.message }

  await logAuditEvent({
    user_id: auth.userId,
    operation_type: 'update',
    resource_type: 'mgd_return',
    resource_id: id,
    operation_status: 'success',
    old_values: { machine_count: existing.machine_count },
    new_values: { machine_count },
  })

  revalidatePath('/mgd')
  return {
    success: true,
    data: {
      id: updated.id as string,
      period_start: updated.period_start as string,
      period_end: updated.period_end as string,
      total_net_take: (updated.total_net_take ?? 0) as number,
      total_mgd: (updated.total_mgd ?? 0) as number,
      total_vat_on_supplier: (updated.total_vat_on_supplier ?? 0) as number,
      status: updated.status as MgdReturn['status'],
      submitted_at: updated.submitted_at as string | null,
      submitted_by: updated.submitted_by as string | null,
      date_paid: updated.date_paid as string | null,
      machine_count: (updated.machine_count ?? 1) as number,
      created_at: updated.created_at as string,
      updated_at: updated.updated_at as string,
    } as MgdReturn,
  }
}

/**
 * Fetch MGD collection data aggregated by period for insights charts.
 */
export async function getMgdInsights(
  granularity: MgdGranularity = 'quarterly'
): ActionResult<MgdInsightsData> {
  const auth = await requireMgdViewPermission()
  if ('error' in auth) return { error: auth.error }

  const db = createAdminClient()
  // One paged read (an unpaged select stops silently at 1,000 rows); every granularity is
  // bucketed from it in memory.
  let rows: Array<{
    collection_date: string
    net_take: number | string | null
    mgd_amount: number | string | null
    vat_on_supplier: number | string | null
  }>
  try {
    rows = await fetchAllRows(
      (from, to) =>
        db
          .from('mgd_collections')
          .select('collection_date, net_take, mgd_amount, vat_on_supplier')
          .order('collection_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      { label: 'MGD insights collections' }
    )
  } catch {
    return { error: 'Failed to fetch MGD collections' }
  }

  const barsByGranularity: Record<MgdGranularity, MgdInsightBar[]> = {
    quarterly: bucketMgdCollections(rows, 'quarterly'),
    annually: bucketMgdCollections(rows, 'annually'),
    // 'all' shows quarterly bars, so it is the same list.
    all: [],
  }
  barsByGranularity.all = barsByGranularity.quarterly

  const totals: MgdInsightTotals = rows.reduce(
    (acc, row) => ({
      totalNetTake: acc.totalNetTake + Number(row.net_take ?? 0),
      totalMgd: acc.totalMgd + Number(row.mgd_amount ?? 0),
      totalVatOnSupplier: acc.totalVatOnSupplier + Number(row.vat_on_supplier ?? 0),
    }),
    { totalNetTake: 0, totalMgd: 0, totalVatOnSupplier: 0 }
  )

  return { success: true, data: { bars: barsByGranularity[granularity] ?? barsByGranularity.quarterly, totals, barsByGranularity } }
}

/** Groups collections into chart bars: MGD quarters, or calendar years for 'annually'. */
function bucketMgdCollections(
  rows: Array<{
    collection_date: string
    net_take: number | string | null
    mgd_amount: number | string | null
    vat_on_supplier: number | string | null
  }>,
  granularity: MgdGranularity
): MgdInsightBar[] {
  const buckets = new Map<string, MgdInsightBar>()

  for (const row of rows) {
    const [y, m, d] = String(row.collection_date).slice(0, 10).split('-').map(Number)
    let key: string
    let label: string
    let periodStart: string

    if (granularity === 'annually') {
      key = `${y}`
      label = `${y}`
      periodStart = `${y}-01-01`
    } else {
      const q = getMgdQuarter(new Date(y, m - 1, d))
      key = q.periodStart
      label = q.label
      periodStart = q.periodStart
    }

    const bucket = buckets.get(key) ?? { label, periodStart, netTake: 0, mgdAmount: 0, vatOnSupplier: 0 }
    bucket.netTake += Number(row.net_take ?? 0)
    bucket.mgdAmount += Number(row.mgd_amount ?? 0)
    bucket.vatOnSupplier += Number(row.vat_on_supplier ?? 0)
    buckets.set(key, bucket)
  }

  return Array.from(buckets.values()).sort((a, b) => a.periodStart.localeCompare(b.periodStart))
}

/**
 * Machine (MGD) net take and duty per calendar year, for the cash-up Insights "Year on year"
 * section. Read-only. Needs `mgd` view; without it the result is `{ visible: false }` (not an
 * error), so the caller hides machine figures instead of showing a failure.
 *
 * Each year has two windows: `fullYear` (1 January to 31 December) and `sameDates` (1 January to
 * `cutoffMmDd`, the same month and day in every year). `cutoffMmDd` is "MM-DD"; it is compared as
 * a string against the collection date, so 29 February needs no special case. Collections are
 * dated by the day the machine was emptied, not by when it was played. Duty is `mgd_amount`.
 * Years with no collections are omitted; the caller treats a missing year as zero.
 */
export async function getMgdYearlyTotals(
  cutoffMmDd: string
): Promise<
  | { success: true; visible: false }
  | { success: true; visible: true; data: MgdYearlyTotals[] }
  | { error: string }
> {
  const auth = await requireMgdViewPermission()
  if ('error' in auth) {
    // Signed out is a real failure; a signed-in user without `mgd` view simply has no machine figures.
    return auth.error === 'Insufficient permissions' ? { success: true, visible: false } : { error: auth.error }
  }

  if (!/^\d{2}-\d{2}$/.test(cutoffMmDd)) return { error: 'Invalid cut-off date' }

  const db = createAdminClient()
  let rows: Array<{ collection_date: string; net_take: number | string | null; mgd_amount: number | string | null }>
  try {
    rows = await fetchAllRows(
      (from, to) =>
        db
          .from('mgd_collections')
          .select('collection_date, net_take, mgd_amount')
          .order('collection_date', { ascending: true })
          .order('id')
          .range(from, to),
      { label: 'mgd yearly collections' }
    )
  } catch {
    return { error: 'Failed to fetch MGD collections' }
  }

  const byYear = new Map<number, MgdYearlyTotals>()
  for (const row of rows) {
    const date = String(row.collection_date).slice(0, 10)
    const year = Number(date.slice(0, 4))
    if (!Number.isFinite(year)) continue
    const entry = byYear.get(year) ?? {
      year,
      fullYear: { netTake: 0, duty: 0 },
      sameDates: { netTake: 0, duty: 0 },
    }
    const netTake = Number(row.net_take ?? 0)
    const duty = Number(row.mgd_amount ?? 0)
    entry.fullYear.netTake += netTake
    entry.fullYear.duty += duty
    if (date.slice(5) <= cutoffMmDd) {
      entry.sameDates.netTake += netTake
      entry.sameDates.duty += duty
    }
    byYear.set(year, entry)
  }

  const round = (value: number): number => Number(value.toFixed(2))
  const data = Array.from(byYear.values())
    .sort((a, b) => a.year - b.year)
    .map((entry) => ({
      year: entry.year,
      fullYear: { netTake: round(entry.fullYear.netTake), duty: round(entry.fullYear.duty) },
      sameDates: { netTake: round(entry.sameDates.netTake), duty: round(entry.sameDates.duty) },
    }))

  return { success: true, visible: true, data }
}
