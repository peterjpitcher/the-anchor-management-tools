# Integrations and external services

| Service | Used for | Where |
|---|---|---|
| Twilio | SMS and WhatsApp; inbound webhook with signature validation | `src/lib/twilio.ts`, `src/lib/sms/`, `api/webhooks/twilio` |
| Microsoft Graph | Email transport for Orange Jelly invoices, receipts and quotes | `src/lib/microsoft-graph.ts` |
| Resend | Venue email and all B2B marketing email; delivery webhook | `src/lib/email/`, `api/webhooks/resend` |
| PayPal | Every live payment: table-booking deposits, event bookings, private bookings, parking, invoices | `src/lib/paypal.ts`. Detail: `.claude/rules/paypal-payments.md`. |
| Stripe | Historical for deposits (see `.claude/rules/deposits-and-bookings.md`); live for the till's phone payments of part of a bill (`src/lib/till/bill-payments-service.ts`, A18) | `src/lib/payments/stripe.ts`, `api/stripe/webhook` |
| Google Calendar | Shared "Pub Ops" calendar: private bookings, birthdays, events, notes, recruitment slots | `src/lib/google-calendar*.ts` |
| Google Routes API | Mileage distance backfill script only | `npm run mileage:distances:routes` |
| OpenAI | Receipt parsing, recruitment sweep, event SEO and content, menu parsing | `src/lib/openai*`; per-feature `OPENAI_*_MODEL` vars |
| Cloudflare Turnstile | Bot check on this app's own public pages (`/recruitment/book`) and on keyless job applications; website traffic is authenticated by API key and the website checks its own token | `src/lib/turnstile.ts`, `src/lib/recruitment/public-security.ts` |
| Upstash Redis | Distributed rate limiting for public endpoints; without it limits are per-instance memory | `src/lib/distributed-rate-limit.ts` |
| Sentry | Error tracking (EU region), errors only | `src/lib/sentry/`, `src/instrumentation*.ts`, `sentry.*.config.ts`. See "Sentry" below. |
| GitHub | In-app bug reporter raises issues | `src/lib/bug-reporter` |

- OpenAI and PayPal are called over plain `fetch` (`src/lib/openai.ts`, `src/lib/paypal.ts`); there is no OpenAI SDK in `package.json`.

## Sentry

- **Captures:** unhandled server, edge and browser errors, errors caught by the root and staff error screens (`src/app/global-error.tsx`, `src/app/(authenticated)/error.tsx`, the guest boundary), and every `logger.error` call (`src/lib/logger.ts`: an `Error` in `context.error` goes as an exception, otherwise as a message; `action` is a tag, `userId` the user id, `metadata` is sent as extra data). `logger.warn`, `info` and `debug` are never sent. No tracing, Session Replay, feedback widget or profiling.
- **Personal data:** each part of `dataCollection` is off in `options.ts` (Sentry 11 ignores `sendDefaultPii`) and every event passes `scrubEvent` in `src/lib/sentry/scrub.ts` first: cookies, request bodies, the visitor's internet address and every header but the browser, referer and host removed; emails and UK or E.164 phone numbers redacted in messages, exception values, extra data and contexts; signed-token path segments and token-like query values redacted; console breadcrumbs dropped; the user reduced to an id. Keys such as email, phone, token, secret and password are dropped whole from metadata. Free text cannot be proven clean, so keep customer names and contact details out of log messages.
- **Switch:** it sends only from a production build with `NEXT_PUBLIC_SENTRY_DSN` set (`src/lib/sentry/options.ts`), so local runs, tests and CI never send. To turn it off, unset the DSN and redeploy (it is inlined at build time).
- **Tunnel:** browser reports go to `/api/monitoring` on our own domain, which forwards to Sentry. `/api` is public in `src/proxy.ts`, and the CSP `connect-src` needs no change because the browser only talks to `'self'`.
- **Source maps:** off. They are generated and uploaded only when `SENTRY_UPLOAD_SOURCEMAPS=true` as well as `SENTRY_AUTH_TOKEN`, `SENTRY_ORG` and `SENTRY_PROJECT`; client maps are then deleted from the build output. Do not switch it on as it stands: full server and browser maps do not fit Vercel's 8 GB build machine reliably. On 12 December 2026 the first try was SIGKILLed; on 13 December, even after PRs 484 and 486, 5 of 9 production builds with the switch on were SIGKILLed (out of memory), blocking other sessions' releases, so it was removed again. Turning it back on needs a bigger build machine or browser-only maps, proved over several consecutive production builds. If a production build is SIGKILLed with it on, remove `SENTRY_UPLOAD_SOURCEMAPS` in Vercel first.
