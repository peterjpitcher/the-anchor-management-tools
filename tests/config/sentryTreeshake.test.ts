import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sentryOptions } from '@/lib/sentry/options'

/**
 * next.config.mjs tree-shakes Sentry's tracing code out of the bundles (excludeTracing). That is
 * only safe while nothing traces: raising tracesSampleRate or starting spans would silently do
 * nothing. This keeps the two in step.
 */
const ROOT = path.join(__dirname, '..', '..')

describe('Sentry tracing is excluded only while nothing traces', () => {
  it('pairs excludeTracing with a zero trace sample rate', () => {
    const config = fs.readFileSync(path.join(ROOT, 'next.config.mjs'), 'utf8')
    expect(config).toMatch(/excludeTracing:\s*true/)
    expect(sentryOptions.tracesSampleRate).toBe(0)
  })
})
