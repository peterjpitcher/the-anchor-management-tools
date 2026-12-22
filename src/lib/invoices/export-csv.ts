import { escapeCsvCell } from '@/lib/receipts/export/csv-helpers'

/**
 * One CSV cell: always quoted, with inner quotes doubled, and free text that a spreadsheet would
 * read as a formula (leading =, +, - or @) neutralised. Money and dates are passed as text too:
 * their leading minus is never a formula trigger once quoted and prefixed, so only text columns
 * go through the formula guard.
 */
export function csvCell(value: unknown, { text = false }: { text?: boolean } = {}): string {
  const raw = value === null || value === undefined ? '' : String(value)
  const safe = text ? escapeCsvCell(raw) : raw
  return `"${safe.replace(/"/g, '""')}"`
}
