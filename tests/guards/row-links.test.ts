import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * A table row whose click only navigates uses `TableRow href` (or `DataTable getRowHref`): the
 * row then opens from the keyboard, middle-click opens a new tab and Next prefetches it. A row
 * with `onClick={() => router.push(...)}` does none of that. This guard fails on a new one.
 */
const ROOT = path.join(__dirname, '..', '..')
const SRC = path.join(ROOT, 'src')

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) out.push(full)
  }
  return out
}

// `<TableRow` followed, before the tag closes, by an onClick that only calls router.push.
const NAV_ONLY_ROW = /<TableRow\b[^>]*?onClick=\{\s*\(\)\s*=>\s*router\.push\(/s
// The same on a DataTable.
const NAV_ONLY_DATATABLE_ROW = /onRowClick=\{\s*\(\w*\)\s*=>\s*router\.push\(/

// Rows that already carry a real link to the same place in their first cell, so the keyboard
// and middle-click work; the row click only widens the target. Owned by another team; move
// them to `href` when that section is next touched, then delete the entry.
const ALLOWED = new Set(['src/app/(authenticated)/employees/_components/EmployeesClient.tsx'])

describe('navigation-only table rows use real links', () => {
  it('has no TableRow or DataTable row whose click is only router.push', () => {
    const offenders = walk(SRC)
      .filter((file) => {
        const text = fs.readFileSync(file, 'utf8')
        return NAV_ONLY_ROW.test(text) || NAV_ONLY_DATATABLE_ROW.test(text)
      })
      .map((file) => path.relative(ROOT, file))
      .filter((file) => !ALLOWED.has(file))
    expect(offenders).toEqual([])
  })
})
