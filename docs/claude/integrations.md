# Integrations and external services

| Service | Used for | Where |
|---|---|---|
| Twilio | SMS and WhatsApp; inbound webhook with signature validation | `src/lib/twilio.ts`, `src/lib/sms/`, `api/webhooks/twilio` |
| Microsoft Graph | Email transport for Orange Jelly invoices, receipts and quotes | `src/lib/microsoft-graph.ts` |
| Resend | Venue email and all B2B marketing email; delivery webhook | `src/lib/email/`, `api/webhooks/resend` |
| PayPal | Every live payment: table-booking deposits, event bookings, private bookings, parking, invoices | `src/lib/paypal.ts`. Detail: `.claude/rules/paypal-payments.md`. |
| Stripe | Historical only (see `.claude/rules/deposits-and-bookings.md`) | `src/lib/payments/stripe.ts`, `api/stripe/webhook` |
| Google Calendar | Shared "Pub Ops" calendar: private bookings, birthdays, events, notes, recruitment slots | `src/lib/google-calendar*.ts` |
| Google Routes API | Mileage distance backfill script only | `npm run mileage:distances:routes` |
| OpenAI | Receipt parsing, recruitment sweep, event SEO and content, menu parsing | `src/lib/openai*`; per-feature `OPENAI_*_MODEL` vars |
| Cloudflare Turnstile | Bot check on this app's own public pages (`/recruitment/book`) and on keyless job applications; website traffic is authenticated by API key and the website checks its own token | `src/lib/turnstile.ts`, `src/lib/recruitment/public-security.ts` |
| Upstash Redis | Distributed rate limiting for public endpoints; without it limits are per-instance memory | `src/lib/distributed-rate-limit.ts` |
| GitHub | In-app bug reporter raises issues | `src/lib/bug-reporter` |

- OpenAI and PayPal are called over plain `fetch` (`src/lib/openai.ts`, `src/lib/paypal.ts`); there is no OpenAI SDK in `package.json`.
