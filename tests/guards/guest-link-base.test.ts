import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Guest links (/g/<token>/...) are sent on The Anchor's own address, getGuestAppUrl(), not on the
 * management app's host (getAppUrl()). A builder that reads the app URL, or process.env
 * NEXT_PUBLIC_APP_URL, to write a /g/ link silently puts the management address back in front of
 * guests. This guard fails on the first such line.
 *
 * It reads the lines that write a `/g/` path after a base: `${something}/g/${...}`. The base must
 * be getGuestAppUrl() itself or a local named for the guest base.
 */
const SRC = join(process.cwd(), 'src')

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === '__mocks__') continue
      sourceFiles(full, found)
    } else if (/\.tsx?$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry)) {
      found.push(full)
    }
  }
  return found
}

/** Text of a template literal that writes `<base>/g/${`: the base expression before it. */
const GUEST_PATH_TEMPLATE = /\$\{([^}]*)\}\/g\/\$\{/g

describe('guest links are built on the guest base', () => {
  it('no /g/ link is built from getAppUrl() or NEXT_PUBLIC_APP_URL', () => {
    const offenders: string[] = []
    let guestLinksSeen = 0

    for (const file of sourceFiles(SRC)) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(GUEST_PATH_TEMPLATE)) {
        guestLinksSeen += 1
        const base = match[1]
        const line = source.slice(0, match.index).split('\n').length
        const readsAppUrl = /getAppUrl|NEXT_PUBLIC_APP_URL|appBaseUrl/.test(base)
        if (readsAppUrl) offenders.push(`${relative(process.cwd(), file)}:${line} uses ${base.trim()}`)
      }
    }

    // The guard must be looking at something: the minters and the deposit-link route.
    expect(guestLinksSeen).toBeGreaterThanOrEqual(8)
    expect(offenders).toEqual([])
  })

  it('a file that writes a <base>/g/ link never calls getAppUrl or reads NEXT_PUBLIC_APP_URL', () => {
    // Closes the gap the first case leaves: `const baseUrl = getAppUrl()` followed by
    // `${baseUrl}/g/...`, which hides the app URL behind a local name.
    const offenders: string[] = []
    for (const file of sourceFiles(SRC)) {
      const source = readFileSync(file, 'utf8')
      if (!new RegExp(GUEST_PATH_TEMPLATE.source).test(source)) continue
      // The env module itself documents both names.
      if (relative(process.cwd(), file) === join('src', 'lib', 'env.ts')) continue
      if (/getAppUrl\s*\(|NEXT_PUBLIC_APP_URL/.test(source)) offenders.push(relative(process.cwd(), file))
      if (!/getGuestAppUrl/.test(source)) offenders.push(`${relative(process.cwd(), file)} (no getGuestAppUrl)`)
    }
    expect(offenders).toEqual([])
  })
})
