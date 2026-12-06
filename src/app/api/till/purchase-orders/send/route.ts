import { NextRequest } from 'next/server'

import { createApiResponse, createErrorResponse, withTillPurchaseOrderAuth } from '@/lib/api/auth'
import { sendEmail } from '@/lib/email/emailService'
import { logger } from '@/lib/logger'
import { getAnchorLogoDataUri } from '@/lib/pdf/anchor-logo'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  TILL_PURCHASE_ORDER_COMM_TYPE,
  buildPurchaseOrderEmail,
  orderFigureProblem,
  recipientsFor,
  supplierEmailMode,
  tillPurchaseOrderSchema,
  type SentMode,
} from '@/lib/till/purchase-order-email'
import { parseAllowedRecipients, refusedRecipients } from '@/lib/till/report-email'
import { generatePurchaseOrderPdf } from '@/lib/till/purchase-order-pdf'

export const dynamic = 'force-dynamic'

/**
 * POST /api/till/purchase-orders/send
 *
 * The till (OJ-EPOS) asks this app to email a supplier order from the pub's mailbox, with the order
 * as a table in the email and as a PDF attachment, copied to the manager mailbox. The till sends
 * the order as data; the subject, HTML, text and PDF are built here.
 *
 * Auth: the till's own key, which must hold `write:till_purchase_orders` by name. The '*' wildcard
 * does not open it.
 *
 * The switch is TILL_SUPPLIER_EMAIL_MODE: `off` (the default) answers 409 and sends nothing;
 * `test` sends only to TILL_SUPPLIER_EMAIL_COPY_TO, marked as a test; `live` sends as asked.
 * Missing copy address in `test` or `live` refuses (fail closed). In `live` every supplier address
 * (`to` and `cc`) must also be in TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS (comma separated, case
 * insensitive); one address off the list, or an empty or unset list, refuses the whole send with
 * 409 SUPPLIER_EMAIL_RECIPIENT_NOT_ALLOWED and sends nothing. The copy address is the pub's own. One wrong variable on the till
 * therefore cannot send a real order.
 *
 * A repeat is safe: the same idempotency_key and mode within 14 days answers with the earlier
 * send and sends nothing. Nothing in a log line names an address.
 */

const REPLAY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000

export async function POST(request: NextRequest): Promise<Response> {
  return withTillPurchaseOrderAuth(request, '/api/till/purchase-orders/send', async () => {
    const routeMode = supplierEmailMode()
    if (routeMode === 'off') {
      return createErrorResponse('Supplier emails are switched off in the management app.', 'SUPPLIER_EMAIL_OFF', 409)
    }
    const copyTo = (process.env.TILL_SUPPLIER_EMAIL_COPY_TO ?? '').trim()
    if (!copyTo) {
      logger.error('Supplier order not sent: the copy address is not configured', {
        metadata: { envVar: 'TILL_SUPPLIER_EMAIL_COPY_TO', mode: routeMode },
      })
      return createErrorResponse(
        'The supplier email copy address is not configured (TILL_SUPPLIER_EMAIL_COPY_TO)',
        'SUPPLIER_EMAIL_NOT_CONFIGURED',
        503
      )
    }

    let json: unknown
    try {
      json = await request.json()
    } catch {
      return createErrorResponse('Invalid order', 'INVALID_ORDER', 400, { path: 'body' })
    }
    const parsed = tillPurchaseOrderSchema.safeParse(json)
    if (!parsed.success) {
      // The first problem's path only. Echoing a rejected value would put caller text in a response.
      return createErrorResponse('Invalid order', 'INVALID_ORDER', 400, {
        path: parsed.error.issues[0]?.path.join('.') || 'body',
      })
    }
    const body = parsed.data
    const figureProblem = orderFigureProblem(body.order)
    if (figureProblem) {
      return createErrorResponse('Invalid order', 'INVALID_ORDER', 400, { path: figureProblem })
    }

    // `test` whenever this app is in test mode, even if the till asked for live.
    const sentMode: SentMode = routeMode === 'test' || body.mode === 'test' ? 'test' : 'live'

    // Live mode only reaches listed supplier addresses. An empty or unset list refuses everything,
    // so no real supplier email can go until the list is given. The log names no address.
    if (sentMode === 'live') {
      const supplierAddresses = [...body.to, ...body.cc]
      const refused = refusedRecipients(supplierAddresses, parseAllowedRecipients(process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS))
      if (refused.length > 0) {
        logger.error('Supplier order refused: a recipient is not on the allow-list', {
          metadata: {
            envVar: 'TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS',
            orderNumber: body.order.number,
            mode: sentMode,
            refused: refused.length,
            recipients: supplierAddresses.length,
          },
        })
        return createErrorResponse(
          'A supplier address is not on the management app allow-list for supplier emails.',
          'SUPPLIER_EMAIL_RECIPIENT_NOT_ALLOWED',
          409
        )
      }
    }

    // De-duplication. A lookup that fails refuses: sending without knowing could send twice.
    try {
      const since = new Date(Date.now() - REPLAY_WINDOW_MS).toISOString()
      const { data, error } = await createAdminClient()
        .from('email_messages')
        .select('id, resend_message_id, to_address, metadata')
        .eq('comm_type', TILL_PURCHASE_ORDER_COMM_TYPE)
        .eq('metadata->>idempotency_key', body.idempotency_key)
        .eq('metadata->>mode', sentMode)
        .neq('status', 'failed')
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (error) throw error
      if (data) {
        const row = data as { id: string; resend_message_id: string | null; to_address: string; metadata: { mode?: string } | null }
        logger.info('Supplier order repeat answered without sending', {
          metadata: { orderNumber: body.order.number, mode: row.metadata?.mode ?? sentMode, outcome: 'replayed' },
        })
        return createApiResponse(
          {
            success: true,
            data: {
              message_id: row.resend_message_id,
              email_message_id: row.id,
              mode: row.metadata?.mode ?? sentMode,
              to: [row.to_address],
              cc: [],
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
      logger.error('Supplier order not sent: the repeat check failed', {
        error: lookupError instanceof Error ? lookupError : new Error(String(lookupError)),
        metadata: { orderNumber: body.order.number, mode: sentMode },
      })
      return createErrorResponse(
        'The repeat check could not be made, so nothing was sent',
        'EMAIL_NOT_SENT',
        502,
        { code: 'repeat_check_unavailable', uncertain: false }
      )
    }

    const recipients = recipientsFor(sentMode, body.to, body.cc, copyTo)
    const email = buildPurchaseOrderEmail(body.order, sentMode)

    let outcome: Awaited<ReturnType<typeof sendEmail>>
    try {
      const pdf = await generatePurchaseOrderPdf(body.order, sentMode, { logoDataUri: getAnchorLogoDataUri() })
      outcome = await sendEmail({
        to: recipients.to,
        cc: recipients.cc,
        subject: email.subject,
        html: email.html,
        text: email.text,
        attachments: [{ name: `Order-${body.order.number}.pdf`, content: pdf, contentType: 'application/pdf' }],
        commType: TILL_PURCHASE_ORDER_COMM_TYPE,
        metadata: {
          idempotency_key: body.idempotency_key,
          order_number: body.order.number,
          mode: sentMode,
          line_count: body.order.lines.length,
        },
        idempotencyKey: body.idempotency_key,
        requireLog: true,
      })
    } catch (sendError) {
      // A throw after the provider answered is the log row failing: it may have gone.
      logger.error('Supplier order send threw: it may have been sent', {
        error: sendError instanceof Error ? sendError : new Error(String(sendError)),
        metadata: { orderNumber: body.order.number, mode: sentMode, lineCount: body.order.lines.length },
      })
      return createErrorResponse('The order may have been sent but was not logged', 'SENT_NOT_LOGGED', 502, {
        uncertain: true,
      })
    }

    if (!outcome.success) {
      const uncertain = outcome.uncertain === true
      logger.error('Supplier order was not sent', {
        metadata: {
          orderNumber: body.order.number,
          mode: sentMode,
          lineCount: body.order.lines.length,
          code: outcome.code ?? null,
          uncertain,
        },
      })
      if (uncertain) {
        return createErrorResponse('The order may have been sent', 'SENT_NOT_LOGGED', 502, { uncertain: true })
      }
      return createErrorResponse('The order email was not sent', 'EMAIL_NOT_SENT', 502, {
        code: outcome.code ?? null,
        uncertain: false,
      })
    }

    if (!outcome.emailMessageId) {
      logger.error('Supplier order sent but not logged', {
        metadata: { orderNumber: body.order.number, mode: sentMode, lineCount: body.order.lines.length },
      })
      return createErrorResponse('The order may have been sent but was not logged', 'SENT_NOT_LOGGED', 502, {
        uncertain: true,
      })
    }

    logger.info('Supplier order sent', {
      metadata: { orderNumber: body.order.number, mode: sentMode, lineCount: body.order.lines.length, outcome: 'sent' },
    })
    return createApiResponse(
      {
        success: true,
        data: {
          message_id: outcome.messageId ?? null,
          email_message_id: outcome.emailMessageId,
          mode: sentMode,
          to: [recipients.to],
          cc: recipients.cc,
          replayed: false,
        },
      },
      200,
      {},
      'POST',
      'private'
    )
  })
}
