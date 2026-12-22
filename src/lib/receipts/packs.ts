/**
 * Accountant packs: the pure rules.
 *
 * Quarter arithmetic, what counts as a late change, the plain English line for each change and
 * CHANGES.csv. Nothing here reads or writes, so the pack dialog (client) and the pack service
 * (server) share one set of words and one set of rules.
 *
 * Values compared with the database function `receipt_pack_late_changes()` are always the raw
 * columns (status, category, reason, file ids), never labels, so a payment cannot reappear as a
 * late change because of how it was written down.
 */

import { shiftIsoDate } from '@/lib/dateUtils'
import { buildCsvBuffer, escapeCsvCell, formatCurrency, formatDateDdMmYyyy } from '@/lib/receipts/export/csv-helpers'
import { getLastCompletedQuarter } from '@/lib/receipts/export/default-period'

export type PackQuarter = { year: number; quarter: 1 | 2 | 3 | 4 }
export type PackRange = { startDate: string; endDate: string }
export type PackPeriod = { periodStart: string; periodEnd: string }

/** One row of `receipt_pack_late_changes()`: a payment whose accountant-visible state moved. */
export type LateChangeRow = {
  transaction_id: string
  transaction_date: string
  details: string | null
  amount: number | null
  status: string | null
  expense_category: string | null
  completed_reason: string | null
  file_ids: string[] | null
  previous_pack_id: string | null
  previous_status: string | null
  previous_expense_category: string | null
  previous_completed_reason: string | null
  previous_file_ids: string[] | null
  previous_file_names: string[] | null
  is_new: boolean
  is_removed: boolean
}

export type LateFlags = {
  isNew: boolean
  isRemoved: boolean
  receiptAdded: boolean
  receiptRemoved: boolean
  statusChanged: boolean
  categoryChanged: boolean
  reasonChanged: boolean
}

export type LateCounts = {
  /** Payments with at least one late change. */
  payments: number
  receiptsAdded: number
  receiptsRemoved: number
  statusChanged: number
  categoryChanged: number
  reasonChanged: number
  newPayments: number
  removedPayments: number
}

export const EMPTY_LATE_COUNTS: LateCounts = {
  payments: 0,
  receiptsAdded: 0,
  receiptsRemoved: 0,
  statusChanged: 0,
  categoryChanged: 0,
  reasonChanged: 0,
  newPayments: 0,
  removedPayments: 0,
}

/** How people say a status. "pending" reads Outstanding on a pack: the accountant is waiting. */
const PACK_STATUS_LABEL: Record<string, string> = {
  pending: 'Outstanding',
  completed: 'Completed',
  auto_completed: 'Auto completed',
  no_receipt_required: 'No receipt required',
  cant_find: "Can't find",
  removed: 'Deleted',
}

export function packStatusLabel(status: string | null | undefined): string {
  if (!status) return 'No status'
  return PACK_STATUS_LABEL[status] ?? status
}

// ---------------------------------------------------------------------------
// Quarters
// ---------------------------------------------------------------------------

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

export function quarterLabel(period: PackQuarter): string {
  return `Q${period.quarter} ${period.year}`
}

/** First and last day of a quarter, on ISO strings so no host time zone is involved. */
export function quarterRange(period: PackQuarter): PackRange {
  const startMonth = (period.quarter - 1) * 3 + 1
  const endMonth = startMonth + 2
  const lastDay = new Date(Date.UTC(period.year, endMonth, 0)).getUTCDate()
  return {
    startDate: `${period.year}-${pad(startMonth)}-01`,
    endDate: `${period.year}-${pad(endMonth)}-${pad(lastDay)}`,
  }
}

/** The quarter a calendar date falls in, or null when it is not a real date. */
export function quarterOfIsoDate(isoDate: string): PackQuarter | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate)
  if (!match) return null
  const month = Number(match[2])
  if (month < 1 || month > 12) return null
  return { year: Number(match[1]), quarter: (Math.floor((month - 1) / 3) + 1) as 1 | 2 | 3 | 4 }
}

/**
 * The next quarter to hand over: the one after the latest period already sent. With nothing sent
 * yet it is the last quarter that has finished.
 */
export function nextPackQuarter(sent: PackPeriod[], now: Date = new Date()): PackQuarter {
  if (sent.length === 0) return getLastCompletedQuarter(now)
  const latestEnd = sent.map((period) => period.periodEnd).sort().at(-1) as string
  const dayAfter = shiftIsoDate(latestEnd, 1)
  const quarter = dayAfter ? quarterOfIsoDate(dayAfter) : null
  return quarter ?? getLastCompletedQuarter(now)
}

/** True when a quarter shares any day with a period already sent. */
export function overlapsSentPeriod(range: PackRange, sent: PackPeriod[]): boolean {
  return sent.some((period) => period.periodStart <= range.endDate && period.periodEnd >= range.startDate)
}

// ---------------------------------------------------------------------------
// Late changes
// ---------------------------------------------------------------------------

function ids(value: string[] | null | undefined): string[] {
  return value ?? []
}

/** File ids on the payment now that the accountant did not have. */
export function newFileIds(row: LateChangeRow): string[] {
  const had = new Set(ids(row.previous_file_ids))
  return ids(row.file_ids).filter((id) => !had.has(id))
}

/** File ids the accountant had that the payment no longer has. */
export function lostFileIds(row: LateChangeRow): string[] {
  const has = new Set(ids(row.file_ids))
  return ids(row.previous_file_ids).filter((id) => !has.has(id))
}

export function classifyLateChange(row: LateChangeRow): LateFlags {
  if (row.is_removed) {
    return {
      isNew: false,
      isRemoved: true,
      receiptAdded: false,
      receiptRemoved: false,
      statusChanged: false,
      categoryChanged: false,
      reasonChanged: false,
    }
  }
  if (row.is_new) {
    return {
      isNew: true,
      isRemoved: false,
      receiptAdded: false,
      receiptRemoved: false,
      statusChanged: false,
      categoryChanged: false,
      reasonChanged: false,
    }
  }
  return {
    isNew: false,
    isRemoved: false,
    receiptAdded: newFileIds(row).length > 0,
    receiptRemoved: lostFileIds(row).length > 0,
    statusChanged: (row.status ?? null) !== (row.previous_status ?? null),
    categoryChanged: (row.expense_category ?? null) !== (row.previous_expense_category ?? null),
    reasonChanged: (row.completed_reason ?? null) !== (row.previous_completed_reason ?? null),
  }
}

export function countLateChanges(rows: LateChangeRow[]): LateCounts {
  const counts: LateCounts = { ...EMPTY_LATE_COUNTS, payments: rows.length }
  for (const row of rows) {
    const flags = classifyLateChange(row)
    if (flags.isNew) counts.newPayments += 1
    if (flags.isRemoved) counts.removedPayments += 1
    if (flags.receiptAdded) counts.receiptsAdded += 1
    if (flags.receiptRemoved) counts.receiptsRemoved += 1
    if (flags.statusChanged) counts.statusChanged += 1
    if (flags.categoryChanged) counts.categoryChanged += 1
    if (flags.reasonChanged) counts.reasonChanged += 1
  }
  return counts
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

/** "3 receipts added, 1 category changed, 1 receipt removed", or "none" when nothing moved. */
export function describeLateCounts(counts: LateCounts): string {
  const parts: string[] = []
  if (counts.receiptsAdded) parts.push(plural(counts.receiptsAdded, 'receipt added', 'receipts added'))
  if (counts.receiptsRemoved) parts.push(plural(counts.receiptsRemoved, 'receipt removed', 'receipts removed'))
  if (counts.statusChanged) parts.push(plural(counts.statusChanged, 'status changed', 'statuses changed'))
  if (counts.categoryChanged) parts.push(plural(counts.categoryChanged, 'category changed', 'categories changed'))
  if (counts.reasonChanged) parts.push(plural(counts.reasonChanged, 'reason changed', 'reasons changed'))
  if (counts.newPayments) parts.push(plural(counts.newPayments, 'new payment', 'new payments'))
  if (counts.removedPayments) parts.push(plural(counts.removedPayments, 'payment deleted', 'payments deleted'))
  return parts.length ? parts.join(', ') : 'none'
}

/** One plain English line for a late payment, as written to CHANGES.csv. */
export function describeChange(row: LateChangeRow): string {
  const flags = classifyLateChange(row)
  if (flags.isRemoved) return 'Payment deleted after it was sent'
  if (flags.isNew) return 'New payment, imported after the quarter was sent'

  const parts: string[] = []
  if (flags.receiptAdded) parts.push('Receipt added')
  if (flags.receiptRemoved) parts.push('Receipt removed')
  if (flags.statusChanged) {
    const before = packStatusLabel(row.previous_status)
    const now = packStatusLabel(row.status)
    // "Receipt added; was Outstanding" reads better than repeating the new status.
    parts.push(flags.receiptAdded || flags.receiptRemoved ? `was ${before}` : `Status changed from ${before} to ${now}`)
  }
  if (flags.categoryChanged) {
    const before = row.previous_expense_category || 'no category'
    const now = row.expense_category || 'no category'
    parts.push(`Category changed from ${before} to ${now}`)
  }
  if (flags.reasonChanged) {
    const before = row.previous_completed_reason ? `"${row.previous_completed_reason}"` : 'none'
    const now = row.completed_reason ? `"${row.completed_reason}"` : 'none'
    parts.push(`Reason changed from ${before} to ${now}`)
  }
  return parts.length ? parts.join('; ') : 'Changed'
}

function receiptsPhrase(count: number): string {
  return count === 0 ? 'no receipt' : plural(count, 'receipt', 'receipts')
}

function stateText(
  status: string | null,
  category: string | null,
  reason: string | null,
  fileCount: number
): string {
  const parts = [packStatusLabel(status), category || 'no category', receiptsPhrase(fileCount)]
  if (reason) parts.push(`reason: ${reason}`)
  return parts.join(', ')
}

/** What the accountant held for this payment. */
export function describeWhatAccountantHad(row: LateChangeRow): string {
  if (row.is_new) return 'Nothing: the payment was not in any pack'
  return stateText(
    row.previous_status,
    row.previous_expense_category,
    row.previous_completed_reason,
    ids(row.previous_file_ids).length
  )
}

/** What the payment looks like now. */
export function describeWhatItIsNow(row: LateChangeRow): string {
  if (row.is_removed) return 'Deleted'
  return stateText(row.status, row.expense_category, row.completed_reason, ids(row.file_ids).length)
}

export const CHANGES_CSV_HEADER = [
  'Date',
  'Payment',
  'Amount',
  'What the accountant had',
  'What it is now',
  'Change',
]

/** CHANGES.csv: one line per late payment. Free text is made safe to open in a spreadsheet. */
export function buildChangesCsv(rows: LateChangeRow[]): Buffer {
  const sorted = [...rows].sort(
    (a, b) => a.transaction_date.localeCompare(b.transaction_date) || a.transaction_id.localeCompare(b.transaction_id)
  )
  const lines = sorted.map((row) => [
    formatDateDdMmYyyy(row.transaction_date),
    escapeCsvCell(row.details ?? ''),
    typeof row.amount === 'number' ? formatCurrency(row.amount) : '',
    escapeCsvCell(describeWhatAccountantHad(row)),
    escapeCsvCell(describeWhatItIsNow(row)),
    escapeCsvCell(describeChange(row)),
  ])
  return buildCsvBuffer([CHANGES_CSV_HEADER, ...lines])
}
