import { z } from 'zod'

import { isValidIsoDate } from '@/lib/dateUtils'

/**
 * The pure parts of POST /api/till/report-emails/send: the till (OJ-EPOS, block L16) hands this
 * app a finished cash-up, weekly sales or price change email and this app sends it from its own mailbox.
 * The price change email (Peter, 11 December 2026) goes on the morning a scheduled price review applies.
 */

export const TILL_REPORT_COMM_TYPE = 'till_report'

export const REPORT_EMAIL_KINDS = ['cashup', 'weekly_sales', 'price_change'] as const

export type ReportEmailKind = (typeof REPORT_EMAIL_KINDS)[number]

export type ReportEmailMode = 'off' | 'test' | 'live'

const lowerEmail = z
  .string()
  .trim()
  .email()
  .max(254)
  .transform((value) => value.toLowerCase())

export const reportEmailBodySchema = z
  .object({
    kind: z.enum(REPORT_EMAIL_KINDS),
    // The trading date of a cash-up or a price change, or the Monday of a weekly email.
    period: z.string().refine(isValidIsoDate, 'period must be a real date as YYYY-MM-DD'),
    to: z
      .array(lowerEmail)
      .max(10)
      .transform((list) => [...new Set(list)]),
    subject: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((value) => !/[\r\n]/.test(value), 'subject must be one line'),
    html: z.string().min(1).max(500_000),
    text: z.string().min(1).max(200_000),
    idempotency_key: z
      .string()
      .min(8)
      .max(100)
      .regex(/^[A-Za-z0-9:._-]+$/),
  })
  .strict()

export type ReportEmailBody = z.infer<typeof reportEmailBodySchema>

/** `off` unless the variable is exactly `test` or `live`. Missing, empty or anything else is off. */
export function readReportEmailMode(env: Record<string, string | undefined> = process.env): ReportEmailMode {
  const value = env.TILL_REPORT_EMAIL_MODE
  return value === 'test' || value === 'live' ? value : 'off'
}

/** The addresses named in TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS: comma separated, lower case, no blanks or repeats. */
export function parseAllowedRecipients(raw: string | undefined): string[] {
  const list = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '')
  return [...new Set(list)]
}

/** The addresses that are not on the allow-list. An empty list refuses every address. */
export function refusedRecipients(recipients: readonly string[], allowList: readonly string[]): string[] {
  const allowed = new Set(allowList.map((address) => address.trim().toLowerCase()))
  return recipients.filter((address) => !allowed.has(address.trim().toLowerCase()))
}

/**
 * Who gets the email. `test` always goes to the alert address alone. `live` goes to the till's list,
 * or to the alert address when the till names nobody. Null means the alert address is needed and
 * missing, so nothing can be sent.
 */
export function chooseRecipients(
  mode: Exclude<ReportEmailMode, 'off'>,
  to: readonly string[],
  alertAddress: string | undefined
): string[] | null {
  const alert = (alertAddress ?? '').trim().toLowerCase()
  if (mode === 'live' && to.length > 0) return [...to]
  return alert ? [alert] : null
}

export function subjectFor(mode: ReportEmailMode, subject: string): string {
  return mode === 'test' ? `TEST: ${subject}` : subject
}

export type ReportEmailSendResult = {
  success: boolean
  code?: string
  uncertain?: boolean
}

export type ReportEmailAnswer =
  | { ok: true }
  | { ok: false; status: 409 | 502 | 503; code: string; message: string }

/** Maps what `sendEmail` said to the answer the till gets (the table in the A15 spec). */
export function answerFor(result: ReportEmailSendResult): ReportEmailAnswer {
  if (result.success) return { ok: true }
  if (result.uncertain === true) {
    return {
      ok: false,
      status: 409,
      code: 'REPORT_EMAIL_UNCERTAIN',
      message: 'It may have been sent. Check the inbox before sending again.',
    }
  }
  if (result.code === 'recipient_suppressed' || result.code === 'recipient_rejected') {
    return { ok: false, status: 409, code: 'REPORT_EMAIL_REFUSED', message: 'The report email was refused for this address.' }
  }
  if (
    result.code === 'email_suspended' ||
    result.code === 'email_not_configured' ||
    result.code === 'email_sign_in_failed'
  ) {
    return { ok: false, status: 503, code: 'REPORT_EMAIL_UNAVAILABLE', message: 'Email sending is not available right now.' }
  }
  return { ok: false, status: 502, code: 'REPORT_EMAIL_FAILED', message: 'The report email was not sent.' }
}
