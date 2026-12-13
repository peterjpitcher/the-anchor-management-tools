import type { ErrorEvent, Breadcrumb } from '@sentry/nextjs'
import { shouldIgnoreEvent } from './ignore'
import { scrubBreadcrumb, scrubEvent } from './scrub'

/**
 * Options shared by the browser, Node and edge Sentry setups.
 *
 * Sentry only sends when a DSN is set and the build is a production build, so local runs, tests
 * and CI never send anything. Unsetting NEXT_PUBLIC_SENTRY_DSN (and redeploying) turns it off.
 * Personal data is off, tracing is off, known expected conditions are dropped (./ignore) and every
 * other event passes through the scrubber first.
 */
// Referenced literally so Next.js inlines it into the browser bundle.
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN || undefined

export const sentryEnabled: boolean = Boolean(dsn) && process.env.NODE_ENV === 'production'

export const sentryOptions = {
  dsn,
  enabled: sentryEnabled,
  environment:
    process.env.VERCEL_ENV || process.env.NEXT_PUBLIC_VERCEL_ENV || (sentryEnabled ? 'production' : 'development'),
  sendDefaultPii: false,
  tracesSampleRate: 0,
  beforeSend: (event: ErrorEvent): ErrorEvent | null => (shouldIgnoreEvent(event) ? null : scrubEvent(event)),
  beforeBreadcrumb: (breadcrumb: Breadcrumb): Breadcrumb | null => scrubBreadcrumb(breadcrumb),
}
