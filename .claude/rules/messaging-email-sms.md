---
paths:
  - "src/lib/email/**"
  - "src/lib/sms/**"
  - "src/lib/ops-alerts/**"
  - "src/lib/twilio.ts"
  - "src/lib/microsoft-graph.ts"
  - "src/lib/communications/**"
  - "src/lib/bulk-messages/**"
  - "src/app/api/webhooks/twilio/**"
  - "src/app/api/webhooks/resend/**"
  - "src/app/api/marketing/**"
---

# Email and SMS

Email transport: **one provider per send, and no fallback.** `sendEmail` picks Graph or Resend once and stays with it; if that provider fails, the send fails, and nothing retries on the other. `EMAIL_PROVIDER` (`graph` or `resend`) wins; if unset, Resend is used when both `RESEND_API_KEY` and `EMAIL_FROM_ADDRESS` are set, otherwise Graph. A caller may pin a provider per send: marketing pins Resend, because it needs idempotency keys and delivery webhooks that Graph does not give us. `sendEmail(options)` in `src/lib/email/emailService.ts` takes one options object.

**When email itself is broken, a person is told by text.** Every alert is an email, so a provider fault used to be silent: Resend rejected our key for 33 hours on 13 and 14 November 2026 and the alert emails failed with everything else. `sendEmail` now texts `OPS_ALERT_SMS_NUMBER` (`src/lib/ops-alerts/email-fault-text.ts`, at most once an hour per reason) when the provider refuses our credentials (`isProviderCredentialFailure`, `src/lib/email/provider-credential-failure.ts`) or when an email to `CRON_ALERT_EMAIL` or `COMMS_ALERT_EMAIL` cannot be sent. A queue that sends email must hold on a credential failure, not spend its attempts: the marketing cron gives the attempt back and answers 503. A send refused for "too many requests" is asked again twice inside `sendEmail`. The daily comms health check also alerts on three or more failed sends in a day (`COMMS_EMAIL_SEND_FAILURE_THRESHOLD`).
Invoices, receipts and quotes go out as Orange Jelly Limited, never as the venue (owner decision, 28 August 2026). `src/lib/email/invoice-sender.ts` resolves that identity; see `INVOICE_EMAIL_FROM_ADDRESS` in `.env.example`. A route test of that mailbox goes to one outside address with no copies and says which copy to press Reply on; the app's permission can send but not read, so report the reply address as unchecked rather than implied. A test email shows only what a real customer in that position would get, or labels the optional part.
