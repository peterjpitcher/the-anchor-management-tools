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
