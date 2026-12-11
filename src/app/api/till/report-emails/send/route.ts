import { NextRequest } from 'next/server'

// Loaded for its checks: a live switch with a missing or malformed allow-list fails the build.
import '@/lib/env'
import { createApiResponse, createErrorResponse, withTillReportEmailAuth } from '@/lib/api/auth'
import { sendEmail } from '@/lib/email/emailService'
import { logger } from '@/lib/logger'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  TILL_REPORT_COMM_TYPE,
  answerFor,
  chooseRecipients,
  parseAllowedRecipients,
  refusedRecipients,
  readReportEmailMode,
  reportEmailBodySchema,
  subjectFor,
} from '@/lib/till/report-email'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/till/report-emails/send
 *
 * The till (OJ-EPOS, block L16) hands this app a finished cash-up, weekly sales or price change email (subject,
 * HTML and plain text) and this app sends it from its own mailbox, so the till holds no mail secret.
 *
 * Auth: the till's own key, which must hold `write:till_report_emails` by name. The '*' wildcard
 * does not open it.
 *
 * The switch is TILL_REPORT_EMAIL_MODE: `off` (the default) answers 409 and sends nothing; `test`
 * sends only to CRON_ALERT_EMAIL, subject marked TEST; `live` sends to the till's recipients, or to
 * CRON_ALERT_EMAIL when the till names none. The first recipient is `to`, the rest `cc`: one send.
 *
 * In `live` every address must also be in TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS (comma separated).
 * One address off the list refuses the whole send with 409 REPORT_EMAIL_RECIPIENT_NOT_ALLOWED.
 *
 * A repeat is safe: the same idempotency_key and mode within 14 days answers with the earlier send
 * and sends nothing. A send that may have gone out but could not be logged (sendEmail throwing, or a
 * provider message id with no log row) answers 409 REPORT_EMAIL_UNCERTAIN, never a plain failure the
 * till would retry. No log line names an address, the subject or the body.
 */

const REPLAY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000

/** The till's "it may have been sent" answer (409 REPORT_EMAIL_UNCERTAIN), from the one mapping. */
function uncertainResponse(): Response {
  const answer = answerFor({ success: false, uncertain: true })
  if (answer.ok) throw new Error('An uncertain send cannot be answered as sent')
  return createErrorResponse(answer.message, answer.code, answer.status)
}

export async function POST(request: NextRequest): Promise<Response> {
  return withTillReportEmailAuth(request, '/api/till/report-emails/send', async () => {
    let kind: string | null = null
    let period: string | null = null
    try {
      let json: unknown
      try {
        json = await request.json()
      } catch {
        return createErrorResponse('Invalid report email', 'VALIDATION_ERROR', 400, { path: 'body' })
      }
      const parsed = reportEmailBodySchema.safeParse(json)
      if (!parsed.success) {
        // The first problem's path only. Echoing a rejected value would put caller text in a response.
        return createErrorResponse('Invalid report email', 'VALIDATION_ERROR', 400, {
          path: parsed.error.issues[0]?.path.join('.') || 'body',
        })
      }
      const body = parsed.data
      kind = body.kind
      period = body.period

      const mode = readReportEmailMode()
      if (mode === 'off') {
        return createErrorResponse('Till report emails are switched off in the management app.', 'REPORT_EMAIL_OFF', 409)
      }

      const recipients = chooseRecipients(mode, body.to, process.env.CRON_ALERT_EMAIL)
      if (!recipients) {
        logger.error('Till report email not sent: the alert address is not configured', {
          metadata: { envVar: 'CRON_ALERT_EMAIL', kind, period, mode },
        })
        return createErrorResponse(
          'The alert email address is not configured (CRON_ALERT_EMAIL)',
          'REPORT_EMAIL_NOT_CONFIGURED',
          503
        )
      }

      // Live mode only reaches addresses on the allow-list. One address off the list refuses the
      // whole send, so a wrong list from the till never partly sends. The log names no address.
      if (mode === 'live') {
        const refused = refusedRecipients(recipients, parseAllowedRecipients(process.env.TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS))
        if (refused.length > 0) {
          logger.error('Till report email refused: a recipient is not on the allow-list', {
            metadata: {
              envVar: 'TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS',
              kind,
              period,
              mode,
              refused: refused.length,
              recipients: recipients.length,
            },
          })
          return createErrorResponse(
            'A recipient is not on the management app allow-list for report emails.',
            'REPORT_EMAIL_RECIPIENT_NOT_ALLOWED',
            409
          )
        }
      }

      // De-duplication: sendEmail only de-duplicates on the Resend path. A lookup that fails refuses,
      // because sending without knowing could send twice.
      try {
        const since = new Date(Date.now() - REPLAY_WINDOW_MS).toISOString()
        const { data, error } = await createAdminClient()
          .from('email_messages')
          .select('id, resend_message_id, metadata')
          .eq('comm_type', TILL_REPORT_COMM_TYPE)
          .eq('metadata->>idempotency_key', body.idempotency_key)
          .eq('metadata->>mode', mode)
          .neq('status', 'failed')
          .gte('created_at', since)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (error) throw error
        if (data) {
          const row = data as {
            id: string
            resend_message_id: string | null
            metadata: { recipients?: number } | null
          }
          logger.info('Till report email repeat answered without sending', {
            metadata: { kind, period, mode, outcome: 'replayed' },
          })
          return createApiResponse(
            {
              success: true,
              data: {
                message_id: row.resend_message_id,
                email_message_id: row.id,
                mode,
                recipients: row.metadata?.recipients ?? null,
                replayed: true,
              },
            },
            200,
            {},
            'POST',
            'private'
          )
        }
      } catch (lookupError) {
        logger.error('Till report email not sent: the repeat check failed', {
          error: lookupError instanceof Error ? lookupError : new Error(String(lookupError)),
          metadata: { kind, period, mode },
        })
        return createErrorResponse('The repeat check could not be made, so nothing was sent', 'REPORT_EMAIL_FAILED', 502)
      }

      const [first, ...rest] = recipients
      let result: Awaited<ReturnType<typeof sendEmail>>
      try {
        result = await sendEmail({
          to: first,
          cc: rest.length > 0 ? rest : undefined,
          subject: subjectFor(mode, body.subject),
          html: body.html,
          text: body.text,
          commType: TILL_REPORT_COMM_TYPE,
          // No address in the metadata. `recipients` is a count, kept so a replay can answer with it.
          metadata: { idempotency_key: body.idempotency_key, kind, period, mode, recipients: recipients.length },
          idempotencyKey: body.idempotency_key,
          // The repeat check above reads the log, so a send that cannot be logged must not count as
          // a plain failure the till retries (LA18, as the supplier order route does).
          requireLog: true,
        })
      } catch (sendError) {
        // A throw after the provider answered is the log row failing: it may have gone.
        logger.error('Till report email send threw: it may have been sent', {
          error: sendError instanceof Error ? sendError : new Error(String(sendError)),
          metadata: { kind, period, mode, recipients: recipients.length, outcome: 'uncertain' },
        })
        return uncertainResponse()
      }

      // The provider took it (it gave a message id) but no log row was written: a retry would not
      // find it in the repeat check and would send it again, so answer "it may have been sent".
      if ((result.success && !result.emailMessageId) || (!result.success && result.messageId)) {
        logger.error('Till report email sent but not logged', {
          metadata: { kind, period, mode, recipients: recipients.length, outcome: 'uncertain' },
        })
        return uncertainResponse()
      }

      const answer = answerFor(result)
      if (!answer.ok) {
        logger.error('Till report email was not sent', {
          metadata: { kind, period, mode, recipients: recipients.length, outcome: answer.code, code: result.code ?? null },
        })
        return createErrorResponse(answer.message, answer.code, answer.status)
      }

      logger.info('Till report email sent', {
        metadata: { kind, period, mode, recipients: recipients.length, outcome: 'sent' },
      })
      return createApiResponse(
        {
          success: true,
          data: {
            message_id: result.messageId ?? null,
            email_message_id: result.emailMessageId ?? null,
            mode,
            recipients: recipients.length,
            replayed: false,
          },
        },
        200,
        {},
        'POST',
        'private'
      )
    } catch (error) {
      logger.error('Till report email failed unexpectedly', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { kind, period },
      })
      return createErrorResponse('Internal server error', 'INTERNAL_ERROR', 500)
    }
  })
}
