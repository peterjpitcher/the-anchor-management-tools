import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  persistIdempotencyResponse,
  releaseIdempotencyClaim,
} from '@/lib/api/idempotency'
import { sendEmail } from '@/lib/email/emailService'
import { logger } from '@/lib/logger'
import { MANAGER_ALERT_RECIPIENT } from '@/lib/money-alerts'
import { createAdminClient } from '@/lib/supabase/admin'
import { assertCleanEmail } from './staff-notice-emails'
import type { SigningEmail } from './emails'

/**
 * Sending one of the automatic staff document emails to the manager mailbox, at most once per
 * `onceKey` within `ttlHours`. The claim lives in `idempotency_keys` (the same pattern as
 * src/lib/money-alerts.ts), and a send that did not go gives the claim back so the next run tries
 * again. Respects the email kill switches: sendEmail refuses while one is on, and that is
 * reported as not sent, never worked around. Never throws.
 */

export const STAFF_NOTICE_RECIPIENT = MANAGER_ALERT_RECIPIENT

export interface StaffNoticeOutcome {
  sent: boolean
  /** Already sent inside the window, so this one was not. */
  duplicate: boolean
  /** An email kill switch is on: not sent on purpose, so not a fault to alert about. */
  suspended?: boolean
  error?: string
}

/** The error text when a notice should have gone and did not (not sent, not a repeat, not a kill switch). */
export function noticeFailure(outcome: StaffNoticeOutcome): string | null {
  if (outcome.sent || outcome.duplicate || outcome.suspended) return null
  return outcome.error ?? 'not sent'
}

export async function sendManagerNotice(input: {
  email: SigningEmail
  /** Leave out to send every time. */
  onceKey?: string
  ttlHours?: number
  metadata?: Record<string, unknown>
}): Promise<StaffNoticeOutcome> {
  try {
    assertCleanEmail(input.email)
  } catch (error) {
    // A malformed notice is a bug to see, not an email to send.
    logger.error('A staff document notice was malformed and was not sent', { error: error instanceof Error ? error : new Error(String(error)) })
    return { sent: false, duplicate: false, error: 'the notice was malformed and was not sent' }
  }

  const admin = createAdminClient()
  const ttlHours = input.ttlHours ?? 24
  const requestHash = input.onceKey ? computeIdempotencyRequestHash({ onceKey: input.onceKey }) : ''
  let claimed = false
  if (input.onceKey) {
    try {
      const claim = await claimIdempotencyKey(admin, input.onceKey, requestHash, ttlHours)
      if (claim.state !== 'claimed') return { sent: false, duplicate: true }
      claimed = true
    } catch (claimError) {
      // Could not check whether it was already sent. A second email is a smaller problem than none.
      logger.error('Could not claim a staff notice; sending it unclaimed', {
        error: claimError instanceof Error ? claimError : new Error(String(claimError)),
        metadata: { onceKey: input.onceKey },
      })
    }
  }

  let sent = false
  let error: string | undefined
  let suspended = false
  try {
    const result = await sendEmail({
      to: STAFF_NOTICE_RECIPIENT,
      subject: input.email.subject,
      html: input.email.html,
      text: input.email.text,
      commType: 'signing_staff_notice',
      metadata: input.metadata,
    })
    sent = result.success === true
    suspended = !sent && result.code === 'email_suspended'
    if (!sent) error = result.error ?? 'not sent'
  } catch (sendError) {
    error = sendError instanceof Error ? sendError.message : String(sendError)
  }

  if (claimed && input.onceKey) {
    try {
      if (sent) await persistIdempotencyResponse(admin, input.onceKey, requestHash, { state: 'sent' }, ttlHours)
      else await releaseIdempotencyClaim(admin, input.onceKey, requestHash)
    } catch (settleError) {
      logger.error('Could not settle a staff notice claim', {
        error: settleError instanceof Error ? settleError : new Error(String(settleError)),
        metadata: { onceKey: input.onceKey },
      })
    }
  }
  if (!sent) console.error(`[staff documents] The manager notice was not sent: ${error ?? 'unknown'}`)
  return { sent, duplicate: false, ...(suspended ? { suspended } : {}), ...(error ? { error } : {}) }
}
