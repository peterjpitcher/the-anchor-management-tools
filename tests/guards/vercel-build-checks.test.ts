import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * next.config.mjs lets `next build` skip the type-check on Vercel only, because the required
 * GitHub check runs it (and lint) before a merge. Local and CI builds must keep checking, so the
 * switch may only ever be tied to the VERCEL flag, never set to true outright. Next 16 removed the
 * `eslint.ignoreDuringBuilds` option (`next build` no longer lints), so only the type-check switch
 * is left.
 */
const CONFIG = fs.readFileSync(path.join(__dirname, '..', '..', 'next.config.mjs'), 'utf8')

describe('build checks are skipped on Vercel only', () => {
  it('should tie the Vercel flag to VERCEL=1', () => {
    expect(CONFIG).toMatch(/const isVercelBuild = process\.env\.VERCEL === '1'/)
  })

  it('should skip the type-check only when isVercelBuild is true', () => {
    expect(CONFIG).not.toMatch(/\beslint:\s*\{/)
    expect(CONFIG).toMatch(/typescript:\s*\{\s*ignoreBuildErrors:\s*isVercelBuild\s*\}/)
    expect(CONFIG).not.toMatch(/ignoreDuringBuilds:\s*true/)
    expect(CONFIG).not.toMatch(/ignoreBuildErrors:\s*true/)
  })
})
