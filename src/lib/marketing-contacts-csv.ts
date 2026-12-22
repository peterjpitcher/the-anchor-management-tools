import { escapeCsvCell } from '@/lib/receipts/export/csv-helpers'

/**
 * One cell of the business contacts export. Contact names, companies and job titles come from
 * imports and staff typing, so a value that a spreadsheet would run as a formula (leading
 * `=`, `+`, `-`, `@`, or one hidden behind a tab or line break) is neutralised first with the
 * same rule every other export uses, then quoted when it holds a comma, quote or line break.
 */
export function toContactsCsvValue(value: string | null): string {
  const text = escapeCsvCell(value ?? '')
  return /[",\n\r\t]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}
