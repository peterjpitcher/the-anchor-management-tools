---
paths:
  - "src/lib/paypal*.ts"
  - "src/lib/paypal-domains/**"
  - "src/lib/payments/**"
  - "src/app/api/webhooks/**"
  - "src/app/api/stripe/**"
  - "src/app/api/cron/paypal*/**"
  - "src/app/api/cron/*reconcil*/**"
---

# PayPal and payments

PayPal row of the integrations table (`docs/claude/integrations.md`), moved here so it loads with the code:

- **ONE webhook, `api/webhooks/paypal`**. PayPal fans every event on the app out to every registered URL and cannot scope a registration to a subset of transactions, so a webhook per domain was five copies of one feed and no endpoint could tell whose event it had. Everything runs `src/lib/paypal-webhook-dispatch.ts`: verify, claim under the single `webhook:paypal:<eventId>` namespace, route on the payload via `src/lib/paypal-webhook-router.ts`, then call the domain handler in `src/lib/paypal-domains/`. An event we cannot place is logged `unrouted` and acknowledged, never 500. The per-domain URLs still exist as thin wrappers so old registrations keep working; delete them once nothing is registered against them. Webhook ids resolve from PayPal by URL, with `PAYPAL_*_WEBHOOK_ID` an emergency override for a registry outage only. Four reconciliation crons plus the daily `api/cron/paypal-webhook-health` check.
- **Till bill payments (A18) are Stripe, not PayPal** (Peter, 13 December 2026), and PayPal does nothing for them: no `till_bill:` routing in the webhook router or dispatch. A customer paying part of a till bill on their phone goes through `/api/till/bill-payments/*` (scope `write:till_bill_payments`, named, never granted by `*`): a Stripe PaymentIntent with manual capture (`src/lib/payments/stripe.ts`, logic in `src/lib/till/bill-payments-service.ts`), with `create`, `capture`, `cancel`, `GET` and `refund` routes. `STRIPE_PUBLISHABLE_KEY` is answered to the till so it holds no Stripe setting. The money is kept in `till_bill_payments` and `till_bill_payment_refunds`, deliberately not in `payments`, and nothing joins them to `online_income_movements`: the till (OJ-EPOS) records the sale once and this app only takes the money. The fee is on the row (`fee_pence`, from the charge's balance transaction), never in `paypal_capture_fees`. The Stripe webhook (`src/app/api/stripe/webhook/route.ts`) ignores their intents except for one safety net: `charge.refunded` records a refund made in the Stripe dashboard on `till_bill_payment_refunds` (request id `stripe-dashboard:<refund id>`, once per refund) and brings `refunded_pence` and the state in line (`syncTillBillPaymentRefundsFromStripe`). A refund this app made carries `till_online_payment_id` in its Stripe metadata and is left to the refund route. The till's cron reads `GET`. `declined` is answered only for an intent Stripe says has no usable card or is cancelled; an outage, a timeout, a 5xx or a Stripe 4xx is a 502, never a decline, because the till frees the customer's hold on `declined`.
