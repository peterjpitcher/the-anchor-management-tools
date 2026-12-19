import type { BrowserOptions, ErrorEvent, Breadcrumb } from '@sentry/nextjs'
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

/**
 * Sentry 11 ignores `sendDefaultPii` and collects all of this unless each part is switched off here.
 * `userInfo: false` also stops Sentry working out the visitor's internet address from the connection.
 */
const COLLECT_NOTHING = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: { allow: ['user-agent', 'referer', 'host'] }, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 5,
} satisfies NonNullable<BrowserOptions['dataCollection']>

export const sentryOptions = {
  dsn,
  enabled: sentryEnabled,
  environment:
    process.env.VERCEL_ENV || process.env.NEXT_PUBLIC_VERCEL_ENV || (sentryEnabled ? 'production' : 'development'),
  dataCollection: COLLECT_NOTHING,
  tracesSampleRate: 0,
  beforeSend: (event: ErrorEvent): ErrorEvent | null => (shouldIgnoreEvent(event) ? null : scrubEvent(event)),
  beforeBreadcrumb: (breadcrumb: Breadcrumb): Breadcrumb | null => scrubBreadcrumb(breadcrumb),
}
