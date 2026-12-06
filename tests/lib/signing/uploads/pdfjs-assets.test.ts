// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The viewer self-hosts what pdf.js fetches at run time, because the CSP allows no other origin
 * and a mismatched worker is refused by react-pdf. The copies in public/pdfjs/ must therefore be
 * the files that ship with the exact pdfjs-dist version pinned in package.json.
 */
const ROOT = process.cwd()
const PINNED = '5.4.296'
const FOLDERS = ['cmaps', 'standard_fonts'] as const

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

describe('pdf.js self-hosted assets', () => {
  it('uses the pinned pdfjs-dist and react-pdf versions exactly', () => {
    const installed = JSON.parse(readFileSync(join(ROOT, 'node_modules/pdfjs-dist/package.json'), 'utf8')) as { version: string }
    expect(installed.version).toBe(PINNED)
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    expect(manifest.dependencies['pdfjs-dist']).toBe(PINNED)
    expect(manifest.dependencies['react-pdf']).toBe('10.4.1')
    expect(manifest.dependencies['@pdf-lib/fontkit']).toBe('1.1.1')
  })

  it.each(FOLDERS)('serves %s from public/pdfjs/ with the same files as the installed library', (folder) => {
    const source = join(ROOT, 'node_modules/pdfjs-dist', folder)
    const copy = join(ROOT, 'public/pdfjs', folder)
    const expected = readdirSync(source).sort()
    expect(expected.length).toBeGreaterThan(0)
    expect(readdirSync(copy).sort()).toEqual(expected)
    for (const name of expected) {
      expect(sha(join(copy, name)), `${folder}/${name} differs from pdfjs-dist ${PINNED}`).toBe(sha(join(source, name)))
    }
  })
})
