import { logger } from '@/lib/logger'
import { confirmIfReady } from './confirmation'

/**
 * Asks "is this draft ready to confirm now?" after something that could have cleared a blocker
 * (a contract sent or signed, a risk approved, a room changed, ...). Awaited by the caller, and
 * wrapped so that nothing it does, not even a rejection from `confirmIfReady`, can change the
 * result of the action that called it or make a signing completion hook retry.
 */
export async function recheckConfirmation(
  bookingId: string,
  cause: string,
  options: { performedByUserId?: string } = {},
): Promise<void> {
  try {
    await confirmIfReady(bookingId, cause, options)
  } catch (error) {
    logger.error('The re-check after a private booking change failed (the change itself stands)', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId, cause },
    })
  }
}
