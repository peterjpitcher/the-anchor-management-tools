import { isGraphConfigured } from '@/lib/microsoft-graph';
import { Client } from '@microsoft/microsoft-graph-client';
import { ClientSecretCredential } from '@azure/identity';
import { getErrorMessage } from '@/lib/errors';
import { Resend } from 'resend';
import { getEmailSuppressionStatus, recordEmailMessage, type EmailSuppressionStatus } from '@/lib/email/logging';
import { htmlToPlainText } from '@/lib/email/plain-text';
import { currentEmailSuspensionReason, EMAIL_SUSPENSION_SWITCHES } from '@/lib/email/suspension';
import { textOpsAboutEmailFault } from '@/lib/ops-alerts/email-fault-text';
import { isProviderCredentialFailure } from '@/lib/email/provider-credential-failure';

export interface EmailOptions {
  to: string;
  subject: string;
  html?: string;
  text?: string;
  cc?: string[];
  bcc?: string[];
  attachments?: EmailAttachment[];
  provider?: EmailProvider;
  from?: string;
  graphSender?: string;
  replyTo?: string;
  commType?: string;
  customerId?: string | null;
  requireLog?: boolean;
  metadata?: Record<string, unknown>;
  tableBookingId?: string | null;
  eventBookingId?: string | null;
  privateBookingId?: string | null;
  parkingBookingId?: string | null;
  invoiceId?: string | null;
  quoteId?: string | null;
  idempotencyKey?: string;
  /**
   * Strings removed from the copy of this email kept in email_messages. The email itself is sent
   * unchanged. For a one-time link whose token must not be stored: whoever can read the log could
   * otherwise use the link (document signing, src/lib/signing/tokens.ts).
   */
  logRedactions?: string[];
  /**
   * A working one-click unsubscribe URL for this recipient.
   *
   * OPT-IN PER CALL, never defaulted. `sendEmail` is the single chokepoint for every
   * outbound email in the app, invoices and quotes and rota mail included, and putting a
   * List-Unsubscribe header on a VAT invoice would be wrong. Only marketing sends pass it.
   *
   * Build it with `getOrCreateUnsubscribeUrl`. Both headers below are set together on
   * purpose: `List-Unsubscribe` alone, without `List-Unsubscribe-Post`, does not satisfy
   * Gmail's one-click requirement and reads as a half-implemented opt-out.
   */
  unsubscribeUrl?: string;
  /** Marketing linkage, written onto the email_messages row so webhook events can be traced back. */
  businessContactId?: string | null;
  marketingCampaignId?: string | null;
  marketingRecipientId?: string | null;
  /**
   * What to do when the suppression list cannot be read.
   *
   * 'fail_open' (the default, and the existing behaviour) sends anyway. A database wobble
   * must not stop a booking confirmation.
   *
   * 'fail_closed' refuses to send. Marketing carries the opposite risk: mailing an address
   * that bounced or complained is worse than mailing it late, so the marketing sender uses
   * this and retries once the check is available again.
   */
  suppressionMode?: 'fail_open' | 'fail_closed';
  /**
   * This address's suppression status, already read by the caller in one query for a whole
   * batch (the marketing cron). When given, `sendEmail` uses it instead of reading the list
   * itself; 'unavailable' is handled exactly as a failed read here would be. Every other caller
   * leaves it out and keeps the per-send check.
   */
  suppressionStatus?: EmailSuppressionStatus;
}

export interface EmailAttachment {
  name: string;
  content: Buffer | string;
  contentType: string;
}

type EmailProvider = 'graph' | 'resend';

/**
 * Machine-readable reason for a refused send, for callers that must treat it differently from
 * a provider failure. Every one is definite: nothing was sent.
 * - 'email_suspended': an emergency kill switch is on.
 * - 'recipient_suppressed': the address is on our suppression list (an earlier bounce or
 *   complaint), so the provider was never asked.
 * - 'recipient_rejected': the provider refused the `to` address itself.
 * - 'email_not_configured': no provider key or sender address is set.
 * - 'email_sign_in_failed': Graph could not get an access token, so the mail service was never reached.
 */
export type EmailSendCode =
  | 'email_suspended'
  | 'recipient_suppressed'
  | 'recipient_rejected'
  | 'email_not_configured'
  | 'email_sign_in_failed';

type EmailSendResult = {
  success: boolean;
  error?: string;
  code?: EmailSendCode;
  /** The provider's own id (Resend/Graph). Not a local row id. */
  messageId?: string;
  /**
   * The uuid of the `email_messages` row for this send, when one was written.
   *
   * Callers that need to join a send back to its delivery events must use this, not
   * `messageId`. A send can succeed with this null if logging failed, which is a real state
   * a bulk sender has to handle: the recipient got the email, so retrying would duplicate it.
   */
  emailMessageId?: string | null;
  /** True when the suppression list could not be read and the send was refused because of it. */
  suppressionCheckUnavailable?: boolean;
  /**
   * The provider's HTTP status when it answered with a refusal (400 to 599 only), so a caller can
   * tell a refusal of every send (a bad key, a rate limit) from one about this email.
   */
  providerStatus?: number;
  /**
   * True when the send failed WITHOUT a definite answer from the provider: the request had
   * been submitted and then timed out or the connection dropped. The email may have been
   * sent. A caller that retries automatically (a cron) must NOT retry on this: it has to be
   * checked by a person first. Absent or false on a failure means the provider, or a check
   * before it, definitely refused, and nothing was sent.
   */
  uncertain?: boolean;
};

/**
 * The one-click unsubscribe headers, identical on both provider paths.
 *
 * HTTPS ONLY, NO MAILTO. RFC 8058 one-click needs the HTTPS entry and
 * `List-Unsubscribe-Post`, and that is what Gmail and Yahoo act on. The mailto entry that
 * used to be appended pointed at `EMAIL_REPLY_TO`, the venue manager's mailbox, where
 * nothing reads it and nothing acts on it. Every client that chose the mailto over the link
 * produced an opt-out request that reached a human inbox and was never honoured, which is
 * worse than offering one route that works.
 */
export function UNSUBSCRIBE_HEADERS(unsubscribeUrl: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${unsubscribeUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

let cachedResendClient: Resend | null = null;

/**
 * Which provider will carry a message: the pinned one when the caller pins it, otherwise the
 * configured one. The same decision `sendEmail` makes, exported so a caller that sizes an
 * attachment to the provider (the signed copies) asks the one place that knows.
 */
export function resolveEmailProvider(pin?: EmailProvider): EmailProvider {
  return pin ?? getEmailProvider();
}

function getEmailProvider(): EmailProvider {
  const configuredProvider = process.env.EMAIL_PROVIDER?.trim().toLowerCase();
  if (configuredProvider === 'graph' || configuredProvider === 'resend') {
    return configuredProvider;
  }

  return process.env.RESEND_API_KEY && process.env.EMAIL_FROM_ADDRESS ? 'resend' : 'graph';
}

function getResendClient(): Resend | null {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    return null;
  }

  if (!cachedResendClient) {
    cachedResendClient = new Resend(apiKey);
  }

  return cachedResendClient;
}

const LOG_REDACTION_MARK = '[one-time link not stored]'

export function redactForLog(value: string | null | undefined, redactions: string[] | undefined): string | null {
  if (value === null || value === undefined) return null
  let redacted = value
  for (const secret of redactions ?? []) {
    if (secret) redacted = redacted.split(secret).join(LOG_REDACTION_MARK)
  }
  return redacted
}

async function recordEmailOutcome(
  options: EmailOptions,
  input: {
    status: 'sent' | 'failed' | 'suppressed'
    fromAddress?: string | null
    messageId?: string | null
    error?: string | null
  }
) {
  const attachments = options.attachments?.map(att => ({
    filename: att.name,
    content_type: att.contentType,
    size: typeof att.content === 'string' ? Buffer.byteLength(att.content) : att.content.byteLength,
  })) ?? null

  const rowId = await recordEmailMessage({
    customerId: options.customerId ?? null,
    toAddress: options.to,
    fromAddress: input.fromAddress ?? null,
    commType: options.commType ?? null,
    subject: options.subject,
    // The derived text is what the guest received, so it is what the log should hold.
    bodyText: redactForLog(resolveTextPart(options), options.logRedactions),
    bodyHtml: redactForLog(options.html, options.logRedactions),
    attachments,
    resendMessageId: input.messageId ?? null,
    status: input.status,
    error: input.error ?? null,
    metadata: options.metadata ?? null,
    tableBookingId: options.tableBookingId ?? null,
    eventBookingId: options.eventBookingId ?? null,
    privateBookingId: options.privateBookingId ?? null,
    parkingBookingId: options.parkingBookingId ?? null,
    invoiceId: options.invoiceId ?? null,
    quoteId: options.quoteId ?? null,
    businessContactId: options.businessContactId ?? null,
    marketingCampaignId: options.marketingCampaignId ?? null,
    marketingRecipientId: options.marketingRecipientId ?? null,
  });

  if (options.requireLog === true && !rowId) {
    throw new Error('Email sent state could not be logged')
  }

  return rowId
}

/**
 * Send a general email using the configured provider.
 */
export async function sendEmail(options: EmailOptions): Promise<EmailSendResult> {
  // Emergency kill switch, checked before the suppression lookup so an active switch touches
  // neither the database nor the provider. Read at call time, like the SMS switches.
  const suspensionReason = currentEmailSuspensionReason();
  if (suspensionReason) {
    // logger.warn is silent outside development; an active kill switch must show in production
    // logs. The recipient address is left out on purpose: it is personal data, and the
    // customer id and comm type are enough to trace the send.
    console.warn(
      `Outbound email blocked: emergency suspension active (${EMAIL_SUSPENSION_SWITCHES[suspensionReason]})`,
      JSON.stringify({
        customerId: options.customerId ?? null,
        commType: options.commType ?? null,
        suspensionReason,
      })
    );
    return {
      success: false,
      error: 'Email sending is currently suspended',
      code: 'email_suspended',
    };
  }

  const suppressionStatus = options.suppressionStatus ?? await getEmailSuppressionStatus(options.to);

  // Only marketing opts into failing closed. Everything else keeps the original behaviour of
  // sending when the list cannot be read.
  if (suppressionStatus === 'unavailable' && options.suppressionMode === 'fail_closed') {
    return {
      success: false,
      error: 'Suppression list could not be checked',
      suppressionCheckUnavailable: true,
    };
  }

  if (suppressionStatus === 'suppressed') {
    const error = 'Recipient email address is suppressed';
    try {
      await recordEmailOutcome(options, {
        status: 'suppressed',
        fromAddress: options.from ?? process.env.EMAIL_FROM_ADDRESS ?? process.env.MICROSOFT_USER_EMAIL ?? null,
        error,
      });
    } catch (logError) {
      return {
        success: false,
        error: logError instanceof Error ? logError.message : error,
        code: 'recipient_suppressed',
      }
    }
    return { success: false, error, code: 'recipient_suppressed' };
  }

  const provider = resolveEmailProvider(options.provider);
  const result = provider === 'resend'
    ? await sendEmailViaResend(options)
    : await sendEmailViaGraph(options);
  await raiseEmailFault(options, result);
  return result;
}

/** The inboxes the app's own alerts go to. An email to one of these that fails is a lost alert. */
function isAlertInbox(to: string): boolean {
  const address = to.trim().toLowerCase();
  return [process.env.CRON_ALERT_EMAIL, process.env.COMMS_ALERT_EMAIL]
    .some((inbox) => Boolean(inbox) && inbox!.trim().toLowerCase() === address);
}

/**
 * Email is how every alert travels, so when email itself is broken a person is told by text
 * instead (at most once an hour for each reason). Two cases: the provider is refusing our
 * credentials, or an email to the alert inbox could not be sent. A kill switch, a suppressed
 * address and a refused recipient are not faults and text nobody.
 */
async function raiseEmailFault(options: EmailOptions, result: EmailSendResult): Promise<void> {
  if (result.success) return;
  if (isProviderCredentialFailure(result)) {
    await textOpsAboutEmailFault('provider_rejected_key');
    return;
  }
  if (result.code === 'recipient_rejected' || result.code === 'recipient_suppressed' || result.code === 'email_suspended') return;
  if (isAlertInbox(options.to)) {
    await textOpsAboutEmailFault('alert_email_failed');
  }
}

/**
 * The text part the guest receives.
 *
 * A caller's own text always wins. When a template sends HTML alone the text is derived, rather
 * than sending none: twelve guest templates did that, which reads as an empty message in a
 * text-only client, scores worse with spam filters and left `body_text` null in the send log.
 */
function resolveTextPart(options: EmailOptions): string | undefined {
  if (options.text) return options.text;
  if (!options.html) return undefined;
  const derived = htmlToPlainText(options.html);
  return derived || undefined;
}

/** How many times a send refused for "too many requests" is asked again, and the first wait. */
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_WAIT_MS = 1100;

function isRateLimited(error: unknown): boolean {
  return Boolean(error) && (error as { statusCode?: unknown }).statusCode === 429;
}

async function sendEmailViaResend(options: EmailOptions): Promise<EmailSendResult> {
  const fromAddress = options.from ?? process.env.EMAIL_FROM_ADDRESS;
  const client = getResendClient();

  if (!client || !fromAddress) {
    const error = 'Email service is not configured';
    try {
      await recordEmailOutcome(options, {
        status: 'failed',
        fromAddress: fromAddress ?? null,
        error,
      });
    } catch (logError) {
      return {
        success: false,
        error: logError instanceof Error ? logError.message : error,
        code: 'email_not_configured',
      }
    }
    return { success: false, error, code: 'email_not_configured' };
  }

  // Set immediately before the request leaves. A failure before this point sent nothing. After
  // it, the Resend SDK does not throw: it returns `error`, with the HTTP status when the service
  // answered and `statusCode: null` when the connection failed. See
  // `providerGaveNoDefiniteAnswer`. The catch below covers anything it does throw.
  let submitted = false;

  try {
    const resendPayload: Record<string, unknown> = {
      from: fromAddress,
      to: options.to,
      subject: options.subject,
      cc: options.cc,
      bcc: options.bcc,
      replyTo: (options.replyTo ?? process.env.EMAIL_REPLY_TO) || undefined,
      attachments: options.attachments?.map(att => ({
        filename: att.name,
        content: typeof att.content === 'string'
          ? att.content
          : att.content.toString('base64'),
        contentType: att.contentType,
      })),
    };

    if (options.html) {
      resendPayload.html = options.html;
    }
    const textPart = resolveTextPart(options);
    if (textPart) {
      resendPayload.text = textPart;
    }
    if (!options.html && !textPart) {
      resendPayload.text = '';
    }

    if (options.unsubscribeUrl) {
      resendPayload.headers = UNSUBSCRIBE_HEADERS(options.unsubscribeUrl);
    }

    submitted = true;
    const submit = () => options.idempotencyKey
      ? client.emails.send(resendPayload as any, { idempotencyKey: options.idempotencyKey })
      : client.emails.send(resendPayload as any);
    let response = await submit();
    // "Too many requests" is a definite refusal, so nothing was sent and asking again is safe.
    // Resend allows ten requests a second: a job that emails a dozen people at once (the weekly
    // rota) loses the last one or two without this, and nothing sent them again.
    for (let retry = 0; retry < RATE_LIMIT_RETRIES && isRateLimited(response.error); retry++) {
      await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_WAIT_MS * (retry + 1)));
      response = await submit();
    }
    const { data, error } = response;

    if (error) {
      const statusCode = (error as { statusCode?: unknown }).statusCode;
      // Resend answers a bad recipient with a 422 validation error that names the field:
      // "Invalid `to` field ...".
      const refusal = {
        ...providerStatusOf(statusCode),
        ...(statusCode === 422 && /`to`/.test(error.message) ? { code: 'recipient_rejected' as const } : {}),
      };
      try {
        await recordEmailOutcome(options, {
          status: 'failed',
          fromAddress,
          error: error.message,
        });
      } catch (logError) {
        // The failure log not being written does not make an unknown outcome definite (LA18).
        return {
          success: false,
          error: logError instanceof Error ? logError.message : error.message,
          ...refusal,
          ...(providerGaveNoDefiniteAnswer(statusCode) ? { uncertain: true } : {}),
        }
      }
      return {
        success: false,
        error: error.message,
        ...refusal,
        ...(providerGaveNoDefiniteAnswer(statusCode) ? { uncertain: true } : {}),
      };
    }

    let emailMessageId: string | null = null;
    try {
      emailMessageId = await recordEmailOutcome(options, {
        status: 'sent',
        fromAddress,
        messageId: data?.id ?? null,
      });
    } catch (logError) {
      // Resend took the email; only the log failed. It was sent, so a retry would send it twice (LA18).
      return {
        success: false,
        error: logError instanceof Error ? logError.message : 'Email logging failed',
        messageId: data?.id,
        emailMessageId: null,
        uncertain: true,
      }
    }

    // emailMessageId can be null here when logging failed without requireLog set. The email
    // HAS been sent, so a caller that retries on a null id would send it twice.
    return {
      success: true,
      messageId: data?.id,
      emailMessageId,
    };
  } catch (error: unknown) {
    console.error('Error sending email:', error);
    const message = getErrorMessage(error);
    try {
      await recordEmailOutcome(options, {
        status: 'failed',
        fromAddress,
        error: message,
      });
    } catch (logError) {
      // The failure log not being written does not make an unknown outcome definite (LA18).
      return {
        success: false,
        error: logError instanceof Error ? logError.message : message,
        ...(submitted ? { uncertain: true } : {}),
      }
    }
    return {
      success: false,
      error: message,
      ...(submitted ? { uncertain: true } : {}),
    };
  }
}

/**
 * Whether a provider's failure leaves it unknown if the email was sent.
 *
 * Only a 4xx answer is a definite refusal: the provider read the request and said no. No
 * status at all (a timeout or dropped connection: Resend reports `null`, the Graph client
 * `-1`) means the request may have been accepted before the answer was lost. A 5xx is treated
 * the same way, because a gateway error can follow a message the service had already taken.
 * The cost of calling a real refusal "unknown" is a person checking Sent Items; the cost of
 * calling an accepted email "refused" is a customer getting it twice.
 */
function providerGaveNoDefiniteAnswer(statusCode: unknown): boolean {
  const status = typeof statusCode === 'number' ? statusCode : Number.NaN;
  return !(Number.isFinite(status) && status >= 400 && status < 500);
}

/** `providerStatus` for a result: the provider's HTTP status when it is a refusal (400 to 599). */
function providerStatusOf(statusCode: unknown): { providerStatus?: number } {
  return typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599
    ? { providerStatus: statusCode }
    : {};
}

async function sendEmailViaGraph(options: EmailOptions): Promise<EmailSendResult> {
  const senderEmail = options.graphSender?.trim() || process.env.MICROSOFT_USER_EMAIL || '';
  // Set immediately before the request leaves. See the same flag in `sendEmailViaResend`.
  let submitted = false;
  // The Graph client fetches its access token inside `.post()`, after `submitted` is set. A
  // sign-in failure (an expired client secret, say) never reaches the mail service, so it is a
  // definite non-send. Without this flag it would look like a lost answer, and every invoice
  // job would park its email as "may have been sent" for as long as the secret stayed expired.
  let signInFailed = false;

  try {
    if (!isGraphConfigured()) {
      const error = 'Email service is not configured';
      try {
        await recordEmailOutcome(options, {
          status: 'failed',
          fromAddress: senderEmail || null,
          error,
        });
      } catch (logError) {
        return {
          success: false,
          error: logError instanceof Error ? logError.message : error,
          code: 'email_not_configured',
        }
      }
      return {
        success: false,
        error,
        code: 'email_not_configured',
      };
    }

    const client = getGraphClient(() => {
      signInFailed = true;
    });

    // Build recipients
    const toRecipients = [{ emailAddress: { address: options.to } }];
    const ccRecipients = options.cc?.map(email => ({ emailAddress: { address: email } })) || [];
    const bccRecipients = options.bcc?.map(email => ({ emailAddress: { address: email } })) || [];

    // Build attachments
    const attachments = options.attachments?.map(att => ({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: att.name,
      contentType: att.contentType,
      contentBytes: typeof att.content === 'string' 
        ? att.content 
        : att.content.toString('base64')
    })) || [];

    // Create email message
    const message: any = {
      subject: options.subject,
      body: {
        contentType: options.html ? 'HTML' : 'Text',
        content: options.html || options.text || ''
      },
      toRecipients
    };

    // The same two headers as the Resend branch. Without this, unsubscribe silently
    // disappears from every message whenever EMAIL_PROVIDER is graph, and the opt-out the
    // soft opt-in basis depends on would exist on only one of the two send paths.
    if (options.unsubscribeUrl) {
      message.internetMessageHeaders = Object.entries(UNSUBSCRIBE_HEADERS(options.unsubscribeUrl))
        .map(([name, value]) => ({ name, value }));
    }

    if (ccRecipients.length > 0) {
      message.ccRecipients = ccRecipients;
    }

    if (bccRecipients.length > 0) {
      message.bccRecipients = bccRecipients;
    }

    const replyToAddress = (options.replyTo ?? process.env.EMAIL_REPLY_TO)?.trim();
    if (replyToAddress) {
      message.replyTo = [{ emailAddress: { address: replyToAddress } }];
    }

    if (attachments.length > 0) {
      message.attachments = attachments;
    }

    // Send email
    submitted = true;
    const response = await client
      .api(`/users/${senderEmail}/sendMail`)
      .post({
        message,
        saveToSentItems: true
      });

    let emailMessageId: string | null = null;
    try {
      emailMessageId = await recordEmailOutcome(options, {
        status: 'sent',
        fromAddress: senderEmail,
        messageId: response?.id ?? null,
      });
    } catch (logError) {
      // Graph accepted the email (sendMail answers 202 with no id); only the log failed. It was
      // sent, so a retry would send it twice (LA18).
      return {
        success: false,
        error: logError instanceof Error ? logError.message : 'Email logging failed',
        messageId: response?.id,
        emailMessageId: null,
        uncertain: true,
      }
    }

    return {
      success: true,
      messageId: response?.id,
      emailMessageId,
    };
  } catch (error: unknown) {
    console.error('Error sending email:', error);
    const message = getErrorMessage(error);
    const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
    let code: EmailSendCode | undefined;
    if (signInFailed) code = 'email_sign_in_failed';
    else if ((error as { code?: unknown } | null)?.code === 'ErrorInvalidRecipients') code = 'recipient_rejected';
    const refusal = { ...providerStatusOf(statusCode), ...(code ? { code } : {}) };
    const outcome = submitted && !signInFailed && providerGaveNoDefiniteAnswer(statusCode)
      ? { uncertain: true as const }
      : {};
    try {
      await recordEmailOutcome(options, {
        status: 'failed',
        fromAddress: senderEmail || null,
        error: message,
      });
    } catch (logError) {
      // The failure log not being written does not make an unknown outcome definite (LA18).
      return {
        success: false,
        error: logError instanceof Error ? logError.message : message,
        ...refusal,
        ...outcome,
      }
    }
    return {
      success: false,
      error: message,
      ...refusal,
      ...outcome,
    };
  }
}

/**
 * Send a simple text email
 */
async function sendSimpleEmail(
  to: string,
  subject: string,
  body: string
): Promise<{ success: boolean; error?: string }> {
  return sendEmail({ to, subject, text: body });
}

/**
 * Helper to get the configured graph client
 */
function getGraphClient(onSignInFailure?: () => void) {
  
  const credential = new ClientSecretCredential(
    process.env.MICROSOFT_TENANT_ID!,
    process.env.MICROSOFT_CLIENT_ID!,
    process.env.MICROSOFT_CLIENT_SECRET!
  );

  const client = Client.initWithMiddleware({
    authProvider: {
      getAccessToken: async () => {
        try {
          const token = await credential.getToken('https://graph.microsoft.com/.default');
          return token?.token || '';
        } catch (error) {
          onSignInFailure?.();
          throw error;
        }
      }
    }
  });

  return client;
}
