import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const RECEIPTS_DIR = path.join(process.cwd(), 'src/app/(authenticated)/receipts')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return sourceFiles(full)
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [full] : []
  })
}

const files = sourceFiles(RECEIPTS_DIR).map((file) => ({
  name: path.relative(RECEIPTS_DIR, file),
  text: readFileSync(file, 'utf8'),
}))

// The Receipts pages share one look: figures sit in the single-line stat strip, never in a
// 3, 4 or 5 wide grid, and chart heights come from _shared/chart-ui.ts.
describe('every Receipts page is in one style', () => {
  it('renders no StatGrid', () => {
    const offenders = files.filter((file) => /\bStatGrid\b/.test(file.text)).map((file) => file.name)
    expect(offenders).toEqual([])
  })

  it('takes chart heights from the shared constants, not inline classes', () => {
    const offenders = files
      .filter((file) => file.name !== path.join('_shared', 'chart-ui.ts'))
      .filter((file) => /heightClassName=["'{]\s*["'`]/.test(file.text) || /heightClassName="/.test(file.text))
      .map((file) => file.name)
    expect(offenders).toEqual([])
  })

  it('has no hard-coded colours', () => {
    // The Transactions list's value heat mixes the --color-info and --color-danger channels per row
    // (receipt-list-groups.ts); moving it to token classes is a separate change.
    const offenders = files.filter((file) => file.name !== path.join('_components', 'ui', 'receipt-list-groups.ts')).filter((file) => /#[0-9a-fA-F]{6}\b|rgba?\(|hsla?\(/.test(file.text)).map((file) => file.name)
    expect(offenders).toEqual([])
  })
})
