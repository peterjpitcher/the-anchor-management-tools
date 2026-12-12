import { logger } from '@/lib/logger'

/** The longest a request waits for a manager alert before carrying on without it. */
export const REQUEST_ALERT_TIMEOUT_MS = 4000

/**
 * Awaits a manager alert inside a guest's request, but never for long. An alert that hangs (a slow
 * mail provider, a stuck claim) must not hold the guest's answer, so this gives up after about four
 * seconds, logs it at error level (warnings are silent in production) and carries on. A rejection
 * is swallowed and logged the same way. Never throws and never rejects.
 */
export async function raceRequestAlert(
  alert: Promise<unknown>,
  label: string,
  metadata: Record<string, unknown> = {},
  timeoutMs: number = REQUEST_ALERT_TIMEOUT_MS,
): Promise<void> {
  // A rejection that lands after the timeout must not become an unhandled rejection.
  const settled = Promise.resolve(alert)
  settled.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  try {
    const outcome = await Promise.race([settled.then(() => 'done' as const), timedOut])
    if (outcome === 'timeout') {
      logger.error(`${label}: the manager alert took too long and was left to finish on its own`, {
        error: new Error('alert_timeout'),
        metadata: { ...metadata, timeoutMs },
      })
    }
  } catch (error) {
    logger.error(`${label}: could not raise the manager alert`, {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata,
    })
  } finally {
    if (timer) clearTimeout(timer)
  }
}
