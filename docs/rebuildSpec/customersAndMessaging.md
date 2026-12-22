# Customers, consent and messaging (rebuild specification)

Decision prefix: CM. This chapter defines the single Customers module and the single Messaging module. Every other chapter uses the interfaces in section 7 and does not build its own.

Source: review 04 (customers and communications). "Review 2.3" means section 2.3 of that review. "Review 4.8" means item 8 in its section 4.

## 1. Purpose and who uses it

Customers holds one record for each person, what they have agreed to, and how to reach them. Messaging sends and receives every text, WhatsApp message and email, and keeps the record of it.

| Who | What they do here |
|---|---|
| Owners (Peter and Billy) | Everything, with no restriction (already decided by Peter, 22 December 2026) |
| Managers | Customers, the inbox, bulk sends, campaigns, feedback, short links (recommended default) |
| Staff | Find and add a customer, read the inbox, reply to one person, send a booking message (recommended default) |
| Customers (no login) | Reply to texts, unsubscribe, leave feedback, follow short links, give an email address |
| Other modules, scheduled jobs, the till, the AI agent bridge | Call the same commands as the screens |
| Orange Jelly | Sends invoices, receipts and quotes through Messaging under its own sender identity |

## 2. What it must still do

- Customer list, search, create, edit, import, merge, anonymise, export of one person's data and their consent history.
- Internal notes, manual and automatic labels, engagement scores, insights and win-back.
- One inbox for SMS, WhatsApp and email, with reply, read and unread, search and a holding queue for unknown senders.
- A message to one customer, to the guests of chosen table bookings, or to everyone booked on an event.
- Bulk texts, marketing email campaigns (draft, test, schedule, pause, cancel, return-visit campaigns with a holdout group) and business contacts.
- Email-address capture by text, and event interest sign-up.
- STOP and similar replies, reply with a seat number to book, unsubscribe links.
- Tracked review link, feedback page offering Google and private feedback, feedback inbox.
- Short links with click figures, including every code already in the wild.
- Delivery tracking, failed message list with retry and dismiss, provider webhooks.
- The four kill switches.

## 3. What the rebuild changes

| Problem today | Designed out by | Finding |
|---|---|---|
| Three email transports, one of which ignores every switch and block | One send pipeline; only Messaging may import Twilio, Resend or Microsoft Graph mail | 2.1, 4.1 |
| Two one-off scripts call Twilio directly | Scripts must call `messaging.send` | 2.1 |
| WhatsApp has weaker switches, no quiet hours, no limits | WhatsApp goes through the same checks as SMS | 2.4, 4.2, 4.3 |
| Staff, ops and recruitment texts are not logged or counted, so limits cannot see them | Every message is written to the log before the provider is called; each has an allowance | 2.3, 4.11 |
| Recipient numbers typed into code | Operational alerts go to the contacts on the one alerts screen (PL-13) | 2.3, 4.25 |
| At least nine ways to create a customer, with different defaults | One `customers.findOrCreate` | 3 |
| A STOP from an unknown number is ignored by four paths | The stop is held against the number itself and checked at send time, not at creation | 2.5, 4.9 |
| Sign-up paths switch on consent nobody gave | Creating a record never grants marketing or WhatsApp permission | 4.4, 4.5 |
| Three tests of who may be marketed to | One eligibility check for every marketing path | 4.7 |
| Staff create and import force text opt-in | Permission comes only from a recorded consent event | 4.8 |
| Three sets of promotion limits, text and email counted apart | One shared cap, one counter | 3 |
| Several overlapping reachability fields and three phone columns | One phone column; one consent history with the current state worked out from it | 6, 4.20, 4.21 |
| No way back in by text | START handling | 2.5, 4.10 |
| Queued bulk send reports "sent" before sending | One queued path with a true state for each recipient | 4.13 |
| Bulk send does not stop at the hourly limit and fails one by one | A limit pauses the queue, which resumes by itself | 4.14 |
| Bulk text may quote the sending number as the contact number | Contact details come from settings; the send is refused if missing | 4.15 |
| "both" means two different things | Two channel rules only: first that works, or every channel | 2.8, 4.18 |
| Marketing claim skips bounced only | One eligibility check covers complaint, unreachable and blocked too | 4.19 |
| A text can go out but not be logged | The log row exists first; an uncertain result is marked for review | 2.2 |
| Block list check lets mail through when it cannot read the list | Any safety check that cannot run stops the send | 2.7 |
| Wording is scattered through code | One template store with preview and checks | 3, 8.7 |
| Timings and caps are split between code, environment and database | One rules screen | 4.24 |
| Where automatic links may point | An approved list of hosts | 4.23 |
| What the audit log stores | Audit stores which fields changed, not contact values | 4.26 |
| How a phone number lookup is sent | Lookup sends the number in the request body | 4.27 |
| Inbox holds only the latest 250 | Paged inbox over all history | 4.28 |
| No age limit on messages or click addresses | Retention job | 4.29 |
| Misnamed setting and helper | Feedback page address and Google review address are separate, correctly named settings; no helper claims to add a reply line | 4.17, 4.22 |
| A "temporary" bulk send path and dead code | Not carried over (section 11) | 4.16, 5 |
| A one-off "marketing" flag did not check marketing consent | Purpose belongs to the message type, never to the caller | 4.6 |
| Recruitment texts override bad numbers | No override of stops or unreachable numbers exists | 4.12 |

## 4. Decided rules

### Customers

- **CM-1** Every path that needs a customer calls `customers.findOrCreate`, and no other code inserts a customer. (recommended default)
- **CM-2** Matching is by mobile in E.164 first, then by email in lower case, and never by name. (recommended default)
- **CM-3** A mobile number belongs to one live customer, while an email address may be shared, and an email shared by several people is never used to pick one of them. (recommended default)
- **CM-4** If the phone matches one person and the email another, the phone wins and the pair is listed for a manager to review. (recommended default)
- **CM-5** A match may fill an empty field but never overwrites a name, phone or email that is already there. (recommended default)
- **CM-6** A new phone number must be a valid number, with +44 assumed when no country code is given. (recommended default)
- **CM-7** A walk-in who gives no phone or email gets no customer record and no made-up number; the booking holds a display name only. (recommended default)
- **CM-8** An unknown first name is stored empty, shown as "Guest", and never used in a greeting. (recommended default)
- **CM-9** Deleting a customer anonymises the record, is refused while they have an upcoming booking, and keeps money records and hashed stops. (recommended default)
- **CM-10** Merging two customers keeps the strictest consent state on every channel. (recommended default)
- **CM-11** One import accepts up to 2,000 rows and grants no marketing permission. (recommended default)
- **CM-12** The "New Customer" label lasts 30 London calendar days. (recommended default)

### Consent

- **CM-13** Permission is kept separately for each channel (SMS, WhatsApp, email) and each purpose (service, marketing), as dated events that are never edited or deleted. (recommended default)
- **CM-14** Service messages may go to a contact given for a booking, order or enquiry where the service notice was shown, unless stopped, switched off or unreachable, and a reply to a message they sent us may always go unless stopped. (recommended default)
- **CM-15** A person may be sent marketing only if they ticked or said yes, or booked after being shown how to stop, and that fact is recorded against them by channel. (recommended default)
- **CM-16** Having booked before is not, by itself, permission to market. (recommended default)
- **CM-17** Email permission covered by the owner's declaration of 12 September 2026 carries over labelled as an attestation, for marketing email only, and never as an explicit opt-in. (already decided by Peter, 12 September 2026)
- **CM-76** The June 2026 legacy text marketing records, and earlier website table, event and waitlist notices that explained how to stop, count as a basis for marketing texts while keeping their own label. (already decided by Peter, decision D32)
- **CM-18** A voucher sign-up needs a marketing tick, exactly as a staff booking does. (recommended default)
- **CM-19** When staff take a booking, marketing permission is recorded only if the read-out was ticked "They said yes". (already decided by Peter, decision D32)
- **CM-20** A refusal is only reversed by a new yes from the customer, never by staff create, import, merge or a later booking notice. (recommended default)
- **CM-21** WhatsApp needs its own yes from the person, for service and again for marketing. (recommended default)
- **CM-22** STOP, STOPALL, UNSUBSCRIBE and QUIT, alone or opening a message, stop all SMS and WhatsApp to that number. (recommended default)
- **CM-23** CANCEL and END stop messages only when they are the whole message. (recommended default)
- **CM-24** NOEVENTS, NOPROMO and NOOFFERS stop marketing by text and by email, and booking messages carry on. (already decided by Peter, 27 November 2026)
- **CM-25** A clear request to stop in the person's own words stops marketing and is shown to a manager to read. (recommended default)
- **CM-26** Any text or WhatsApp opt-out also stops marketing email. (already decided by Peter, 27 November 2026)
- **CM-27** START or UNSTOP, as the whole message, turns service texts back on, and marketing needs a fresh yes. (recommended default)
- **CM-28** A stop from an unknown number or address is held against that number or address and applies to every path, including any customer created later. (recommended default)
- **CM-29** A permanent bounce, a complaint, a provider block or a manual block stops all email to that address, and a temporary bounce does not. (recommended default)
- **CM-30** A manager may lift a bounce or manual email block, and only an owner may lift a complaint block. (recommended default)
- **CM-31** An unsubscribe link opens a confirmation page and acts only when confirmed, limited to 30 tries in 10 minutes per address. (recommended default)

### Sending

- **CM-32** Every SMS, WhatsApp message and email goes through `messaging.send` or `messaging.sendBulk`. (recommended default)
- **CM-33** The four kill switches stop all SMS, event SMS, all email and all comms, are read at the moment of sending, including for operational alerts and tests. (recommended default) Nothing bypasses them. (already decided by Peter, project rule in CLAUDE.md)
- **CM-34** WhatsApp counts as a text, so the SMS, event SMS and all comms switches stop it too. (recommended default)
- **CM-35** A switch is on when set to 1, true, yes or on, in any letter case. (recommended default)
- **CM-36** Event SMS means any text about an event, an event booking or a table booking. (recommended default)
- **CM-37** A one-off message stopped by a switch is recorded as blocked and never sent later by itself, while a campaign pauses and keeps its queue. (recommended default)
- **CM-38** WhatsApp is kept as a module. (already decided by Peter, 22 December 2026)
- **CM-39** WhatsApp uses the same consent checks, quiet hours, limits and duplicate block as SMS, sends free text only within 24 hours of the person's last WhatsApp message, and otherwise uses an approved template. (recommended default)
- **CM-40** Texts and WhatsApp messages are held from 21:00 to 09:00 London time and sent at 09:00. (recommended default)
- **CM-41** A one-off text typed by staff obeys quiet hours unless a manager presses send now, which is audited. (recommended default)
- **CM-42** Operational alerts to the pub's own recipients may send at any hour. (recommended default)
- **CM-43** Service email is not held for quiet hours. (recommended default)
- **CM-44** A held message is checked again just before it goes (consent, switches, and that the booking still stands) and is cancelled if out of date. (recommended default)
- **CM-45** A guest receives at most 3 texts an hour and 8 a day, and guest texts across the pub are limited to 120 an hour. (recommended default)
- **CM-46** Staff, recruitment and operational texts are logged and limited, each under its own allowance set on the rules screen. (recommended default)
- **CM-47** The same message type to the same person about the same thing and stage is sent once in 14 days, using the London day when there is no booking or event, except that a weekly message type is keyed by week, so every Monday's invoice chase sends (IV-40). (recommended default)
- **CM-48** Each send uses one provider with no fallback to another, and marketing email uses Resend. (recommended default)
- **CM-49** Invoices, receipts and quotes are sent as Orange Jelly Limited, never as the pub. (already decided by Peter, 28 August 2026)
- **CM-50** The default channel order is email, then WhatsApp if agreed, then SMS, stopping at the first that the provider accepts. (recommended default)
- **CM-51** Parking messages go by email first and by text only when there is no email. (already decided by Peter, 24 November 2026)
- **CM-52** A caller may remove channels from a message type's list but never add one. (recommended default)
- **CM-53** A number is marked unreachable after four failed deliveries in a row, any delivery resets the count, and a number the provider refuses outright is marked at once. (recommended default)
- **CM-54** Private hire deposit, balance and cancellation messages send automatically, and any message type not marked automatic waits for approval. (already decided by Peter, 26 October 2026)

### Marketing

- **CM-55** A person receives at most two marketing texts (SMS and WhatsApp together) in any rolling 30 days and at most one marketing email in any rolling 7 days, counted once across campaigns, event promotions, bulk sends and win-back. (recommended default)
- **CM-56** A person receives at most one marketing text on one London day. (recommended default)
- **CM-57** The monthly round-up email is neither blocked by the email cap nor counted in it. (already decided by Peter, 9 September 2026)
- **CM-58** Marketing texts go from 09:00 to 21:00 and marketing email from 09:00 to 18:00 London time, on weekdays for business contacts and any day for guests. (recommended default)
- **CM-59** A campaign is approved against a fixed copy of its wording and a recipient count, and any change needs approval again. (recommended default)
- **CM-60** Every bulk send is queued, with up to 500 recipients per bulk text and 160 characters for win-back. (recommended default)
- **CM-61** A business contact gets marketing only after being marked eligible, and never if on the do not contact list. (recommended default)
- **CM-62** Return-visit emails are held while the kitchen is closed for a long spell or opening hours cannot be read. (recommended default)
- **CM-63** The email-capture text carries no opt-out line. (already decided by Peter, 20 August 2026)

### Reviews, links, records

- **CM-64** A review request goes only after a person's first ever visit, across events, tables, private hire and parking, and never to someone who has already clicked one. (recommended default)
- **CM-65** A table review request needs the party to have been seated, goes at least 4 hours after the start, between 09:00 and 20:59, and lapses after 7 days. (recommended default)
- **CM-66** Every review request points at the feedback page, which offers Google and private feedback equally whatever the rating. (recommended default)
- **CM-67** Feedback takes a rating of 1 to 5, keeps contact details only with consent, and accepts 10 submissions an hour per address. (recommended default)
- **CM-68** Short links made by signed-in staff may point to any web address. (already decided by Peter, 16 November 2026)
- **CM-69** Links made automatically may point only to approved hosts. (recommended default)
- **CM-70** Creating a link to a destination that already has one returns the existing link. (recommended default)
- **CM-71** After 30 unknown codes in an hour from one address, further tries are refused. (recommended default)
- **CM-72** Message text and attachments are removed after two years while the record of the send is kept. (recommended default)
- **CM-73** Click IP addresses are removed after 90 days while the click is kept. (recommended default)
- **CM-74** Only figures the provider reports are stored as message cost, never an assumed price. (recommended default)
- **CM-75** A weekday in a message is produced from the date, and typed wording that names a weekday that does not match its date cannot be sent. (recommended default)
- **CM-77** A person may deliberately send a message again with the one command `messaging.sendAgain`, which is audited, links to the original and still passes every check except the duplicate block, while automatic duplicates stay blocked. (recommended default)

## 5. States and life cycle

### Consent, per person, per channel

| Purpose | State | Meaning | Moves to |
|---|---|---|---|
| Service | not_set | No notice shown yet; nothing sends | allowed |
| Service | allowed | Booking messages may go | stopped, off |
| Service | stopped | They asked us to stop | allowed, only by START or their own new yes |
| Service | off | Switched off by staff | allowed, by staff with a reason or a new booking notice |
| Marketing | none | Never asked | allowed, refused |
| Marketing | allowed | Basis recorded: explicit, soft opt-in, legacy text record (CM-76) or attested (email) | refused |
| Marketing | refused | They said no | allowed, only by their own new yes |

Unreachable and blocked are facts about a number or address, not consent. They stop sending on that address. A new number or address starts clean, but stops already held against it still apply.

### Message

`requested` then one of `blocked` (reason recorded: switch, consent, no route, limit, duplicate, check failed, invalid content), `awaiting_approval`, `held` (quiet hours or a set time), or `queued`. Then `sending`, then `sent`, then `delivered`, `failed`, `bounced` or `complained`. `cancelled` applies to anything not yet sending. `needs_review` applies when the provider may have accepted it but we cannot tell; it is never resent automatically. A blocked, failed or needs_review message can be retried (as a new linked message) or dismissed by a manager. Inbound messages are `received`, then `unread` or `read`, and unknown senders are `unmatched`, `linked` or `ignored`.

### Campaign and recipient

Campaign: `draft`, `scheduled`, `sending`, `paused`, `completed`, `cancelled`. Recipient: `pending`, `sending`, `sent`, `failed`, `skipped` (with reason), `needs_review`. A claim not finished within 10 minutes is released; one older than 24 hours becomes `needs_review`.

### Feedback

`new`, `in_progress`, `resolved`, `dismissed`.

## 6. Data

All times carry a time zone. All status columns are fixed lists enforced by the database. Money is whole pence (DB-2). A provider's reported cost is treated as a rate under DB-2: it is kept with its currency and unit as reported, so it may hold fractions of a penny, and any total is whole pence.

| Table | Purpose | Key columns | Old tables folded in |
|---|---|---|---|
| customers | One record per person | id, first_name, last_name, mobile_e164 (unique among live rows), email, internal_notes, is_placeholder, merged_into_id, anonymised_at, source, stripe_customer_id | customers (identity fields) |
| consent_events | Permanent consent history | id, customer_id (may be empty), address_hash, channel, purpose, action, basis, source, wording_key, wording_text, actor, occurred_at | customer_consents; consent flags on customers |
| consent_current | View worked out from consent_events | customer_id, channel, purpose, state, basis | opt-in, opted-out and status columns on customers |
| suppressions | Stops and blocks by hashed address | channel, address_hash, scope (all, marketing), reason, source, created_at, lifted_at, lifted_by | customer_contact_suppressions, email_suppressions, marketing_do_not_contact |
| address_health | Delivery facts per number or address | channel, address, failures_in_a_row, unreachable_at, reason, last_delivered_at, last_inbound_at | failure and deactivation columns on customers |
| customer_labels, label_assignments | Manual and automatic labels | label, rule, customer_id, automatic, assigned_at | customer_labels and assignments |
| customer_scores (views) | Scores and category figures, rebuilt nightly | customer_id, score, category, figures | customer_scores, customer_category_stats, no_show_count (worked out from bookings) |
| message_types | What may be sent and how | key, module, purpose (service, marketing, staff, recruitment, operational), channels, channel_rule, timing, approval_needed, allowance, event_scoped, cap_exempt | routing matrix and policy flags in code |
| message_templates | Versioned wording | type_key, channel, version, subject, body, variables, provider_template_id | event_message_templates, message_templates, wording in code |
| messages | Every message in and out | id, direction, type_key, channel, customer_id, recipient_kind, address, subject_kind, subject_id, template_version, body, state, reason, dedupe_key, scheduled_for, provider, provider_message_id, cost, sender_identity, actor, read_at, triage_state, legacy_source, legacy_id | messages, email_messages, unmatched_communications, private_booking_sms_queue, invoice_email_logs, invoice_emails, parking_booking_notifications, sms_promo_context, promo_sequence, notification_deliveries |
| message_events | Provider callbacks and attempts | message_id (may be empty), provider, event, provider_event_id, raw, occurred_at | message_delivery_status, email_webhook_unmatched, email_link_clicks, notification_attempts, webhook_logs (messaging rows) |
| message_attachments | Files on messages | message_id, file reference, name, type | attachment data on messages |
| campaigns, campaign_recipients | Bulk text and email sends | type_key, channel, audience rule, content hash, approved_count, holdout_percent, state; recipient, message_id, state, skip_reason | marketing_campaigns, marketing_campaign_recipients, marketing_conversions (as campaign_conversions) |
| business_contacts, contact_imports | Business marketing list | email, organisation, eligibility, state; batch and row results | business_contacts, marketing_import_batches, marketing_import_rows |
| unsubscribe_tokens | Links in sent emails | token_hash, recipient, expires_at | email_unsubscribe_tokens |
| short_links, short_link_codes, short_link_clicks, short_link_daily_stats | Links, every code and alias, clicks | link: destination, name, expires_at, created_by, archived_at; code (unique), link_id; click: ip (90 days), host, at | short_links, short_link_aliases, short_link_clicks, short_link_daily_stats, short_link_legacy_reports |
| feedback | All private feedback | source (public page, private hire), booking kind and id, rating, text, contact, status, staff_notes | review_feedback, feedback |
| review_requests | One row per ask | customer_id, visit kind and id, message_id, clicked_at | review timestamps on bookings, table_bookings, private_bookings |

Settings (caps, windows, limits, sender identities, approved link hosts, feedback and Google addresses, marketing pause) live in the shared settings store and replace marketing_settings; operational alert phone numbers and addresses are the ones on the alerts screen (PL-13), and this module holds none of its own. Job and idempotency records belong to the shared scheduler and command layer.

## 7. Commands and screens

### Customers commands

| Command | Does | Default permission |
|---|---|---|
| `customers.findOrCreate` | The only way to create a customer | staff |
| `customers.get`, `customers.search`, `customers.lookupByContact` | Read | staff |
| `customers.update`, `customers.addNote` | Edit | staff |
| `customers.recordConsent` | Add a consent event | staff |
| `customers.import` | Bulk create | manager |
| `customers.merge` | Join duplicates | manager |
| `customers.anonymise` | Erasure | owner only |
| `customers.export` | One person's data and consent history | manager |
| `customers.setLabel`, `customers.manageLabelRules` | Labels | manager |

### Interface for finding or creating a customer

```
customers.findOrCreate({
  phone?, email?, firstName?, lastName?,
  source,                      // fixed list: booking kind, staff, import, voucher, parking, inbound, interest, till, agent
  consent?: [{ channel, purpose, action, basis, wordingKey }]
}) -> { customerId, created, matchedOn: 'phone' | 'email' | 'none', review?: 'phone_email_mismatch' | 'shared_email' }
   or { error: 'no_contact' | 'invalid_phone' | 'invalid_email' | 'unavailable' }
```

- At least one of phone or email is required.
- It runs inside the caller's transaction, and two calls with the same number give one record.
- Consent is added only from the `consent` list, with the wording looked up from `wordingKey`.
- An error must be shown to the user by the caller, with a way to contact the pub. It never fails silently.

### Messaging commands

| Command | Does | Default permission |
|---|---|---|
| `messaging.send` | One message of a declared type | as the calling command |
| `messaging.sendManual` | Staff-written message or reply to one person | staff |
| `messaging.sendNow` | Override quiet hours on a held manual text | manager |
| `messaging.sendBulk` | Queue a bulk text or event audience | manager |
| `messaging.approve`, `messaging.cancel`, `messaging.retry`, `messaging.dismiss` | Manage waiting and failed messages | manager |
| `messaging.sendAgain` | Send a sent message again on purpose (CM-77) | manager |
| `messaging.markRead`, `messaging.linkSender`, `messaging.ignoreSender` | Inbox work | staff |
| `messaging.saveTemplate`, `messaging.sendTest` | Wording | manager |
| `messaging.campaigns.save`, `.test`, `.approve`, `.schedule`, `.pause`, `.cancel` | Campaigns | manager (approve and schedule: owner only) |
| `messaging.contacts.import`, `messaging.contacts.setEligibility`, `messaging.contacts.unsubscribe` | Business contacts | manager |
| `messaging.liftBlock` | Lift an email block | manager (complaint: owner only) |
| `messaging.shortLinks.create`, `.update`, `.archive`, `.delete` | Links; a link that has been used is archived, never deleted, and `.delete` removes only one never used | manager |
| `messaging.feedback.submit` | Public feedback | public, rate limited |
| `messaging.feedback.update` | Status and notes | manager |
| `messaging.reviews.recordClick` | Note a review link click | guest link |

### Interface for sending a message

```
messaging.send({
  type,                        // key in message_types; sets purpose, channels and timing
  to: { customerId } | { businessContactId } | { personId } | { candidateId }
    | { externalContact: { module, id } } | { inboundMessageId } | { role },
  data,                        // values the template needs; checked before anything else
  subject: { kind, id },       // booking, event, invoice and so on
  stage?,                      // for repeats, such as reminder 1 and reminder 2
  channels?,                   // may only narrow the type's list
  sendAt, attachments, cc      // all optional
}) -> { messageId, state: 'sent' | 'queued' | 'held' | 'awaiting_approval' | 'blocked', channel?, reason? }
```

- There is no raw phone number or email input and no flag that skips a check. Every recipient is a stored record: a customer, a named contact kept by another module (such as an Orange Jelly client), the sender of an inbound message, or a named role. Stops and blocks apply to all of them.
- The request is saved in the same transaction as the change that caused it, so neither is lost.
- A message type registers a `stillValid(subject)` check, used at the moment of dispatch.
- Failure and delivery results are published so the calling module can react, for example to flag "phone this guest".
- `messaging.cancelFor(subject)` cancels everything not yet sent about a cancelled or moved item.
- Inbound replies are offered to registered reply handlers (for example, Events handles a seat number, up to 6 tickets, EV-25) after opt-out and START checks.

### Order of checks

1. Content renders cleanly. 2. Kill switches. 3. Suppressions and consent for the purpose. 4. Address health. 5. Duplicate. 6. Marketing cap (marketing only). 7. Rate limit. 8. Timing. 9. Write the log row. 10. Call the provider. Switches, consent and timing are checked again at dispatch for anything that waited. A check that cannot run stops the send.

### Screens and public pages

Screens: customer list, customer record (details, bookings, thread, consent, labels, notes), import, duplicates, insights, inbox, holding queue, bulk send with true progress, campaigns, business contacts, templates and message types, failed and waiting messages, messaging health, short links, feedback inbox, labels.

Public pages: unsubscribe, feedback, review redirect, email capture, event interest sign-up, short link redirect on `l.the-anchor.pub`, `the-anchor.pub/l/:code` and `vip-club.uk` (with its retirement notice page).

Provider webhooks: Twilio (delivery and inbound) and Resend (delivery, inbound email), both signature checked, safe to receive twice, and moved as in section 10 (SW-23). Resend events for other Orange Jelly apps sharing the account are set aside.

## 8. Messages and scheduled jobs

### Message types owned here

| Type | Purpose | Channels | Timing |
|---|---|---|---|
| Staff manual message or reply | service | the channel chosen | quiet hours for texts |
| Bulk text, win-back | marketing | SMS | marketing window, cap |
| Email campaign | marketing | email | marketing window, cap |
| Email capture | marketing | SMS | marketing window, cap |
| Review request (event, table, private hire, parking) | service | email, then SMS | CM-64 and CM-65 |
| New feedback alert | operational | email to manager | at once |
| Written opt-out alert | operational | email to manager | at once |
| Email system fault alert | operational | SMS to the operations alerts address on the alerts screen (PL-13), once an hour per reason | any hour, still subject to kill switches |

Booking, payment, rota, invoice, recruitment and other messages are declared by their own modules in the same `message_types` table.

### Scheduled jobs (UK clock time, every run recorded and watched)

| Job | When | Does |
|---|---|---|
| Dispatch held and queued messages | every minute | Sends what is due |
| Campaign dispatch | every 5 minutes | Claims and sends in batches, releases stale claims |
| Delivery reconcile | every 15 minutes | Asks the provider about messages with no final state |
| Review requests | every 15 minutes | Raises eligible asks |
| Labels and scores | nightly | Rebuilds figures, applies and expires labels |
| Messaging health check | daily 08:30 | Alerts on three or more failed sends in a day, stuck queues, silent webhooks |
| Retention | weekly | CM-72 and CM-73 |

### When a provider fails

- Refused credentials: queued work holds without using up its attempts, the health banner shows on every messaging screen, and the fault alert goes out.
- "Too many requests": two further tries, then held for later.
- A failed message appears in the failed list with its reason and on the record it belongs to.
- An unlogged send is impossible by design; an unknown outcome is `needs_review`.

## 9. Links to other modules

| Module | Link |
|---|---|
| Table bookings, events, private hire, parking | Use `findOrCreate` and `send`; supply visit and seating facts for reviews; hold no copy of name, phone, email or consent |
| Events | Decides who to invite and when; Messaging applies consent, cap and timing |
| Vouchers | Uses `findOrCreate` with a marketing tick (CM-18) |
| Payments | Owns money; receipt and payment-link messages are its message types |
| Orange Jelly, invoicing | Sends through Messaging with the Orange Jelly identity; its client contacts stay in its own books |
| Recruitment, rota, employees | Send to `candidateId` or `personId` under their own allowance |
| Till | Operational alerts through `send` to a named role; customer lookup through `lookupByContact` |
| Public website | Creates customers and consent only through this app's API, sending the notice key it showed |
| AI agent bridge | Same commands and permissions as the screens |

The website holds a copy of the consent wording today. In the rebuild this app is the source: each wording has a key, and changed wording gets a new key so old consents still point to what was read.

## 10. Moving the history across

Everything is carried (already decided by Peter, 22 December 2026). Every moved row keeps its old id and source table.

| Data | Rule |
|---|---|
| Phone | `mobile_e164`, else normalise `mobile_number`, else `mobile_number_raw`; values that will not normalise are kept in a note field on the record and cannot be messaged |
| Duplicate numbers | Oldest record holds the number; others are listed for merge and lose no history |
| Placeholder walk-ins | Kept, flagged, hidden, with the fake +447000 numbers removed |
| "Unknown" history-import records | Kept, flagged for tidy-up, names left empty, numbers stay switched off |
| Consent ledger rows | Carried exactly, with their wording and version; old wording is never rewritten |
| June 2026 `legacy` SMS marketing rows | Carried as basis legacy, never as explicit, for marketing texts only (CM-76) |
| Website table, event and waitlist service-notice rows from before soft opt-in rows were written | Carried as soft opt-in for marketing texts (CM-76); staff, private hire and parking service rows give none |
| Flags with no ledger row | A "no" or opt-out is carried as refused; a "yes" is carried as `legacy_unproven`, which permits no marketing |
| Voucher sign-ups with no consent record | Not upgraded: marketing state is none |
| `whatsapp_opt_in` set without asking | Not carried as permission; only a recorded yes counts |
| Soft opt-in | Allowed only where a stored row or stored notice key shows how to stop was told; never worked out from booking count |
| 12 September 2026 attestation rows | Carried as attested, email marketing only (CM-17) |
| `sms_opt_in` false, no stop | Service state not_set |
| Deactivated or invalid numbers and addresses | Stay unreachable, with date and reason; failure counts carried |
| Opt-outs and hashed stops | Loaded before any other data and before any sending is enabled; hashes must use the same method or be recomputed from source rows |
| Messages | All channels into one table, keeping Twilio SIDs and Resend and Graph ids, so late callbacks and re-imports match and nothing is duplicated; where `status` and `twilio_status` disagree, the provider's latest wins |
| Old cost figures | Carried as reported; assumed per-segment estimates are marked as estimates |
| Waiting and queued messages | On a switch day, messages already queued for a later time are moved into the new queue and keep their due time; nothing queued is cancelled silently, and nothing already sent is replayed |
| Campaign claims in flight | Campaigns are paused before the move; unsent recipients stay pending, uncertain ones needs_review |
| Short links | Every code, alias, expiry and click moves unchanged; all three link hosts keep resolving from the first minute |
| Unsubscribe, email capture and guest tokens already sent | Keep working until their original expiry |
| Feedback | Both tables into one, with source recorded |
| Review history | Past asks and clicks loaded, so no one is asked again |

Waves (overview section 9): Messaging is built in wave 0 and until wave 3 serves only the modules already moved. Consent changes are dated events (a stop, or a stop lifted). From wave 0 both apps copy each other's events every few minutes, and each applies the latest event for a number or address, so a lifted stop is not restored (SW-18). The old app stays the master for guest marketing consent, and keeps sending its own guest messages, until wave 3, when customers, consent, history, links, feedback and campaigns move on one morning.

Order in the wave 3 move: stops and blocks, customers, consent, messages, links, feedback, campaigns. Before guest sending is turned on, a report compares counts per table and lists anyone whose marketing permission is wider in the new system than in the old: that list must be empty. Retention (CM-72) first runs only after the module is signed off. From wave 0 the new Messaging module receives every delivery report and inbound message, keeps those for messages it sent and passes the rest, including every inbound guest text, to the old app until wave 3 (SW-23). In wave 3 the passing on stops, and the old system's guest senders are switched off in that same step so nothing is sent twice.

## 11. Retired

- `sendInternalReminder` and the direct Graph mail send in `microsoft-graph.ts`.
- One-off scripts that call Twilio directly.
- `skipMessageLogging`, `skipQuietHours`, `skipSafetyGuards`, `allowTransactionalOverride` and `createCustomerIfMissing` send options.
- Separate senders: the event guest sender, private hire messenger and SMS queue, table guest messages, parking customer message, thread reply and `sendSms` action.
- Both bulk paths, `sendBulkSMSAsync`, `background-jobs.ts`, `sendSimpleEmail`, the diagnose messages action, the unused `both` policy and delayed fallback field.
- The second copy of the failure counting and of the delivery job code.
- All other customer creation paths, including the database fallback in private hire creation and the fake walk-in numbers.
- The 2 per 14 days, 2 per 30 days, 1 per 2 days and per-campaign cap variants, replaced by CM-55 and CM-56.
- Environment flags for promotion timing, safety limits, safety guards on or off, missing-table bypass and `MARKETING_SEND_ENABLED` (now a rules screen pause). The four kill switches stay.
- The message history import screen, once history has moved.
- `register_guest_transaction` and `create_parking_booking` database functions.
- Contact details typed into code, including the mobile number for food order alerts, which uses the operations alerts contact on the alerts screen (PL-13).
- Old columns: the extra phone columns, parallel status and failure fields, and duplicate provider id, status and price columns.

## 12. Acceptance checks

1. A build check fails if Twilio, Resend or Graph mail is imported outside Messaging, or a customer is inserted outside Customers.
2. Every template for every channel is rendered with fixture data, and the check fails on `undefined`, `null`, `Invalid Date`, `NaN`, a zero amount or an unfilled variable; a message with any of these is blocked at send time too.
3. A weekday named in a message is checked against its date; a mismatch blocks the send and the template save.
4. With each kill switch on in turn, every message type on every affected channel records blocked and no provider is called, including alerts, tests, campaigns, retries and held messages.
5. A text requested at 23:00 London is held to 09:00 in both summer and winter, with tests run in London and UTC time.
6. A STOP from an unknown number, followed by creating that customer through each source, results in no SMS or WhatsApp.
7. NOEVENTS stops marketing text and email and still allows a booking confirmation; START restores service texts only.
8. No source of `findOrCreate` grants marketing or WhatsApp permission without a consent entry.
9. Two requests at the same moment for the same new number give one customer, and for the same message give one send.
10. A third marketing text within 30 days, or a second marketing email within 7 days, is refused whichever path asks, except CM-57.
11. A person with a past booking but no recorded basis is not in any marketing audience.
12. A failing provider is visible to staff: with Twilio, Resend or Graph made to fail, the message shows failed, the health banner appears and an alert is raised.
13. A broken database or safety check during a send or a customer create shows the user an error and sends nothing.
14. A queued bulk send shows queued, sent, skipped and failed counts that add up to the recipient count, and never shows sent before the provider accepts.
15. A held message for a cancelled booking does not go.
16. Every old short code, alias and unsubscribe link in a sample from each host still works after the move.
17. A late delivery callback for a migrated message updates that message.
18. A second visit raises no review request, whichever kind the first visit was.
19. A feedback submission or unsubscribe with a failing dependency shows the person an error and a fallback, and a review link click still reaches the review page with the failure logged.
20. After retention runs, no message text older than two years and no click IP older than 90 days remains, and counts are unchanged.
