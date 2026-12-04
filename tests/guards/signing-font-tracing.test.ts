import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SIGNATURE_FONT_LICENCE_PATH, SIGNATURE_FONT_PATH } from '@/lib/signing/uploads/limits'

/**
 * Typed signatures are stamped with a font file read from the deployment bundle with `fs`
 * (src/lib/signing/uploads/font.ts), as the document logos are. Next ships a public/ file with a
 * route only when next.config.mjs names it or its tracer happens to spot the read (the logo guard
 * has the history), so the font is named for every route. This guard fails if that entry is
 * dropped, if a file in uploads/ reads a font path the entry does not name, or if the font and
 * its licence are not both in the repository (the OFL requires the licence to travel with it).
 */
const ROOT = process.cwd()
const CONFIG = fs.readFileSync(path.join(ROOT, 'next.config.mjs'), 'utf8')
const UPLOADS = path.join(ROOT, 'src/lib/signing/uploads')

function everyRouteIncludes(): string {
  const match = CONFIG.match(/'\/\*\*':\s*\[([^\]]*)\]/)
  expect(match, "next.config.mjs should have a '/**' entry in outputFileTracingIncludes").not.toBeNull()
  return match![1]
}

describe('the signature font is bundled with every route', () => {
  it('names the font in the every-route include entry, and the file exists', () => {
    expect(fs.existsSync(path.join(ROOT, SIGNATURE_FONT_PATH)), `${SIGNATURE_FONT_PATH} should exist`).toBe(true)
    expect(everyRouteIncludes()).toContain(`'./${SIGNATURE_FONT_PATH}'`)
  })

  it('keeps the licence beside the font', () => {
    const licence = fs.readFileSync(path.join(ROOT, SIGNATURE_FONT_LICENCE_PATH), 'utf8')
    expect(licence).toContain('Allura')
    expect(licence).toContain('SIL Open Font License, Version 1.1')
    expect(path.dirname(SIGNATURE_FONT_LICENCE_PATH)).toBe(path.dirname(SIGNATURE_FONT_PATH))
  })

  it('reads the font through the constant, and no file in uploads/ names a font path the entry omits', () => {
    const font = fs.readFileSync(path.join(UPLOADS, 'font.ts'), 'utf8')
    expect(font).toContain('SIGNATURE_FONT_PATH')

    const includes = everyRouteIncludes()
    const offenders: string[] = []
    for (const entry of fs.readdirSync(UPLOADS)) {
      if (!entry.endsWith('.ts') || entry === 'limits.ts') continue
      const source = fs.readFileSync(path.join(UPLOADS, entry), 'utf8')
      for (const match of source.matchAll(/public\/fonts\/signing\/[A-Za-z0-9._-]+/g)) {
        if (!includes.includes(`'./${match[0]}'`)) offenders.push(`${entry}: ${match[0]}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
