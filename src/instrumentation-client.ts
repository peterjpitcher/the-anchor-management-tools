import * as Sentry from '@sentry/nextjs'
import { sentryOptions } from '@/lib/sentry/options'

// No Session Replay, feedback widget or tracing is added: only errors, scrubbed first.
Sentry.init(sentryOptions)

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart
