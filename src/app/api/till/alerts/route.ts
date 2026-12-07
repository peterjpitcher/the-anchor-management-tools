import { NextRequest } from 'next/server'
import { z } from 'zod'

import { createApiResponse, createErrorResponse, withTillAlertsAuth } from '@/lib/api/auth'
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  getIdempotencyKey,
  persistIdempotencyResponse,
  releaseIdempotencyClaim,
} from '@/lib/api/idempotency'
import { reportPaymentAlert } from '@/lib/cron/alerting'
import { applyDistributedRateLimit } from '@/lib/distributed-rate-limit'
import { logger } from '@/lib/logger'
import {
  OPS_ALERT_SMS_NUMBER_ENV,
  resolveOpsAlertSmsNumber,
} from '@/lib/ops-alerts/payment-failure-alert'
import {
  TILL_ALERT_CHECKS,
  TILL_ALERT_SMS_DAILY_CAP,
  TILL_ALERT_STATES,
  TILL_ALERT_TEMPLATE_KEY,
  TILL_ALERT_WINDOW_MINUTES,
  buildTillAlertText,
  isDatedCheck,
  isTextedCheck,
  tillAlertSlot,
  tillAlertSubjectTag,
  type TillAlertCheck,
  type TillAlertState,
} from '@/lib/ops-alerts/till-alert'
import { extractSmsSafetyInfo } from '@/lib/sms/safety-info'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendSMS } from '@/lib/twilio'

/**
 * POST /api/till/alerts
 *
 * The till (OJ-EPOS) tells this app that something is wrong and nobody is looking: the print box
 * silent while the pub is open, a cash-up stuck or refused, or a copy from this app going stale.
 * One message when the fault starts and one when it clears.
 *
 * The till sends a check key from a fixed list, a state and fixed fields. No free text crosses:
 * the wording is built here (src/lib/ops-alerts/till-alert.ts) and nothing the till sends is
 * copied into a message except the minutes and the trading date.
 *
 * Auth: the till's own key, which must hold `write:till_alerts` by name. The '*' wildcard does not
 * open it, so the website's key can never send a till alert.
 *
 * The email goes first (the same address cron alerts use, CRON_ALERT_EMAIL). If it fails nothing
 * is texted and the answer is 502, so the till tries again. Only `relay_silent` and
 * `cashup_refused` are also texted, to the operations number. If the email went and the text did
 * not, the answer is still 202 with `sms: "failed"` and an error is logged, so a retry can never
 * send the email twice. Every send carries an Idempotency-Key: a retry after a lost answer is a
 * replay, not a second email.
 *
 * Limits: one message per check and state every ten minutes (429 ALERT_WINDOW_LIMIT, the till
 * asks again on its next run), and at most ten texts in 24 hours across every till check (over the
 * cap the email still goes and `sms` says "capped").
 */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function isRealDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

const BodySchema = z
  .object({
    check: z.enum(TILL_ALERT_CHECKS),
    state: z.enum(TILL_ALERT_STATES),
    minutes: z.number().int().min(0).max(100000),
    date: z.string().nullable(),
    raised_at: z.string().datetime({ offset: true }),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (isDatedCheck(value.check)) {
      if (value.date === null || !isRealDate(value.date)) {
        ctx.addIssue({ code: 'custom', path: ['date'], message: 'invalid' })
      }
    } else if (value.date !== null) {
      ctx.addIssue({ code: 'custom', path: ['date'], message: 'invalid' })
    }
  })

type SmsOutcome = 'sent' | 'failed' | 'capped' | 'not_needed'

const WINDOW_MS = TILL_ALERT_WINDOW_MINUTES * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

function windowLimited(limited?: Response): Response {
  const response = createErrorResponse(
    'An alert for this check and state was sent in the last ten minutes',
    'ALERT_WINDOW_LIMIT',
    429
  )
  const retryAfter = limited?.headers.get('Retry-After')
  if (retryAfter) {
    response.headers.set('Retry-After', retryAfter)
  }
  return response
}

async function sendTillAlertText(
  request: NextRequest,
  check: TillAlertCheck,
  state: TillAlertState,
  text: string
): Promise<SmsOutcome> {
  const destination = resolveOpsAlertSmsNumber()
  if (!destination.configured) {
    logger.error('Till alert text not sent: the alert number is not configured', {
      metadata: { envVar: OPS_ALERT_SMS_NUMBER_ENV, problem: destination.problem, check, state },
    })
    return 'failed'
  }

  const capped = await applyDistributedRateLimit(request, {
    prefix: 'ops-alert:till:sms-day',
    identifier: 'all',
    window: '1 d',
    max: TILL_ALERT_SMS_DAILY_CAP,
    localWindowMs: DAY_MS,
  })
  if (capped) {
    logger.warn('Till alert text not sent: the daily limit has been reached', { metadata: { check, state } })
    return 'capped'
  }

  try {
    const result = await sendSMS(destination.number, text, {
      createCustomerIfMissing: false,
      skipMessageLogging: true,
      skipQuietHours: true,
      metadata: {
        template_key: TILL_ALERT_TEMPLATE_KEY,
        trigger_type: TILL_ALERT_TEMPLATE_KEY,
        stage: tillAlertSlot(check, state),
        source: 'till',
      },
    })
    if (!result.success) {
      const { code } = extractSmsSafetyInfo(result)
      logger.error('Till alert text was not sent', {
        metadata: { check, state, code, error: result.error || 'unknown' },
      })
      return 'failed'
    }
    // A suppressed duplicate answers "success": another instance already texted this slot.
    return 'sent'
  } catch (smsError) {
    logger.error('Till alert text send threw unexpectedly', {
      error: smsError instanceof Error ? smsError : new Error(String(smsError)),
      metadata: { check, state },
    })
    return 'failed'
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  return withTillAlertsAuth(request, '/api/till/alerts', async () => {
    const idempotencyKey = getIdempotencyKey(request)
    if (!idempotencyKey) {
      return createErrorResponse('An Idempotency-Key header is required', 'IDEMPOTENCY_KEY_REQUIRED', 400)
    }

    let json: unknown
    try {
      json = await request.json()
    } catch {
      return createErrorResponse('Invalid JSON body', 'VALIDATION_ERROR', 400)
    }

    const parsed = BodySchema.safeParse(json)
    if (!parsed.success) {
      // The field names only. Echoing a rejected value would put caller text in a response.
      return createErrorResponse('Invalid request body', 'VALIDATION_ERROR', 400, {
        fields: parsed.error.issues.map((issue) => issue.path.join('.') || 'body'),
      })
    }
    const body = parsed.data

    const supabase = createAdminClient()
    const requestHash = computeIdempotencyRequestHash({ path: '/api/till/alerts', body })
    const claim = await claimIdempotencyKey(supabase, idempotencyKey, requestHash)

    if (claim.state === 'replay') {
      return createApiResponse(claim.response, 202, {}, 'POST', 'private')
    }
    if (claim.state === 'conflict') {
      return createErrorResponse(
        'Idempotency key already used with a different request payload',
        'IDEMPOTENCY_KEY_CONFLICT',
        409
      )
    }
    if (claim.state === 'in_progress') {
      return createErrorResponse(
        'This request is already being processed. Please retry shortly.',
        'IDEMPOTENCY_KEY_IN_PROGRESS',
        409
      )
    }

    // From here the claim is held. Every answer other than 202 gives it back first, so the till's
    // retry is a fresh attempt. A failed release is logged and never hides the answer.
    const refuse = async (response: Response): Promise<Response> => {
      try {
        await releaseIdempotencyClaim(supabase, idempotencyKey, requestHash)
      } catch (releaseError) {
        logger.error('Till alert idempotency claim could not be released', {
          error: releaseError instanceof Error ? releaseError : new Error(String(releaseError)),
          metadata: { check: body.check, state: body.state },
        })
      }
      return response
    }

    if (!process.env.CRON_ALERT_EMAIL) {
      logger.error('Till alert not sent: the alert email address is not configured', {
        metadata: { envVar: 'CRON_ALERT_EMAIL', check: body.check, state: body.state },
      })
      return refuse(
        createErrorResponse('The alert email address is not configured (CRON_ALERT_EMAIL)', 'ALERT_NOT_CONFIGURED', 503)
      )
    }

    const limited = await applyDistributedRateLimit(request, {
      prefix: 'ops-alert:till:check',
      identifier: `${body.check}:${body.state}`,
      window: `${TILL_ALERT_WINDOW_MINUTES} m`,
      max: 1,
      localWindowMs: WINDOW_MS,
    })
    if (limited) {
      return refuse(windowLimited(limited))
    }

    const text = buildTillAlertText(body.check, body.state, body.minutes, body.date)
    const email = await reportPaymentAlert({
      title: text,
      summary: text,
      context: {
        check: body.check,
        state: body.state,
        minutes: body.minutes,
        date: body.date,
        raised_at: body.raised_at,
      },
      subjectTag: tillAlertSubjectTag(body.state),
    })
    if (!email.sent) {
      logger.error('Till alert email was not sent', {
        metadata: { check: body.check, state: body.state, reason: email.reason ?? 'unknown' },
      })
      return refuse(createErrorResponse('The alert email could not be sent', 'EMAIL_SEND_FAILED', 502))
    }

    const sms: SmsOutcome = isTextedCheck(body.check)
      ? await sendTillAlertText(request, body.check, body.state, text)
      : 'not_needed'

    const answer = { success: true, data: { check: body.check, state: body.state, email: 'sent', sms } }
    try {
      await persistIdempotencyResponse(supabase, idempotencyKey, requestHash, answer)
    } catch (persistError) {
      // The email has gone. Say so rather than fail: a retry would send it twice.
      logger.error('Till alert answer could not be stored for replay', {
        error: persistError instanceof Error ? persistError : new Error(String(persistError)),
        metadata: { check: body.check, state: body.state },
      })
    }

    return createApiResponse(answer, 202, {}, 'POST', 'private')
  })
}
