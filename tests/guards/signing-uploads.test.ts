import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Documents to sign (tasks/plan-2026-12-04-documents-to-sign.md, A.4 and G) keeps two lines
 * between the browser and the server:
 *
 * 1. A 'use client' file in the uploaded-document screens never imports a server module. Those
 *    modules pull in puppeteer, pdf-lib, sharp, the admin client and crypto, and either fail the
 *    build or ship secrets and megabytes to the browser. `import type` is fine: it is erased.
 * 2. pdf-lib is imported only where the PDFs are built: src/lib/signing/uploads/ and the upload
 *    server actions. (The two existing signing files that already used it are listed, so this
 *    guard narrows nothing that worked before.)
 */

const ROOT = process.cwd()

/** Where the new section's browser code lives. */
const CLIENT_DIRECTORIES = [
  'src/components/features/signing/uploaded/',
  'src/components/features/guest/signing/',
  'src/app/(authenticated)/documents-to-sign/',
]

/** Module specifiers a browser file must not import (a sub-path of any of these counts too). */
const SERVER_ONLY = [
  '@/lib/signing/service',
  '@/lib/signing/uploads/pdf-inspect',
  '@/lib/signing/uploads/pdf-stamp',
  '@/lib/signing/uploads/images',
  '@/lib/signing/uploads/storage',
  '@/lib/signing/uploads/access',
  '@/lib/signing/uploads/drafts',
  '@/lib/signing/uploads/send',
  '@/lib/signing/uploads/sign',
  '@/lib/signing/uploads/final-build',
  '@/lib/signing/uploads/copies',
  '@/lib/signing/uploads/emails',
  '@/lib/signing/uploads/certificate',
  '@/lib/signing/uploads/copy-link',
  '@/lib/signing/uploads/stream',
  '@/lib/supabase/admin',
  'sharp',
  'pdf-lib',
  '@pdf-lib/fontkit',
]

/** Where pdf-lib may be imported (a path prefix, or an exact file). */
const PDF_LIB_HOME = ['src/lib/signing/uploads/', 'src/app/actions/signing-upload']
/** Files that imported pdf-lib before uploaded documents existed. */
const PDF_LIB_EXISTING = ['src/lib/signing/certificate.ts', 'src/lib/signing/render.ts']
/** The signing feature, the only place this guard looks for a stray pdf-lib import. */
const SIGNING_FEATURE = [
  'src/lib/signing/',
  'src/components/features/signing/',
  'src/components/features/guest/signing/',
  'src/app/sign/',
  'src/app/api/sign/',
  'src/app/api/signing/',
  'src/app/actions/signing',
  'src/app/(authenticated)/documents-to-sign/',
]

function walk(directory: string, files: string[] = []): string[] {
  if (!existsSync(directory)) return files
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) walk(path, files)
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) files.push(path)
  }
  return files
}

interface ImportRef {
  specifier: string
  typeOnly: boolean
}

/** Every import, re-export and dynamic import in a file, and whether it is erased at build time. */
function importsOf(source: string): ImportRef[] {
  const refs: ImportRef[] = []
  const clause = String.raw`\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+\w+))?`
  const fromPattern = new RegExp(String.raw`\b(import|export)\s+(type\s+)?(${clause})\s*from\s*['"]([^'"]+)['"]`, 'g')
  for (const match of source.matchAll(fromPattern)) {
    const named = match[3]
    const namedOnly = named.match(/^\{([\s\S]*)\}$/)
    const allInlineTypes =
      namedOnly !== null &&
      namedOnly[1]
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .every((part) => part.startsWith('type '))
    refs.push({ specifier: match[4], typeOnly: Boolean(match[2]) || allInlineTypes })
  }
  for (const match of source.matchAll(/\bimport\s*['"]([^'"]+)['"]/g)) refs.push({ specifier: match[1], typeOnly: false })
  for (const match of source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) refs.push({ specifier: match[1], typeOnly: false })
  for (const match of source.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) refs.push({ specifier: match[1], typeOnly: false })
  return refs
}

function isServerOnly(specifier: string): boolean {
  return SERVER_ONLY.some((name) => specifier === name || specifier.startsWith(`${name}/`))
}

function isClientFile(source: string): boolean {
  // The directive must come before any code: only comments and blank lines may precede it.
  const head = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').trimStart()
  return /^(['"])use client\1/.test(head)
}

describe('signing uploads: browser code stays out of server modules', () => {
  it('has no use-client file importing a server module (type-only imports are allowed)', () => {
    const offenders: string[] = []
    for (const directory of CLIENT_DIRECTORIES) {
      for (const path of walk(join(ROOT, directory))) {
        const source = readFileSync(path, 'utf8')
        if (!isClientFile(source)) continue
        for (const ref of importsOf(source)) {
          if (!ref.typeOnly && isServerOnly(ref.specifier)) offenders.push(`${relative(ROOT, path)} imports ${ref.specifier}`)
        }
      }
    }
    expect(
      offenders,
      "A 'use client' file imports a server module. Use `import type`, or move the logic behind a server action."
    ).toEqual([])
  })

  it('imports pdf-lib only where uploaded PDFs are built', () => {
    const offenders: string[] = []
    for (const directory of SIGNING_FEATURE) {
      const base = join(ROOT, directory)
      // 'src/app/actions/signing' is a prefix of file names, not a folder.
      const files = existsSync(base) && statSync(base).isDirectory() ? walk(base) : walk(join(ROOT, 'src/app/actions')).filter((path) => relative(ROOT, path).startsWith(directory))
      for (const path of files) {
        const file = relative(ROOT, path)
        if (PDF_LIB_HOME.some((prefix) => file.startsWith(prefix)) || PDF_LIB_EXISTING.includes(file)) continue
        if (importsOf(readFileSync(path, 'utf8')).some((ref) => ref.specifier === 'pdf-lib' || ref.specifier === '@pdf-lib/fontkit')) {
          offenders.push(file)
        }
      }
    }
    expect(offenders, 'pdf-lib belongs in src/lib/signing/uploads/ or an upload server action').toEqual([])
  })

  it('reads imports the way it is meant to', () => {
    const source = [
      "import type { A } from '@/lib/signing/service'",
      "import { type B, type C } from '@/lib/signing/uploads/send'",
      "import { D } from '@/lib/signing/uploads/pdf-stamp'",
      "import sharp from 'sharp'",
      "export { x } from '@/lib/supabase/admin'",
      "const m = await import('pdf-lib')",
      "import { E } from '@/lib/signing/uploads/types'",
    ].join('\n')
    const hits = importsOf(source).filter((ref) => !ref.typeOnly && isServerOnly(ref.specifier)).map((ref) => ref.specifier)
    expect(hits).toEqual(['@/lib/signing/uploads/pdf-stamp', 'sharp', '@/lib/supabase/admin', 'pdf-lib'])
    expect(isServerOnly('@/lib/signing/uploads/types')).toBe(false)
    expect(isServerOnly('@/lib/signing/uploads/geometry')).toBe(false)
    expect(isClientFile("'use client'\nimport x from 'y'")).toBe(true)
    expect(isClientFile("// header\n/* c */\n'use client'\n")).toBe(true)
    expect(isClientFile("import x from 'y'\n'use client'")).toBe(false)
  })
})
