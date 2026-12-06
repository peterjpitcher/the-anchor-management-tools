// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * next.config.mjs sends Cross-Origin-Resource-Policy: same-origin on every path. A mail client
 * loads the Orange Jelly logo at the head of the uploaded-document emails from another origin, so
 * that file needs its own later entry saying cross-origin, or the logo shows as a broken image in
 * Outlook. In Next the last matching entry wins for the same header key. Nothing else is loosened.
 */
const CORP = 'Cross-Origin-Resource-Policy'

type HeaderEntry = { source: string; headers: Array<{ key: string; value: string }> }

function emailLogoPath(): string {
  const source = fs.readFileSync(path.join(process.cwd(), 'src/lib/signing/uploads/emails.ts'), 'utf8')
  const match = source.match(/\$\{getAppUrl\(\)\}(\/orange-jelly\/[^`'"]+)/)
  expect(match, 'emails.ts should build the Orange Jelly logo URL from getAppUrl()').not.toBeNull()
  return match![1]
}

async function entries(): Promise<HeaderEntry[]> {
  const config = (await import('../../next.config.mjs')).default as { headers: () => Promise<HeaderEntry[]> }
  return config.headers()
}

/** The value the last entry for this source sets, as Next resolves a repeated key. Exact sources only. */
function corpFor(all: HeaderEntry[], urlPath: string): string | undefined {
  let value: string | undefined
  for (const entry of all) {
    const applies = entry.source === '/:path*' || entry.source === urlPath
    if (!applies) continue
    const found = entry.headers.find((header) => header.key === CORP)
    if (found) value = found.value
  }
  return value
}

describe('Cross-Origin-Resource-Policy', () => {
  it('stays same-origin on the catch-all and on ordinary paths', async () => {
    const all = await entries()
    const catchAll = all.find((entry) => entry.source === '/:path*')
    expect(catchAll?.headers).toContainEqual({ key: CORP, value: 'same-origin' })
    expect(corpFor(all, '/api/anything')).toBe('same-origin')
    expect(corpFor(all, '/orange-jelly/other-file.png')).toBe('same-origin')
  })

  it('lets mail clients load the logo the emails use, and only that file', async () => {
    const all = await entries()
    const logo = emailLogoPath()
    expect(corpFor(all, logo)).toBe('cross-origin')
    const loosened = all.filter((entry) => entry.headers.some((h) => h.key === CORP && h.value === 'cross-origin'))
    expect(loosened.map((entry) => entry.source)).toEqual([logo])
    // It must come after the catch-all, or the catch-all would win.
    expect(all.findIndex((entry) => entry.source === logo)).toBeGreaterThan(all.findIndex((entry) => entry.source === '/:path*'))
  })
})
