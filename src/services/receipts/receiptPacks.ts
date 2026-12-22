/**
 * Accountant packs: what is read and written around the quarterly ZIP.
 *
 * Every pack downloaded is saved as a draft with a copy of what the accountant would see for each
 * payment. Marking it sent fixes the record; the next pack compares today with the latest sent
 * copy (`receipt_pack_late_changes()`) and adds only what is new or different as late additions.
 *
 * Uses the admin client: the pack tables are service role only, and every caller (server actions
 * and the export route) checks permissions first.
 */

import { fetchAllRows } from '@/lib/supabase/paged-read'
import { buildExportManifest, type ExportPayment, type ManifestFile } from '@/lib/receipts/export/manifest'
import {
  classifyLateChange,
  countLateChanges,
  describeChange,
  newFileIds,
  nextPackQuarter,
  overlapsSentPeriod,
  quarterLabel,
  quarterOfIsoDate,
  quarterRange,
  type LateChangeRow,
  type LateCounts,
  type PackPeriod,
  type PackQuarter,
  type PackRange,
} from '@/lib/receipts/packs'
import type { AdminClient } from './types'

export {
  buildChangesCsv,
  describeChange,
  describeLateCounts,
  nextPackQuarter,
  type LateChangeRow,
  type LateCounts,
} from '@/lib/receipts/packs'

export const LATE_FOLDER = 'Late additions'
const ITEM_CHUNK = 500
const ID_CHUNK = 100
const QUARTERS_OFFERED = 12

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The periods already handed over (sent packs, baselines included). */
export async function loadSentPeriods(supabase: AdminClient): Promise<PackPeriod[]> {
  const { data, error } = await supabase
    .from('receipt_packs')
    .select('period_start, period_end')
    .eq('status', 'sent')
  if (error) throw new Error(`Failed to read the sent packs: ${error.message}`)
  return ((data ?? []) as Array<{ period_start: string; period_end: string }>).map((row) => ({
    periodStart: row.period_start,
    periodEnd: row.period_end,
  }))
}

/** Every payment in a sent period that differs from what the accountant holds. Paged. */
export async function loadLateChanges(supabase: AdminClient): Promise<LateChangeRow[]> {
  return fetchAllRows<LateChangeRow>(
    (from, to) =>
      supabase
        .rpc('receipt_pack_late_changes')
        .order('transaction_id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{ data: LateChangeRow[] | null; error: { message: string } | null }>,
    { label: 'receipt pack late changes' }
  )
}

/** The late payments that carry files now, with those files, so they can be named and fetched. */
export async function loadLatePayments(
  supabase: AdminClient,
  rows: LateChangeRow[]
): Promise<Map<string, ExportPayment>> {
  const wanted = rows.filter((row) => !row.is_removed && (row.file_ids ?? []).length > 0).map((row) => row.transaction_id)
  const payments = new Map<string, ExportPayment>()
  for (let index = 0; index < wanted.length; index += ID_CHUNK) {
    const chunk = wanted.slice(index, index + ID_CHUNK)
    const { data, error } = await supabase.from('receipt_transactions').select('*, receipt_files(*)').in('id', chunk)
    if (error) throw new Error(`Failed to read the late payments: ${error.message}`)
    for (const payment of (data ?? []) as ExportPayment[]) payments.set(payment.id, payment)
  }
  return payments
}

/**
 * The files the accountant does not have yet, named for the `Late additions/` folder: each late
 * payment's current files whose id was not in the copy of what was sent.
 */
export function buildLateAdditionFiles(rows: LateChangeRow[], payments: Map<string, ExportPayment>): ManifestFile[] {
  const wanted = new Set<string>()
  for (const row of rows) {
    if (row.is_removed) continue
    for (const id of newFileIds(row)) wanted.add(id)
  }
  if (wanted.size === 0) return []

  const manifest = buildExportManifest(rows.map((row) => payments.get(row.transaction_id)).filter((p): p is ExportPayment => Boolean(p)))
  return manifest.files
    .filter((file) => wanted.has(file.fileId))
    .map((file) => ({ ...file, zipPath: `${LATE_FOLDER}/${file.zipPath.replace(/^receipts\//, '')}` }))
}

export type PackQuarterOption = {
  year: number
  quarter: 1 | 2 | 3 | 4
  label: string
  startDate: string
  endDate: string
  isNext: boolean
}

export type PackPlan = {
  quarter: PackQuarterOption
  paymentCount: number
  late: LateCounts
  /** Quarters with nothing sent yet, oldest first. */
  options: PackQuarterOption[]
}

function toOption(period: PackQuarter, next: PackQuarter): PackQuarterOption {
  const range = quarterRange(period)
  return {
    year: period.year,
    quarter: period.quarter,
    label: quarterLabel(period),
    startDate: range.startDate,
    endDate: range.endDate,
    isNext: period.year === next.year && period.quarter === next.quarter,
  }
}

/** The quarters that can still be handed over, ending with the quarter now under way. */
export function selectableQuarters(sent: PackPeriod[], next: PackQuarter, now: Date = new Date()): PackQuarterOption[] {
  const current = quarterOfIsoDate(now.toISOString().slice(0, 10)) ?? next
  const last = current.year * 4 + current.quarter
  const nextIndex = next.year * 4 + next.quarter
  const end = Math.max(last, nextIndex)
  const options: PackQuarterOption[] = []
  for (let index = end - QUARTERS_OFFERED + 1; index <= end; index += 1) {
    const year = Math.floor((index - 1) / 4)
    const quarter = (((index - 1) % 4) + 1) as 1 | 2 | 3 | 4
    const option = toOption({ year, quarter }, next)
    if (!overlapsSentPeriod(option, sent)) options.push(option)
  }
  return options
}

export async function countQuarterPayments(supabase: AdminClient, range: PackRange): Promise<number> {
  const { count, error } = await supabase
    .from('receipt_transactions')
    .select('id', { count: 'exact', head: true })
    .gte('transaction_date', range.startDate)
    .lte('transaction_date', range.endDate)
  if (error) throw new Error(`Failed to count the quarter's payments: ${error.message}`)
  return count ?? 0
}

/**
 * The next pack: the quarter after the latest sent one (or any other quarter with nothing sent),
 * how many payments it holds and what has changed in quarters already sent. Late changes are
 * always included, whichever quarter is chosen.
 */
export async function loadPackPlan(
  supabase: AdminClient,
  choice?: { year: number; quarter: number },
  now: Date = new Date()
): Promise<PackPlan> {
  const sent = await loadSentPeriods(supabase)
  const next = nextPackQuarter(sent, now)
  const options = selectableQuarters(sent, next, now)

  const chosen =
    (choice && options.find((option) => option.year === choice.year && option.quarter === choice.quarter)) ??
    options.find((option) => option.isNext) ??
    toOption(next, next)

  const [paymentCount, lateRows] = await Promise.all([countQuarterPayments(supabase, chosen), loadLateChanges(supabase)])
  return { quarter: chosen, paymentCount, late: countLateChanges(lateRows), options }
}

// ---------------------------------------------------------------------------
// Recording a draft
// ---------------------------------------------------------------------------

export type PackItemInsert = {
  pack_id: string
  transaction_id: string
  section: 'quarter' | 'late'
  transaction_date: string
  details: string | null
  amount: number | null
  status: string
  expense_category: string | null
  completed_reason: string | null
  file_ids: string[]
  file_names: string[]
  change_summary: string | null
}

type FileRef = { id: string; name: string }

/** Files as (id, name) pairs sorted by id, the order the database function compares in. */
function sortedFiles(files: FileRef[], missing: ReadonlySet<string>): { ids: string[]; names: string[] } {
  const kept = files.filter((file) => !missing.has(file.id)).sort((a, b) => a.id.localeCompare(b.id))
  return { ids: kept.map((file) => file.id), names: kept.map((file) => file.name) }
}

/** The amount the way the database function works it out, so the two copies agree. */
function paymentAmount(payment: ExportPayment): number {
  return payment.amount_total ?? (payment.amount_out ?? 0) - (payment.amount_in ?? 0)
}

/**
 * One item per payment in the quarter and one per late payment, from the SAME rows that built
 * the ZIP. Raw column values only (never labels), so the next comparison does not see a change
 * that is only a matter of wording. A file that could not be put in the ZIP is left out, so it
 * shows up again as a late addition next time instead of being lost.
 */
export function buildPackItems(
  packId: string,
  input: {
    payments: ExportPayment[]
    missingFileIds: ReadonlySet<string>
    lateRows: LateChangeRow[]
    latePayments: Map<string, ExportPayment>
  }
): PackItemInsert[] {
  const items: PackItemInsert[] = []
  const inQuarter = new Set<string>()

  for (const payment of input.payments) {
    inQuarter.add(payment.id)
    const files = sortedFiles(
      (payment.receipt_files ?? []).map((file) => ({ id: file.id, name: file.file_name })),
      input.missingFileIds
    )
    items.push({
      pack_id: packId,
      transaction_id: payment.id,
      section: 'quarter',
      transaction_date: payment.transaction_date,
      details: payment.details ?? null,
      amount: paymentAmount(payment),
      status: payment.status,
      expense_category: payment.expense_category ?? null,
      completed_reason: payment.completed_reason ?? null,
      file_ids: files.ids,
      file_names: files.names,
      change_summary: null,
    })
  }

  for (const row of input.lateRows) {
    if (inQuarter.has(row.transaction_id)) continue
    const flags = classifyLateChange(row)
    const names = new Map<string, string>(
      (input.latePayments.get(row.transaction_id)?.receipt_files ?? []).map((file) => [file.id, file.file_name])
    )
    const files = flags.isRemoved
      ? { ids: [] as string[], names: [] as string[] }
      : sortedFiles(
          (row.file_ids ?? []).map((id) => ({ id, name: names.get(id) ?? '' })),
          input.missingFileIds
        )
    items.push({
      pack_id: packId,
      transaction_id: row.transaction_id,
      section: 'late',
      transaction_date: row.transaction_date,
      details: row.details,
      amount: row.amount,
      status: flags.isRemoved ? 'removed' : (row.status ?? 'pending'),
      expense_category: flags.isRemoved ? null : row.expense_category,
      completed_reason: flags.isRemoved ? null : row.completed_reason,
      file_ids: files.ids,
      file_names: files.names,
      change_summary: describeChange(row),
    })
  }
  return items
}

export type RecordDraftInput = {
  quarter: PackQuarter
  payments: ExportPayment[]
  /** Ids of files that could not be put in the ZIP (quarter or late). */
  missingFileIds: ReadonlySet<string>
  lateRows: LateChangeRow[]
  latePayments: Map<string, ExportPayment>
  isFull: boolean
  userId: string | null
  now?: Date
}

/**
 * Saves the pack as a draft, replacing any earlier draft for the same quarter. Throws when it
 * cannot; a half-written draft is removed so it can never be marked sent.
 */
export async function recordDraftPack(supabase: AdminClient, input: RecordDraftInput): Promise<{ packId: string }> {
  const range = quarterRange(input.quarter)
  const label = quarterLabel(input.quarter)
  const now = (input.now ?? new Date()).toISOString()
  const lateRows = input.lateRows.filter((row) => !input.payments.some((payment) => payment.id === row.transaction_id))
  const counts = countLateChanges(lateRows)

  // Items go with their pack (on delete cascade).
  const cleared = await supabase
    .from('receipt_packs')
    .delete()
    .eq('status', 'draft')
    .eq('kind', 'pack')
    .eq('period_start', range.startDate)
    .eq('period_end', range.endDate)
  if (cleared.error) throw new Error(`Failed to clear the earlier draft: ${cleared.error.message}`)

  const inserted = await supabase
    .from('receipt_packs')
    .insert({
      kind: 'pack',
      status: 'draft',
      period_start: range.startDate,
      period_end: range.endDate,
      label,
      is_full: input.isFull,
      quarter_count: input.payments.length,
      late_count: lateRows.length,
      summary: { ...counts, files_missing: input.missingFileIds.size },
      created_by: input.userId,
      downloaded_at: now,
    })
    .select('id')
    .single()
  if (inserted.error || !inserted.data) {
    throw new Error(`Failed to save the draft pack: ${inserted.error?.message ?? 'no row returned'}`)
  }
  const packId = (inserted.data as { id: string }).id

  const items = buildPackItems(packId, { ...input, lateRows })
  for (let index = 0; index < items.length; index += ITEM_CHUNK) {
    const { error } = await supabase.from('receipt_pack_items').insert(items.slice(index, index + ITEM_CHUNK))
    if (error) {
      const { error: cleanupError } = await supabase.from('receipt_packs').delete().eq('id', packId)
      if (cleanupError) console.error('Failed to remove a half-written draft pack', packId, cleanupError)
      throw new Error(`Failed to save the draft pack's payments: ${error.message}`)
    }
  }
  return { packId }
}

// ---------------------------------------------------------------------------
// Marking sent
// ---------------------------------------------------------------------------

export type MarkSentResult =
  | { success: true; periodEnd: string; label: string }
  | { success: false; error: string }

/**
 * Fixes a draft as sent. Only a draft and only a full pack (one that held expenses, gaming
 * machine duty and the claim summary). One conditional update, so two people cannot both win.
 */
export async function markPackSent(supabase: AdminClient, packId: string, userId: string): Promise<MarkSentResult> {
  const { data: pack, error: readError } = await supabase
    .from('receipt_packs')
    .select('id, status, is_full, period_start, period_end, label')
    .eq('id', packId)
    .maybeSingle()
  if (readError) return { success: false, error: 'The pack could not be read. Please try again.' }
  if (!pack) return { success: false, error: 'That pack could not be found.' }

  const row = pack as { status: string; is_full: boolean; period_start: string; period_end: string; label: string }
  if (row.status === 'sent') return { success: false, error: 'That pack is already marked as sent.' }
  if (!row.is_full) {
    return { success: false, error: 'Only a full pack downloaded by a super admin can be marked as sent.' }
  }

  const sent = await supabase
    .from('receipt_packs')
    .select('label, period_start, period_end')
    .eq('status', 'sent')
    .lte('period_start', row.period_end)
    .gte('period_end', row.period_start)
  if (sent.error) return { success: false, error: 'The pack could not be checked. Please try again.' }
  if ((sent.data ?? []).length > 0) {
    return { success: false, error: 'Part of this period has already been sent in another pack.' }
  }

  const updated = await supabase
    .from('receipt_packs')
    .update({ status: 'sent', sent_at: new Date().toISOString(), sent_by: userId })
    .eq('id', packId)
    .eq('status', 'draft')
    .eq('is_full', true)
    .select('id, period_end, label')
    .maybeSingle()
  if (updated.error) {
    // The unique index on sent periods: someone else got there first.
    if ((updated.error as { code?: string }).code === '23505') {
      return { success: false, error: 'A pack for this period has already been marked as sent.' }
    }
    return { success: false, error: 'The pack could not be marked as sent. Please try again.' }
  }
  if (!updated.data) return { success: false, error: 'That pack is no longer a draft, so it was not changed.' }

  const done = updated.data as { period_end: string; label: string }
  return { success: true, periodEnd: done.period_end, label: done.label }
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

export type PackListItem = {
  id: string
  label: string
  kind: 'pack' | 'baseline'
  status: 'draft' | 'sent'
  isFull: boolean
  periodStart: string
  periodEnd: string
  quarterCount: number
  lateCount: number
  createdAt: string
  downloadedAt: string | null
  sentAt: string | null
  sentByName: string | null
}

async function resolveUserNames(supabase: AdminClient, userIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  if (userIds.length === 0) return names
  const { data, error } = await supabase.from('profiles').select('id, full_name').in('id', userIds)
  if (error) console.error('Failed to load names for the pack list', error)
  for (const profile of (data ?? []) as Array<{ id: string; full_name: string | null }>) {
    if (profile.full_name) names.set(profile.id, profile.full_name)
  }
  // No name on the profile: fall back to the sign-in email.
  for (const id of userIds.filter((candidate) => !names.has(candidate))) {
    try {
      const { data: user } = await supabase.auth.admin.getUserById(id)
      if (user?.user?.email) names.set(id, user.user.email)
    } catch (lookupError) {
      console.error('Failed to look up a pack sender', lookupError)
    }
  }
  return names
}

/** The most recent packs, newest first. Items are not loaded. */
export async function listPacks(supabase: AdminClient, limit = 20): Promise<PackListItem[]> {
  const { data, error } = await supabase
    .from('receipt_packs')
    .select(
      'id, label, kind, status, is_full, period_start, period_end, quarter_count, late_count, created_at, downloaded_at, sent_at, sent_by'
    )
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .limit(limit)
  if (error) throw new Error(`Failed to read the packs: ${error.message}`)

  const rows = (data ?? []) as Array<{
    id: string
    label: string
    kind: 'pack' | 'baseline'
    status: 'draft' | 'sent'
    is_full: boolean
    period_start: string
    period_end: string
    quarter_count: number
    late_count: number
    created_at: string
    downloaded_at: string | null
    sent_at: string | null
    sent_by: string | null
  }>
  const names = await resolveUserNames(
    supabase,
    [...new Set(rows.map((row) => row.sent_by).filter((id): id is string => Boolean(id)))]
  )
  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    kind: row.kind,
    status: row.status,
    isFull: row.is_full,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    quarterCount: row.quarter_count,
    lateCount: row.late_count,
    createdAt: row.created_at,
    downloadedAt: row.downloaded_at,
    sentAt: row.sent_at,
    sentByName: row.sent_by ? (names.get(row.sent_by) ?? null) : null,
  }))
}
