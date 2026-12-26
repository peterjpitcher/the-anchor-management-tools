# Email 2027, P0 repository inventory (A01 to A05)

Read-only inventory of the repository on branch `claude/email-2027-p0` (based on
`claude/marketing-review-server`, main merged), 22 December 2026. Nothing here was checked
against the live database, Vercel or Resend. Anything that depends on deployed state is in
"Needs a live read-only check" at the end, with the exact `SELECT` to run.

Brief: `Email-2027-Agent-Brief.md` sections 1, 3 and 6, and `Email-2027-Test-Cases.json`.

## What this branch changed

| Item | Change | Tests |
|---|---|---|
| A05 | Conversions are read from `analytics_events` and `marketing_conversions` together and typed by `src/lib/email/marketing/conversion-ledger.ts`. A booking counts once per (type, id); an enquiry needs a recognised enquiry type and an id; covers are separate from bookings; cancelled or expired bookings leave the active count; a missing store is "Unavailable", never 0; bookings and enquiries are never summed. | `tests/lib/email/marketing/conversionLedger.test.ts` (the brief's pass case at campaign and recipient level, repeat write, cancellation, reports-01, reports-02) |
| A04 | `getCampaignStats` returns an explicit `outcome` (`src/lib/email/marketing/campaign-outcome.ts`) with the reconciliation addressed = sent + skipped + failed + needs review + pending + sending, unassigned rows and unknown skip reasons, and an alert. Shown at the top of the campaign page. | `tests/lib/email/marketing/campaignOutcome.test.ts` (row 27 fixture through the service, queue-01) |
| A03 | Promotional voucher reminders (vouchers issued by a return-visit email) now honour `MARKETING_SEND_ENABLED`, the marketing sending setting and the marketing sender config, and go through Resend from the marketing sender with `suppressionMode: 'fail_closed'`, the one-click List-Unsubscribe headers, a visible unsubscribe line and an idempotency key. Purchased and won voucher reminders are unchanged. | `tests/lib/voucherReminderBookingRequirement.test.ts` (promotional reminders block, stop-04) |

No migrations.

## A01. Every route that can send a promotional email

"Switches" means: the marketing setting `marketing_settings.sends_enabled` (staff UI), the
env break-glass `MARKETING_SEND_ENABLED=false`, and the email kill switches `SUSPEND_ALL_EMAIL`
/ `SUSPEND_ALL_COMMS` (`sendEmail` refuses every email while either is on).

| # | Route | Trigger | Provider and sender | Audience source | Switches honoured | Unsubscribe | Gaps |
|---|---|---|---|---|---|---|---|
| 1 | Campaign sender, `src/app/api/cron/marketing-campaigns/route.ts` | Vercel cron every 5 min (`vercel.json:317`) | Resend pinned, `MARKETING_EMAIL_FROM_ADDRESS` (`route.ts:560-582`) | Guest: `promote_due_marketing_campaigns` / `claim_marketing_recipients` (latest repo copy `supabase/migrations/20261102210508_return_visit_lifecycle.sql:245`, `:429`). Business: `business_contacts` subscribed and eligible | `MARKETING_SEND_ENABLED` (`route.ts:310`), SUSPEND_* holds the queue (`route.ts:317`), config (`route.ts:324`), `sends_enabled` inside the claim (`20261102210508:453`) | Per-recipient token, List-Unsubscribe + One-Click headers via `sendEmail` (`emailService.ts:401`), body link from the renderer; no token means no send (`route.ts:478-489`) | Guest permission basis, see A02. No send-by deadline: a held one-off campaign resumes whenever it is unpaused (queue-02 "late sends 0" is not enforced). |
| 2 | Return-visit lifecycle campaigns, same cron plus `src/lib/email/marketing/lifecycle-send.ts` | Same cron, `kind = 'lifecycle'`; created by `scripts/one-off/create-return-visit-campaigns.ts` (dry-run by default) | As 1 | `get_table_return_visit_audience` (latest `20261122200100_return_visit_hold_after_no_show_email.sql`): visit or no-show anchors, not opted out, not on do-not-contact, not suppressed. It does **not** require `marketing_email_opt_in` | As 1, plus the closure gate (`lifecycle-send.ts`) | As 1 | Discounts (10% then 25%, 20% holdout at first touch). Brief asks to hold new discount issues pending economics; that is a setting/owner decision, not code. Whether either campaign is live is a live check. |
| 3 | Test send, `sendMarketingTestEmail` in `src/app/actions/marketing-campaigns.ts:712` | Staff button | Resend, marketing sender | The signed-in user's own address only | Config only. Not `MARKETING_SEND_ENABLED` or `sends_enabled` (acceptable: one staff inbox) | Placeholder token in the body; no List-Unsubscribe header (no `unsubscribeUrl` passed) | Low risk; note only. |
| 4 | Voucher reminders, `src/lib/vouchers/reminders.ts` via `/api/cron/vouchers-lifecycle` (`vercel.json:293`) | Cron 01/02/10/11 UTC | Service reminders: default provider and sender. Promotional (return-visit vouchers): **now** Resend and marketing sender | `voucher_reminders_claim_due` | Opt-out and do-not-contact (before this branch); **now** also `MARKETING_SEND_ENABLED`, `sends_enabled` (fail closed) and config for promotional ones; SUSPEND_* via `sendEmail` | **Now** headers + body link for promotional ones | Fixed here (A03 specific gap). Shared frequency cap is not applied to reminders (see "Open decisions"). |
| 5 | Christmas lead follow-up, `src/lib/table-bookings/christmas-follow-ups.ts` via `/api/cron/christmas-follow-ups` (`vercel.json:357`) | Cron 09/10 UTC, acts at 10:00 London | **Default** provider (`EMAIL_PROVIDER` / Resend if configured, else Graph) and default sender (`christmas-follow-ups.ts:398`) | People who started a Christmas booking online and did not finish, unless they ticked the opt-out | Messaging flag `christmas_lead_follow_up`, SUSPEND_*, and (since 26 Dec 2026) `MARKETING_SEND_ENABLED`, `sends_enabled` and `marketing_do_not_contact`; runs only 1 Aug to 23 Dec London | Customer token or a lead opt-out link, header and body (`:384-406`) | A promotion (finish your Christmas booking) on an opt-out-style basis. Owner decided 26 Dec 2026: obeys the marketing pause and do-not-contact list, and stops after Christmas. Provider still not pinned. |
| 6 | Manual email to a customer, `sendCustomerEmail` in `src/app/actions/customerEmailActions.ts` | Staff, customer page | Default provider and sender, `commType 'customer_direct'` | One customer | SUSPEND_* via `sendEmail`; suppression list | None | Free text: staff could put an offer in it with no opt-out check. Recommend a staff rule (service only) rather than code. |
| 7 | Table review follow-up email, `src/app/api/cron/event-guest-engagement/route.ts:1724` | Cron | Default | Seated table bookings | `SUSPEND_EVENT_SMS` covers its texts; SUSPEND_* via `sendEmail` | None | Feedback request, not an offer. If the review page now links back to booking (`20261215090000_review_feedback_booking_link.sql`) it is a mixed message; flag for review. |
| 8 | No-show follow-up, `src/lib/table-bookings/no-show-follow-up.ts` | Cron 10:00 London | Default | Yesterday's no-shows | Flag `table_no_show_follow_up`, SUSPEND_* | None | Service (asks what happened). No offer found. |
| - | Imports and capture routes that widen the audience | | | | | | Business contact import (`importContacts`, `src/services/marketing-contacts.ts:1128`); customer import (`src/services/customers.ts:460`, opt-in false); voucher hand-out quick add sets `marketing_email_opt_in: true` on a new customer (`src/lib/vouchers/customer-quick-add.ts:131`), check the staff wording backs that; guest email capture page (`src/app/g/[token]/email-capture/action/route.ts:167`, explicit, clears an earlier opt-out by design); next-date interest sign-up (`src/app/api/event-interest/route.ts:119`, explicit tick). |

Not email but relevant to "a stop applies to every promotional route": the week-ahead event SMS
uses the same "opt-in OR any booking" basis (`src/lib/sms/event-promo-policy.ts:709`).

## A02. Can a compact booking (v7 notice) create or cancel an explicit subscription?

Path: website table or event booking with `communication_consent.notice_key = 'table_compact_v7'`
or `'event_compact_v7'` (no email tick box) -> `src/app/api/table-bookings/route.ts:920`
(event: `src/app/api/event-bookings/route.ts:598`) -> `applyBookingContactConsentSafe` ->
`ConsentService.applyBookingContactConsent` (`src/services/consent.ts:164`).

- **Create: no.** The explicit email row is written only when `marketing_email_opt_in === true`
  in the payload (`consent.ts:204`). The compact notice adds a separate row with
  `legalBasis 'soft_opt_in'`, `captureMethod 'service_notice'` and `updateSummary: false`
  (`consent.ts:246-256`), so `record_customer_consent` does not touch
  `customers.marketing_email_opt_in` (`20260912191542_consent_opt_in_clears_opt_out.sql:121`).
- **Cancel: no.** Nothing on the booking path writes an opt-out, and the soft row is skipped for
  anyone who has opted out (`hasRefusedMarketingEmail`, `consent.ts:111`). An existing customer's
  marketing fields are not touched when they book again: `src/lib/sms/customers.ts:106-123` only
  fills missing phone, placeholder names and an empty email.
- **But the guest audience does not need an explicit subscription.** `claim_marketing_recipients`,
  `promote_due_marketing_campaigns`, `preview_customer_marketing_audience` and the count RPC all
  treat a guest as eligible when `marketing_email_opt_in IS TRUE OR` they have **any** event
  booking **or any** table booking (`20261102210508:277-283`, `:492-501`;
  `20261219180002_marketing_audience_count_rpcs.sql:41-43`). So a never-subscribed guest who
  makes a compact booking becomes eligible for guest campaigns. Synthetic case `permission-01`
  (expects `allow_promotion: false`) **fails against this rule**. The return-visit audience is
  wider still: it ignores `marketing_email_opt_in` entirely.
- Changing this is a production audience change and an owner decision (the owner has said the
  current list consented). The count of people eligible only through booking history is the
  first live check below. Not changed on this branch.
- Address changes: a rebooking does not overwrite an existing email (`src/lib/sms/customers.ts:121`), so a
  changed address is not picked up from a booking. Consent rows are keyed by customer, not by
  address.

## A03. Same decision everywhere: what is and is not shared

- Shared today: opt-out (`marketing_email_opted_out_at`), `marketing_do_not_contact`, provider
  suppression (`email_suppressions`), the List-Unsubscribe headers (`UNSUBSCRIBE_HEADERS`). The
  campaign path fails closed on suppression; most other paths fail open.
- Not shared: there is no single versioned decision function. Routes 1, 2 and 4 now read the
  marketing switches; route 5 does not. The frequency cap (`marketing_last_email_at`,
  `marketing_reserved_until`) is applied only inside `claim_marketing_recipients`; voucher
  reminders and the Christmas follow-up do not reserve or respect it.

## A04. Synthetic queue cases

| Case | Status |
|---|---|
| queue-01 (row 27) | Covered: `campaignOutcome.test.ts`, Failed with alert, 0 unexplained. |
| queue-02 (credential refusal holds) | Hold covered by `tests/api/marketingCampaignsCronLifecycle.test.ts:404` (attempt given back, 503) and the text alert (`src/lib/ops-alerts/email-fault-text.ts`). "Deadline expires, late sends 0" is **not** enforced: campaigns have no send-by time. Needs a design decision (column plus claim change). |
| queue-03 (accepted then local log fails, retry after 25 h) | Partly: the stale-claim recovery marks uncertain rows `needs_review` rather than resending (`recover_stale_marketing_claims`, latest repo copy `20260814091000_marketing_recovery_hardening.sql:80`; PR 537 proposes a replacement). Reconciliation against Resend after 24 h is manual. |
| queue-04 (two workers, duplicate webhook) | Database-level: `FOR UPDATE SKIP LOCKED` claims and the per-recipient idempotency key. Needs the Postgres harness (`npm run test:pg`) to exercise; not added here. |

## A05. Writers and readers

| Writer | Store | Type / key | Notes |
|---|---|---|---|
| Table booking API, `src/app/api/table-bookings/route.ts:1236` | `analytics_events` `table_booking_created` | `table_booking_id`, UTM in metadata | Also `table_deposit_started` (not a booking; now excluded) |
| Same, `table-booking-conversion.ts` (`route.ts:1256`) | `marketing_conversions` `table_booking` | `metadata.table_booking_id`, unique index | Since 2 November 2026 |
| Event booking service, `src/services/event-bookings.ts:905` | `analytics_events` `event_booking_created` | `event_booking_id`, UTM in metadata | |
| FOH event and table bookings, `src/app/api/foh/*` | `analytics_events` | no UTM | Never attributed |
| Private hire confirmation, `src/services/private-bookings/payments.ts:185,300` | `analytics_events` `private_booking_confirmed` | `private_booking_id` | No UTM recorded today |
| Private hire enquiry, `src/app/api/private-booking-enquiry/route.ts:440` | `analytics_events` `private_booking_enquiry_created` | `private_booking_id` | No UTM recorded today |
| Website enquiry forms, `POST /api/marketing/conversions` | `marketing_conversions` `christmas_enquiry`, `private_booking_enquiry`, `contact_form`, `other` | row id (or `metadata.enquiry_id` / `private_booking_id`) | `other` is now reported as unclassified, not counted |
| `GET /api/marketing/event-booking-conversions` | reader for the website, from `table_bookings` | | Unchanged; counts confirmed/completed only |

Readers changed: `fetchCampaignConversionReport`, `fetchRecipientConversionReport`
(`attribution.ts`), used by `getCampaignStats` and `getContactEngagement`. Still open: no
attendance link (`attendedCovers` is always null), no settled spend, the 35-campaign
recalculation (live).

## Open decisions for the owner (not changed here)

1. Guest audience basis "opt-in OR any booking" (A02). Keep, or require explicit permission.
2. Christmas lead follow-up: decided 26 Dec 2026 (pause and do-not-contact apply; season ends 23 Dec). Guest audiences: owner says everyone gave consent, so no change.
3. Should promotional voucher reminders count against the shared frequency cap?
4. A send-by deadline for event invitations (queue-02).

## Needs a live read-only check

Run on the production database with a read-only role. All are `SELECT`s. No personal data is
selected; counts only, except where a campaign id or name is needed to join.

1. Deployed functions against the repository (A01, A03). Compare each hash with the body in the
   latest repo migration named above.

```sql
select p.proname, pg_get_function_identity_arguments(p.oid) as args,
       md5(pg_get_functiondef(p.oid)) as def_md5, p.prosecdef, p.proconfig
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('promote_due_marketing_campaigns','claim_marketing_recipients',
    'finalise_marketing_send','recover_stale_marketing_claims','preview_customer_marketing_audience',
    'get_table_return_visit_audience','issue_lifecycle_voucher','voucher_reminders_claim_due',
    'record_customer_consent','complete_finished_marketing_campaigns','marketing_campaign_delivery_counts')
order by 1;
```

2. Running and queued automation, next 30 days (A01).

```sql
select c.id, c.name, c.kind, c.audience_type, c.status, c.scheduled_for, c.event_id,
       c.ignores_frequency_cap, c.holdout_percent,
       count(r.*) filter (where r.status in ('pending','sending')) as outstanding,
       max(r.sent_at) as last_send
from marketing_campaigns c left join marketing_campaign_recipients r on r.campaign_id = c.id
where c.status in ('scheduled','sending','paused')
   or c.scheduled_for between now() and now() + interval '30 days'
group by c.id order by c.scheduled_for nulls first;

select sends_enabled, frequency_cap_days, send_days, customer_send_days,
       send_window_start_hour, send_window_end_hour, updated_at
from marketing_settings;

select value from system_settings where key = 'messaging_flags';

select vr.status, vr.reminder_kind, count(*) as reminders,
       count(*) filter (where exists (select 1 from marketing_campaign_recipients r where r.voucher_id = vr.voucher_id)) as promotional
from voucher_reminders vr
where vr.scheduled_for between current_date and current_date + 30
group by 1, 2 order by 1, 2;
```

3. Row 27 and the 266 unexplained rows (A04).

```sql
select c.id, c.name, c.status, c.scheduled_for, c.started_at, c.completed_at, c.approved_recipient_count
from marketing_campaigns c
where c.scheduled_for >= '2026-11-12' and c.scheduled_for < '2026-11-15'
order by c.scheduled_for;

-- with :campaign_id from the query above (the Tinsel & Tipples seven-day reminder)
select status, skip_reason, failure_class, left(error, 120) as error_prefix,
       min(last_attempt_at) as first_attempt, max(last_attempt_at) as last_attempt,
       max(attempt_count) as max_attempts, count(*) as recipients
from marketing_campaign_recipients
where campaign_id = :campaign_id
group by 1, 2, 3, 4 order by recipients desc;

select comm_type, status, left(error, 120) as error_prefix, count(*)
from email_messages
where created_at >= '2026-11-13' and created_at < '2026-11-15'
group by 1, 2, 3 order by 4 desc;
```

4. Reconciliation of the 35 campaigns (A04). One row per campaign; compare with
   `Email-2027-Test-Cases.json` `baseline`. `unassigned` must be 0; `provider_gap` is the
   delivered + bounced against sent check for rows 2, 12, 14, 16, 21, 24, 26 and 34.

```sql
select c.id, c.name, c.audience_type, c.scheduled_for, c.started_at, c.completed_at,
       count(r.*) as addressed,
       count(*) filter (where r.status = 'sent') as sent,
       count(*) filter (where r.status = 'skipped') as skipped,
       count(*) filter (where r.status = 'skipped' and r.skip_reason = 'frequency_cap') as capped,
       count(*) filter (where r.status = 'skipped' and r.skip_reason = 'already_booked') as already_booked,
       count(*) filter (where r.status = 'failed') as failed,
       count(*) filter (where r.status = 'needs_review') as needs_review,
       count(*) filter (where r.status in ('pending','sending')) as open,
       count(r.*) - count(*) filter (where r.status in ('sent','skipped','failed','needs_review','pending','sending')) as unassigned,
       count(m.delivered_at) as delivered, count(m.bounced_at) as bounced,
       count(m.complained_at) as complained, count(m.opened_at) as opened,
       count(*) filter (where r.status = 'sent') - count(m.delivered_at) - count(m.bounced_at) as provider_gap,
       min(r.sent_at) as first_accepted, max(r.sent_at) as last_accepted
from marketing_campaigns c
left join marketing_campaign_recipients r on r.campaign_id = c.id
left join email_messages m on m.id = r.email_message_id
where c.scheduled_for >= '2026-08-01' and c.scheduled_for < '2026-12-17'
group by c.id order by c.scheduled_for;
```

5. A02 audience basis: guests eligible only through booking history.

```sql
select
  count(*) filter (where c.marketing_email_opt_in is true) as explicit_opt_in,
  count(*) filter (where c.marketing_email_opt_in is not true
    and (exists (select 1 from bookings b where b.customer_id = c.id)
      or exists (select 1 from table_bookings t where t.customer_id = c.id))) as booking_history_only,
  count(*) filter (where c.marketing_email_opt_in is not true
    and exists (select 1 from customer_consents cc where cc.customer_id = c.id and cc.channel = 'email'
      and cc.purpose = 'marketing' and cc.legal_basis = 'soft_opt_in' and cc.capture_method = 'service_notice')) as soft_notice_only
from customers c
where c.email is not null and btrim(c.email) <> '' and c.marketing_email_opted_out_at is null
  and coalesce(c.email_status, 'unknown') <> 'bounced';
```

6. A05 historic effect: what the old readers counted.

```sql
select conversion_type, count(*) as rows, count(distinct campaign_id) as campaigns,
       count(*) filter (where conversion_type = 'table_booking'
         and metadata ? 'table_booking_id') as typed_bookings
from marketing_conversions group by 1 order by 1;

select e.metadata->>'utm_campaign' as utm_campaign, e.event_type, count(*)
from analytics_events e
where e.metadata->>'utm_source' = 'marketing_email'
group by 1, 2 order by 1, 2;

select pg_get_constraintdef(oid) from pg_constraint where conname = 'marketing_conversions_conversion_type_check';
```

Also outside SQL: Vercel production env `MARKETING_SEND_ENABLED`, `EMAIL_PROVIDER`,
`MARKETING_EMAIL_FROM_ADDRESS`; the deployed commit; Resend account bounce and complaint rates
for its own window and domains.
