import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * next.config.mjs lets `next build` skip lint and type-check on Vercel only, because the required
 * GitHub check runs both before a merge. Local and CI builds must keep checking, so the two
 * switches may only ever be tied to the VERCEL flag, never set to true outright.
 */
const CONFIG = fs.readFileSync(path.join(__dirname, '..', '..', 'next.config.mjs'), 'utf8')

describe('build checks are skipped on Vercel only', () => {
  it('should tie the Vercel flag to VERCEL=1', () => {
    expect(CONFIG).toMatch(/const isVercelBuild = process\.env\.VERCEL === '1'/)
  })

  it('should skip lint and type-check only when isVercelBuild is true', () => {
    expect(CONFIG).toMatch(/eslint:\s*\{\s*ignoreDuringBuilds:\s*isVercelBuild\s*\}/)
    expect(CONFIG).toMatch(/typescript:\s*\{\s*ignoreBuildErrors:\s*isVercelBuild\s*\}/)
    expect(CONFIG).not.toMatch(/ignoreDuringBuilds:\s*true/)
    expect(CONFIG).not.toMatch(/ignoreBuildErrors:\s*true/)
  })
})
