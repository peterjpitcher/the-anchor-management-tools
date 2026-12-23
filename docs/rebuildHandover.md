# Hand-over to the rebuilt app: the switches

Every switch is an environment variable on the production deployment. All are off unless set, and
with all of them off the app behaves as before. A change to a variable needs a redeploy.

## Before the first switch

1. Apply the two migrations with the `prod-migrate` skill (they add a table, functions, and triggers on `customers`,
   `email_suppressions` and `invoices`):
   `20261222150000_handover_consent_events.sql` and
   `20261222150100_handover_private_hire_invoice_numbers.sql`.
2. Set `HANDOVER_NEW_APP_URL`, `HANDOVER_NEW_APP_KEY` and `HANDOVER_SHARED_SECRET`.
3. Regenerate the database types once the migrations are applied, and run
   `scripts/security/assert-anon-surface.ts`.

The consent triggers start recording stops as soon as the migration is applied, whatever the
switches say. Stops made before then are not in the feed and need a one-off copy.

## The switches

| Variable | Value | What it does |
|---|---|---|
| `HANDOVER_READ_ONLY` | `wave1`, `wave2`, `wave3` or module names, comma separated | Server actions, API writes and scheduled jobs of those modules refuse, and their screens show a banner linking to the new app |
| `HANDOVER_LINKS` | as above | Menu items for those modules open the new app |
| `HANDOVER_CONSENT_COPY` | `true` | The new app can read stops and lifted stops here and send its own |
| `HANDOVER_FORWARDED_EVENTS` | `true` | Accepts PayPal, Stripe, Twilio and Resend events passed on by the new app |
| `HANDOVER_INVOICE_NUMBERS` | `true` | Private hire invoice numbers come from the new app. No number, no invoice |
| `HANDOVER_FIGURES` | `true` | Rota targets and takings come from the new app, labelled; a missing figure shows as missing |

Module names are in `src/lib/handover/modules.ts`. A wrong name is logged and ignored, so after
setting a switch, open one moved screen and check the banner is there.

## Switch day

- Read only first (`HANDOVER_READ_ONLY`), then move the data, check, then `HANDOVER_LINKS`.
- To switch back the same day, remove the module from `HANDOVER_READ_ONLY` and redeploy.
- Wave 1: also set `HANDOVER_INVOICE_NUMBERS` and `HANDOVER_FIGURES`. Seed the new app's invoice
  series above the highest number used here first.
- Before turning `HANDOVER_INVOICE_NUMBERS` off again, move this app's invoice series past the
  numbers the new app has given out, or the next invoice will be refused as a duplicate.
- Turn `HANDOVER_FIGURES` off at wave 2.

## What stays working in a moved module

- Opening and exporting, except for reads that ask for a change permission, which are refused, so
  parts of some screens will not load: vouchers 11, events 9, checklists 7, messaging 3,
  employees 3, parking 3, receipts 3, users and roles 2, marketing 1, private hire 1.
- Opt-outs, unsubscribes and the email capture page (consent choices), sign-in, provider webhooks
  and the audit log.
- While `invoicing` is moved and `privateHire` is not: recording a payment, voiding, crediting,
  chasing and online payment of a private hire invoice (SW-20). The automatic invoice chaser stops;
  it never covered private hire.

## What guests see

A guest link page of a moved module (manage a booking, pay a deposit, confirm, pre-order, waitlist
offer, feedback) still opens, and anything sent from it is refused with "This can no longer be done
on this page. Please contact us." This includes a deposit or payment already under way. Links already sent to guests point here, so the new app needs a
plan for them before wave 2 or 3 is switched.

## What the new app calls here

Signed calls carry `x-handover-timestamp` (seconds) and `x-handover-signature`, the hex
HMAC-SHA256 with the shared secret of `<timestamp>.<METHOD>.<path and query>.` then the raw body.
A call older than five minutes is refused, so sign again on each retry.

- `POST /api/handover/events/{paypal|stripe|twilio|resend}`: the provider's original body and
  headers, unchanged, plus the two signature headers. Any query string is kept.
- `GET /api/handover/consent-events?after=<cursor>`: answers
  `{ data: { events, cursor, hasMore } }`.
- `POST /api/handover/consent-events`: `{ events: [{ id, channel, address, scope, kind,
  occurredAt, reason? }] }`. `channel` is `sms`, `whatsapp` or `email`; `scope` is `all` or
  `marketing`; `kind` is `stop` or `lifted`; a phone number is E.164. The address is the number or
  email itself, not a hash of it.

## What this app calls there

Both with `Authorization: Bearer <HANDOVER_NEW_APP_KEY>`.

- `POST /api/v1/internal/invoice-numbers` with `Idempotency-Key` and
  `{ "series": "INV", "reference": "<booking id>" }`, answering `{ "data": { "invoiceNumber": "INV-..." } }`.
- `GET /api/v1/internal/rota-figures?from=YYYY-MM-DD&to=YYYY-MM-DD`, answering
  `{ "data": { "days": [{ "date", "targetPence", "takingsPence" }] } }`, either figure may be null.
