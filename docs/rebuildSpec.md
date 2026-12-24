# Anchor Management Tools: rebuild specification

Written 22 December 2026 from an end to end review of the live app at commit `c411be098`, the live database, the website, the till and the project's history. This file is the overview: why, the decisions, the architecture, the new database, the contracts with the website and till, how the history moves, the switch-over and the build order. Each module has its own chapter in `docs/rebuildSpec/`.

## How to read this

- Every rule is stated as decided. Rules carry a number (for example `TB-12`, `PL-4`). To change one, quote its number.
- Each rule ends with where it came from: "already decided by Peter" with a date, "recommended default" (a choice made for you during this review, which you can override), "needs the accountant" (a recommended default that should be confirmed with the accountant before it is built), or "for the till" (a rule the till carries after the menu handover).
- There are 739 numbered rules: 74 already decided by Peter, 580 recommended defaults, 65 that need the accountant and 20 that the till carries after the menu handover.
- The ten review reports behind this spec are kept privately on Peter's machine and are not part of this repository. They hold the evidence, with file and line references, for every problem named here.

| Chapter | File | Rule prefix |
|---|---|---|
| Overview, platform, data, switch-over | `docs/rebuildSpec.md` (this file) | PL, DB, XS, SW |
| Table bookings, deposits, hours, front and back of house | `docs/rebuildSpec/tableBookings.md` | TB |
| Events, tickets, door, waiting list | `docs/rebuildSpec/events.md` | EV |
| Private hire, signing, booking portal, parking | `docs/rebuildSpec/privateHire.md` | PH |
| Customers and messaging | `docs/rebuildSpec/customersAndMessaging.md` | CM |
| People, rota, timeclock, payroll, recruitment, checklists, maintenance | `docs/rebuildSpec/peopleAndRota.md` | PR |
| Payments, vouchers, cashing up, MGD, mileage, the financial picture | `docs/rebuildSpec/moneyAndFinance.md` | FN |
| Invoicing, quotes, receipts, expenses, Orange Jelly work | `docs/rebuildSpec/invoicingReceiptsAndOrangeJelly.md` | IV, RC, OJ |
| Menu handover to the till | `docs/rebuildSpec/menuHandoverToTill.md` | MN |

## 1. Why rebuild

The app works and is used every day. It has also grown by accretion for 21 months, and the review measured the cost.

| Measure | Today |
|---|---|
| Commits since 29 March 2025 | 3,995, of which about 1,516 (38%) are fixes |
| Screens, API routes, server action files (in `src/app/actions`) | 220, 358, 156 |
| Source | about 3,170 files and 735,000 lines; 86 hand-written files over 1,000 lines |
| Database | 338 tables, 537 functions, 246 triggers, 557 row security policies, 857 migration files |
| Tables that are empty, or have had nothing new in 90 days | 57 and 76 |
| Scheduled jobs | 62, of which 22 are watched |
| Environment variable names | about 215 |
| Files using the unrestricted database client | about 490 outside tests |

The fixes cluster where one rule has several homes. The clearest cases:

- Four ways to create a table booking, and the booking engine running in production is not the one in the repository (it was patched in place).
- Nine ways to create a customer, with different consent defaults.
- Three different tests for "may we market to this person", and three sets of promotion limits.
- Payments spread over at least seven tables, with deposits also written on booking rows. Money is pounds in most tables and pence in others.
- About 40 slightly different permission helpers, and audit logging added by hand in each action.
- Booking rules typed separately into the website and the app, so the same fault has been fixed twice on four occasions.
- About 150 operating rules that nobody ever decided, so each path made up its own answer.
- Switches on the main settings screen that save but that nothing reads.

A rebuild is justified because these are faults of structure. Fixing them one at a time is what the last 1,516 fix commits have been.

## 2. Decisions made by Peter on 22 December 2026

1. This is a real rebuild: a new codebase, not a tidy-up of the old one.
2. Stay on Next.js, Supabase and Vercel.
3. Orange Jelly's client work stays in the app as a separate business area. The Anchor and Orange Jelly both trade through Orange Jelly Limited and the books merge outside the app; inside the app they are kept apart so each can be seen on its own. Peter must be able to log hours, produce invoices and time cards.
4. Every module that exists today is kept. The gain comes from removing duplication and from modules referring to each other. Finance is the named example: cashing up, machine games duty and the rest should be brought together and cross-checked so there is one view of how the business is doing.
5. Menu management leaves this app completely. The till takes it over, and that work is scoped here (menu handover chapter).
6. Peter and Billy are owners with unrestricted access to everything. What a manager and staff can do is worked out later.
7. A brand new database, with all history carried across.
8. Small undecided rules are written into this spec as recommended defaults that Peter can override by number.

## 3. Design principles

These come straight from the causes of the 1,516 fixes. Every chapter follows them.

1. **One home per rule.** Each business rule (a deposit, a refund band, a capacity, a cut-off) is written once and used by staff screens, public pages, the website, the till, scheduled jobs and the AI agent.
2. **One way to do each thing.** One create, one change and one cancel per kind of record, whoever is asking. The caller says who they are (guest, staff, till, job, agent); the rule decides what that caller may skip.
3. **One owner per fact.** A fact is stored in one table and edited in one place. Everything else refers to it. No copies of paid amounts, contact details, hours or prices.
4. **One money ledger.** Every payment and refund, for every product and provider, in whole pence.
5. **One message pipeline.** Every email, text and WhatsApp message goes through it, so consent, quiet hours, limits and the kill switches cannot be missed.
6. **One clock.** One date module. UK calendar dates are their own type. Jobs run on UK clock time all year.
7. **Permission and audit by construction.** Code that changes data cannot exist without a declared permission, and its audit entry is written for it.
8. **Fail closed, and say so.** A public booking, enquiry, payment or sign-up that cannot complete shows the person an error and a fallback, and raises something a manager will see. A fault is never reported as "no availability".
9. **Nothing on screen that does nothing, nothing decided that is not on a screen.** Every switch and figure the owners may want to change is on a settings screen and is read by the code. Environment variables hold only secrets and the emergency stops.
10. **Decisions are recorded once.** This spec is the record until the build starts; after that each module's rules live on its rules screen and in one short decisions file.
11. **Small files.** No hand-written file over 500 lines without a stated reason.
12. **Read how the business works before coding it.** Pay, contracts, licences and paper forms are read first and quoted in the plan (lessons of 13 October and 4 November 2026).

## 4. Scope: every module, and what changes

All modules are kept. "Reshape" means the same job with one path and decided rules. "Merge" means it joins another module's data. "Move" means another system takes it.

| Area | Today | In the rebuild | Chapter |
|---|---|---|---|
| Table bookings, deposits, Christmas and group bookings | 4 create paths, cancellation differs by route, 499 past bookings still "confirmed" | Reshape: one booking engine, one life cycle, deposits read from the ledger | TB |
| Front of house, back of house, table plan, pacing | Screens with their own logic (one route is 1,981 lines) | Reshape: screens call the same commands as everyone else | TB |
| Hours, special hours, service slots | Five tables; website builds its own slots on top | Merge into one hours and capacity model; the app answers with finished times | TB |
| Events, tickets, door kiosk, check-in | Capacity box ignored on table nights, "Sold out" does not block, door skips capacity | Reshape: one booking command for every channel, capacity always means something | EV |
| Waiting list | Screens removed, code and tables remain, never used | Keep as a small working feature | EV |
| Private hire | "Draft" means four things; three writers for contract acceptance | Reshape: enquiry is its own state, one deposit record, one acceptance record | PH |
| Document signing | New and in use | Keep as a shared service used by private hire and onboarding | PH |
| Parking | 17 bookings in a year; payment confirmation has two paths that behave differently | Keep, reshaped onto the shared payment and message paths | PH |
| Customers | 9 create paths, 4 status columns, 3 suppression lists | Reshape: one find-or-create, one consent ledger | CM |
| SMS, WhatsApp, email, inbox, marketing | One SMS transport with about 40 call sites; three email transports with about 96; not every path goes through the safety layer | Reshape: one pipeline, one message type table | CM |
| Short links, reviews and feedback | Working | Keep, owned by messaging | CM |
| Employees, onboarding, recruitment | Leavers cannot be rehired; recruitment dashboard is one 3,726 line file | Reshape: one employment life cycle with rehire | PR |
| Rota, leave, timeclock | Shift changes after approval do not always clear it | Reshape: one acceptance rule, a personal PIN for each person with a lockout | PR |
| Payroll | Hourly rate worked out four ways | Reshape: one pay engine; a sent pay run is frozen | PR |
| Staff portal, training | Working, training is new | Keep | PR |
| Checklists, maintenance | Checklists well used; maintenance is owner only so staff cannot report a fault | Keep; staff can report faults | PR |
| Payments (PayPal, Stripe for till phone payments) | 7 payment tables, 5 reconciliation jobs, 5 webhook addresses | Merge into one ledger, one webhook per provider, one reconciliation job | FN |
| Vouchers | Working, in pence already | Keep, one service for web, front of house and till | FN |
| Cashing up, MGD, mileage, targets, P&L, insights, weekly report | Separate modules; P&L mixes figures with and without VAT | Merge into one finance area built on a trading day record, with cross-checks | FN |
| Invoices, quotes, credit notes, recurring | Statuses stored that should be worked out; a recurring invoice can be created twice | Reshape: paid and overdue derived from the ledger | IV |
| Receipts and expenses | The Anchor and Orange Jelly mixed | Reshape: every line carries its business | RC |
| Orange Jelly projects, time and billing | Billing run is one 4,031 line file; editing time re-prices it | Reshape: one pricing function, entries keep their price | OJ |
| Menu management (dishes, recipes, allergens, GP) | In this app | Move to the till; the app serves a read-only published copy to the website | MN |
| Roles, users, settings, audit log, API keys | 40 gate helpers, dead settings, hidden settings with no screen | Reshape: see section 5 | PL |
| AI agent bridge (MCP) | 936 actions exposed | Keep at full owner power (decided 10 November 2026), now through the same command layer | PL |
| Scheduled jobs and queue | 62 jobs, 22 watched, 3 queues (2 dead) | Merge into one scheduler and one queue | PL |

Not modules today, so not carried: the nine empty loyalty tables and the two webhook tables. They have no screen and no code that uses them. Their (empty) structure is archived with the old database.

## 5. Architecture

### 5.1 Stack

Next.js App Router, React, TypeScript strict, Tailwind CSS v4, Supabase (Postgres, Auth, Storage), Vercel. Vitest in both the Europe/London and UTC zones. The existing design system in `src/ds` is finished and is carried across as it is; no screen is restyled as part of the rebuild.

### 5.2 Code layout

One folder per module. A module owns its tables and is the only code that writes to them.

```
src/
  modules/
    <module>/
      rules/      the business rules, pure functions, no database
      commands/   every change to this module's data
      queries/    every read
      schema/     input shapes (Zod) and status lists
      messages/   the message types this module declares
      jobs/       scheduled work, calling commands
      ui/         components for this module
  platform/       gate, audit, settings, scheduler, queue, dates, files, errors
  app/            routes only: pages, API routes and public pages that call queries and commands
  ds/             the design system
contract/         the versioned API contract shared with the website and till
```

Lint rules enforce the boundaries: only `commands/` and `queries/` may touch the database client; a module may not import another module's `commands/` internals, only its published interface; nothing outside `modules/messaging` may import Twilio, Resend or Microsoft Graph; nothing outside `modules/payments` may import PayPal or Stripe; nothing outside `platform/dates` may format a date or work out "today".

### 5.3 Commands

Every change is a named command built with one wrapper. A command declares, in one place:

- its input shape;
- who may call it (see 5.4);
- the work, inside one database transaction where the change spans tables;
- what it audits (written automatically, with the caller, the record and before and after values);
- an idempotency key for anything a caller may retry.

Screens call commands as server actions. API routes, webhooks, jobs, the till and the AI agent call the same commands. A command returns `{ success, data }` or `{ success: false, code, message }` with one fixed list of error codes.

### 5.4 Who may call: the gate

Each command and each query names one or more gates:

| Gate | Who |
|---|---|
| `permission(module, action)` | a signed-in user whose role grants it |
| `apiScope(scope)` | the website, the till or another keyed caller |
| `guestToken(kind)` | a guest holding a signed link for one record |
| `public(rateLimit, botCheck)` | anyone, with a stated limit and a bot check where there is a form |
| `job` | the scheduler |
| `webhook(provider)` | a provider, after its signature is checked |

A test lists every route, command and query with its gate and fails the build if one has none. There is one rate limiter with a shared store.

### 5.5 Platform rules

- **PL-1** Roles are owner, manager and staff, plus the shared front of house login and the till. (recommended default)
- **PL-2** Owners (Peter and Billy) may do everything, by one rule in one place that every gate uses. (already decided by Peter, 22 December 2026)
- **PL-3** Until manager and staff permissions are worked through, each command carries the default named in its chapter, and all defaults are shown on one roles screen where an owner can change them. (recommended default; that manager and staff permissions come later was decided by Peter, 22 December 2026)
- **PL-4** No rule is tied to a role name in code. "Owner only" is a permission like any other, so maintenance, GDPR tools and similar stop being special cases. (recommended default)
- **PL-5** Every change to data is written to the audit log automatically, with no exceptions, including changes made by jobs, the till and the AI agent. (recommended default)
- **PL-6** The unrestricted database client is used only inside the command and query layer. Row security stays switched on for every table as a second lock, denying by default. (recommended default)
- **PL-7** Owner and manager accounts use a second sign-in step (a code from a phone). (recommended default)
- **PL-8** Office sessions sign out after a period with no use, set on the settings screen. The till, the timeclock kiosk and the front of house tablet do not. (recommended default)
- **PL-9** Passwords have one rule, checked on the server. (recommended default)
- **PL-10** After signing in, a person is only ever sent to a page on this app. (recommended default)
- **PL-11** The settings that do nothing today (online bookings, SMS notifications, auto confirm, default party size, booking length, advance days, deposit amount, minimum group size, currency, reminder hours, admin and copy email) are removed. Where the business needs one, it returns as a working rule in its module. (recommended default)
- **PL-12** Every hidden switch becomes visible on a settings screen: the 15 message switches, the website switches, deposit periods, party limits and the rest. (recommended default)
- **PL-13** Every "where alerts go" address and phone number is set on one screen and nowhere else: manager, owner, money alerts, operations alerts and the payroll accountant. A module names which of these an alert goes to; it never holds an address of its own. No address or phone number is typed into code or given a setting of its own elsewhere. (recommended default)
- **PL-14** The four emergency stops (all SMS, event SMS, all email, all comms) stay as environment variables read at send time, and are shown read-only on the settings screen so anyone can see their state. (recommended default)
- **PL-15** Scheduled jobs follow UK clock time all year. (recommended default)
- **PL-16** Every scheduled job is recorded and watched: a job that fails, or does not run when due, raises an alert. (recommended default)
- **PL-17** The AI agent bridge keeps full owner power, acts only as Peter, and the `*` key wildcard never grants it. (already decided by Peter, 10 November 2026)
- **PL-22** The AI agent bridge reaches data only through commands and queries, so every rule, limit and audit entry applies to it. (recommended default)
- **PL-18** Bug reports with logs or screenshots go only to a private place. (recommended default)
- **PL-19** The legacy short link domain, the four extra PayPal webhook addresses and the retired routes are switched off once 30 days of logs show no traffic. (recommended default)
- **PL-20** One-off scripts live outside the app source, are dry-run unless a flag is set, and are deleted after use. (recommended default)
- **PL-21** Environment variables hold secrets and the emergency stops only, and all are checked when the app builds. (recommended default)

### 5.6 Settings and rules

One typed settings store, grouped by module. Each module has a rules screen showing every figure and switch its rules use (deposit amounts, thresholds, cut-offs, limits, refund bands, hold lengths, alert addresses). Each change is audited. Rules that the website or till need are published through the API (section 7), so neither keeps a typed copy.

### 5.7 Scheduler and queue

One job table lists every job with its UK-time schedule, owner module and what it calls. One Vercel cron fires each minute and runs whatever is due. Each run is recorded with its start, end and result. Long work goes on one queue, with a time limit shorter than the host's limit. A job that can safely put something right does so and records it; it refuses only what needs a person (lesson of 3 November 2026). When a job promises a send on a set day, the rules that could hold that send are listed in the module chapter (lesson of 2 November 2026).

### 5.8 Dates

One date module. A UK calendar date is its own type and never a timestamp. "Today", "the trading day" (which runs past midnight on late nights), weekday names and all formatting come from it. Lint bans raw date formatting elsewhere. Tests cover both clock changes and bookings that cross midnight. Any message that names a weekday is checked against its date before it is sent.

### 5.9 Errors and monitoring

Sentry for errors, traces and logs, with visitor details scrubbed. Monitoring is a feature: counters for each step of each booking funnel, payment failures, message failures and job heartbeats, shown on one health screen. A failed public write alerts the manager address.

### 5.10 Tests

One test tree mirroring `src/`. Every rule in `rules/` has unit tests. Every command has a test of its gate, its audit entry and its main paths. Every public write path has a test that injects a failing dependency and asserts the person sees the failure. Every message template is rendered with fixture data and fails on `undefined`, `Invalid Date`, `NaN` or a zero amount. Contract tests run in this app, the website and the till against the shared contract. Coverage floors start at 80% for `rules/` and `commands/`.

## 6. The new database

- **DB-1** A new Supabase project with a clean schema, built from one baseline migration. The old project stays in use until the last module has moved, menus included (SW-24), then is kept read-only for a year before removal. (recommended default)
- **DB-2** Every amount of money paid, owed, refunded or reported is integer pence. The one exception is a unit price or rate that is multiplied by a quantity (an hourly rate, a mileage rate, a unit price on an invoice line): it may hold fractions of a penny, says so in its column name, and the line total it produces is rounded once, to whole pence, by one function. (recommended default)
- **DB-3** Every timestamp carries a time zone. UK calendar dates are `date` columns. (recommended default)
- **DB-4** Every status is a fixed list enforced by the database. (recommended default)
- **DB-5** Every table has a primary key, `created_at`, `updated_at`, and row security on. (recommended default)
- **DB-6** A rule lives in one language. Where a change must be atomic in the database (allocating a table, taking the last ticket, numbering an invoice, spending a voucher), the rule is one SQL function and the TypeScript command calls it; it is never written again in TypeScript. Everything else is TypeScript. (recommended default)
- **DB-7** Database functions run with the caller's rights unless a written reason says otherwise, and none is callable by the public role. A check runs after every migration. (recommended default)
- **DB-8** Every money record and report carries a business: The Anchor or Orange Jelly. (recommended default, following Peter's decision of 22 December 2026 to keep the two businesses separate in the app)
- **DB-9** Business records (bookings, payments, refunds, invoices, pay runs, clock-ins, messages sent, consent, signed documents) are cancelled, voided or archived and never deleted. Working records that never took effect (an unissued draft, a lapsed hold, an unsent template, a mistaken duplicate with nothing attached) may be removed by an audited command named in the module chapter. Erasure required by data protection law is one audited command. (recommended default)
- **DB-10** Types are generated from the schema and the build fails if they are stale. (recommended default)

### Shared tables every module refers to

| Table group | Owner module | Replaces |
|---|---|---|
| `customers`, `consent_events`, `suppressions` | Customers | customers with four status columns, customer_consents, three suppression lists |
| `messages`, `message_types`, `message_templates`, `campaigns` | Messaging | messages, email_messages, delivery status tables, per-feature email logs, the many "reminder sent" tables |
| `payments`, `refunds`, `refund_policies` and the tables listed in the money chapter | Payments | at least seven payment tables and the deposit columns on booking rows |
| `counterparties` | Invoicing | vendors, invoice_vendors, receipt_vendors, Orange Jelly clients |
| `files` | Platform | eight storage buckets with separate file tables; receipts, expenses, invoices, employee documents and signed documents all attach through it |
| `tasks` | Platform | the follow-up lists kept separately by bookings and private hire: one list of things a person must do, each linked to its record |
| `guest_links` | Platform | the signed links sent to guests and staff, one store with a kind, an expiry and the record each opens |
| `trading_days` | Finance | takings and target figures worked out separately by six screens |
| `hours`, `special_days`, `service_periods` | Table bookings | business hours, special hours, versions, service slots and status tables |
| `settings`, `audit_log`, `jobs`, `job_runs`, `queue`, `api_keys`, `roles`, `role_permissions`, `user_roles` | Platform | system_settings, sites, five settings tables, three queues, cron_job_runs |

Module tables are listed in each chapter. The target is under 120 tables, against 338 today.

## 7. Contracts with the website, the till and CheersAI

The ownership map (`theAnchor/systems/Systems map.md`) stays the record of who owns what, and is updated in the same change as each step below.

- **XS-1** One written, versioned contract (`contract/`) holds every request, answer, error code, scope and shared list. The website and the till import it; none of the three keeps a hand copy. Contract tests run in all three. (recommended default)
- **XS-2** Paths are versioned by caller: `/api/v1/public/*` for the website and CheersAI, `/api/v1/till/*` for the till. One error shape, one auth header, and an idempotency key required on every write. (recommended default)
- **XS-3** The app answers questions; callers do not work answers out again. Availability returns the finished list of times that can be offered, with the deposit quote, party limits and the message to show. (recommended default)
- **XS-4** Booking rules (deposit, party limits, ticket limit, Christmas period, capacities) are published at one policy endpoint, and the app enforces every limit it publishes. The typed copies in the website are deleted. (recommended default)
- **XS-5** The online ticket limit per booking is 6 on every online channel and is enforced by the app. Staff and the till may book more. (already decided by Peter, recorded in the ownership map; enforcing it in the app is a recommended default)
- **XS-6** Each caller has its own key with named scopes, an expiry date and its own rate allowance. No wildcard. Every read is either keyed or deliberately public with a stated limit. CheersAI is recorded on the ownership map as a caller. (recommended default)
- **XS-7** The till has endpoints designed for it, with an explicit list of what it may do. Each call names the member of staff acting. It may refund only payments taken against a till bill; it has no deposit or booking refund actions. (recommended default)
- **XS-8** When the app cannot be reached: the website's writes fail closed with a phone and email fallback; the till keeps selling; the till does not accept vouchers, because an unchecked voucher could be spent twice; clock-ins are saved on the till and sent later, marked for a manager to check; the till texts the manager address once per outage. (recommended default)
- **XS-9** Reads say "unknown" or "out of date" when they are; they never return zero or an empty list in place of a fault. Nothing behind a key is cached publicly. (recommended default)
- **XS-10** Bot protection is unchanged: each app checks the Turnstile token for the forms it serves, and a token is never forwarded. A missing key fails the build, and the check never switches itself off. (already decided by Peter, the paired repositories rule in the workspace standards; the build check is a recommended default)
- **XS-11** Menus reach the website through this app's public API from a copy published by the till. (already decided by Peter, 22 December 2026; detail in the menu handover chapter. The ownership map's line of 15 December 2026 about the website's link to the till's menu is updated to say this when the handover starts)
- **XS-12** Routes nobody calls are not rebuilt. The list is confirmed from 30 days of the API usage log before the contract is frozen. (recommended default)

## 8. Moving the history

All history is carried. The move is done by repeatable scripts, one per module, that can be run many times against a copy before the real day.

- **SW-1** Every old record keeps a mapping from its old id to its new one, kept for good, so nothing that points in from outside breaks. (recommended default)
- **SW-2** These outside references keep working unchanged: guest links, short link codes, voucher codes, invoice numbers, event addresses and their history, PayPal and Stripe ids, Twilio and Resend message ids, Google Calendar event ids. (recommended default)
- **SW-3** Pounds become pence by exact conversion of each stored amount. Totals are compared per table before and after, and any difference of a penny stops the run. (recommended default)
- **SW-4** Payments are rebuilt into the one ledger from the seven payment tables and the deposit columns. Each booking's paid and refunded totals must match before and after. Mismatches are listed for a person to settle before the switch, never guessed. (recommended default)
- **SW-5** Consent is never upgraded. The 1,222 legacy consents stay as they are, and nobody becomes opted in by being moved. Deactivated numbers stay deactivated. (recommended default)
- **SW-6** Dirty values are mapped by a written table per module (blank sources, the two source columns on event bookings, statuses that mix review steps with life cycle). Records created by past backfills keep a flag so reports do not count them as real activity. (recommended default)
- **SW-7** About 2,100 stored files (about 935 MB) are copied with their links intact. (recommended default)
- **SW-8** The 30 sign-in accounts, their roles and their link to an employee are copied at wave 0, so staff keep their passwords and can use both apps. Until wave 2 the old app stays the master for accounts and roles and they are copied across nightly; from wave 2 the new app is the master and copies them back until the old app retires. (recommended default)
- **SW-9** Everything is carried, including records past their keep-by date. Retention is then applied by the new app's own retention job, as an audited step after the move, never by leaving records behind during it. (recommended default)
- **SW-10** Tables that are empty, or that no code uses, are exported to an archive file and not recreated. No record a screen can show today is left out. (recommended default)
- **SW-11** Each move is proved by a report: row counts, money totals, and a sample of records checked by a person, per module. (recommended default)

## 9. Switch-over

The old app stays live and is switched off in three waves, because some modules can move alone and others share the same records.

- **SW-12** At any moment each kind of record has exactly one system that writes it. The other system shows it read-only, from a copy refreshed at least hourly. There is never a period with two live editors. Consent events are handled by SW-18. (recommended default)
- **SW-13** The new app runs at its own address beside the old one until the last wave. Navigation in each links across to the other, so staff see one menu. (recommended default)
- **SW-14** Before each wave, the new module runs in shadow for at least two weeks: history is moved nightly and its figures are compared with the old app's. (recommended default)
- **SW-15** Each wave happens on one quiet weekday morning, with the old screens for those modules made read-only first, a final move of the data, checks, and then the switch. The old modules can be switched back on the same day if the checks fail. (recommended default)
- **SW-16** No wave happens in December or in the week of a bank holiday. (recommended default)
- **SW-17** The website's and the till's calls move to the v1 contract with the module they belong to, not all at once: the till's cash-up and takings feed in wave 1, clock-in, staff lookups and the public recruitment pages in wave 2, and everything about bookings, events, vouchers and customers in wave 3. In each wave the new app also answers the old route shapes for a short overlap, so the deployments do not have to land in the same minute. (recommended default)
- **SW-18** Consent changes are dated events: a stop, or a stop lifted. From wave 0 both apps copy each other's events every few minutes and each applies the latest event for a number or address, so a STOP or a bounce recorded in either app holds in both, and a stop that has been lifted is not restored. The old app stays the master for guest marketing consent until wave 3. (recommended default)
- **SW-19** There is one PayPal webhook from the day the first paying module moves (invoices, in wave 1). The new Payments module receives every event, keeps the ones for records it owns and passes the rest to the old app unchanged until wave 3. Till phone payments and the Stripe webhook move in wave 3 with the till's other payment calls. (recommended default)
- **SW-23** Twilio and Resend webhooks follow the same pattern as SW-19 from wave 0: the new Messaging module receives every delivery report and inbound message, keeps those for messages it sent, and passes the rest, including every inbound guest text, to the old app unchanged until wave 3. (recommended default)
- **SW-20** Until wave 3 the old app keeps creating, voiding, chasing and taking payment on private hire invoices, because private hire has not moved. It takes each new invoice number from the new Invoicing module by a keyed call, so numbering has a single source, and the new app shows those invoices read-only. A bank payment for one of them is recorded in the old app by a manager, as today; the new bank pairing screen marks a matching bank line as "private hire, handled in the old app" and does not pair it. They move with private hire in wave 3. (recommended default)
- **SW-21** A module that has moved may need facts from one that has not, and the reverse. These are read-only feeds, refreshed at least hourly, and each figure shown from a feed says which system it came from. From the old app: wage cost, employee names and payroll references until wave 2; opening hours, special days, events, private hire invoices, and voucher and online booking income until wave 3. From the new app: targets and daily takings to the old rota screens from wave 1 until wave 2. (recommended default)
- **SW-22** The last pay run before wave 2 is produced and sent by the old app. The new app works out the same period in shadow from copied data, and the two are compared like for like, person by person: pay for hours worked must agree to the penny. Holiday pay and any other deliberate change in how the new app calculates are listed separately, each with its amount, and approved by an owner and the accountant. Wave 2 goes ahead only when both are done. The first pay run after the switch is produced by the new app alone. (needs the accountant)
- **SW-24** If the menu handover has not happened when wave 3 switches, the old app's menu screens stay the place this app's and the website's menus are edited (with the same-day till entry of MN-8), and the old menu module is not retired with wave 3. The published menu copy has one writer at a time: until the handover it is refreshed at least hourly from the old app's menu data, and anything the till publishes on trial goes to a separate trial copy used only for the comparison report. Until the handover an item's id is the old dish id; the kept mapping of MN-11 turns it into the till product id at the handover, so pre-orders taken before it still point at the right dish. The old menu module and database are retired only after the handover. (recommended default)
- **SW-25** The old app is changed during the rebuild only for faults, safety, and the hand-overs named in this section: read-only switches, links across, the consent copy, passing webhooks on, the invoice number call and the feeds. (recommended default)

| Wave | What is built | What switches |
|---|---|---|
| 0. Foundations | Platform (sign-in, roles, settings, audit, scheduler, queue, dates, files, tasks, guest links), Messaging with stops synced (SW-18), the Payments ledger, the signing service, counterparties, the API contract, the AI agent bridge | Nothing. Sign-in accounts are moved so staff can use both apps |
| 1. Back office money | Invoicing, quotes, Orange Jelly work, receipts, expenses, mileage, MGD, cashing up, the trading day and financial picture | All of these, with counterparties and the till's cash-up feed. They do not touch guest records, and invoicing and Orange Jelly are used almost only by Peter, so it is the safest first switch |
| 2. People | Employees, onboarding, recruitment, rota, leave, timeclock, payroll, staff portal, training, checklists, maintenance | All of these on one morning at the start of a pay period, with the till's clock-in calls and the public recruitment pages |
| 3. Guests | Customers, hours, table bookings, front and back of house, events, private hire, the booking portal, parking, vouchers, short links, reviews, marketing | All of these on one morning, with the website's and till's remaining calls. They all write to the same customers, payments and messages, so they cannot be split without two editors |
| Menu track | Menu handover to the till | Tied to the till's own go-live, not to the waves |

The signing service is built in wave 0 because quotes (wave 1), onboarding (wave 2) and private hire (wave 3) all use it. Open signing documents stay in the old app until the module that raised them moves.

During waves 1 and 2 the old app keeps sending its own guest messages and taking its own booking payments. The new Messaging and Payments modules serve only the modules already moved, and the emergency stops apply to both apps.

In-flight records on each switch day are listed in each chapter: holds, unpaid deposits, pending reminders, queued jobs, open signing documents, an open pay period, unpaid invoices and unbilled time.

## 10. Build order

Each step is releasable on its own and ends with lint, type checks, tests in both zones, the build, and a check on the live address.

1. **Skeleton**: repository, lint boundaries, command wrapper, gate, audit, settings store, date module, generated types, health screen, design system carried across.
2. **Sign-in and roles**: accounts moved, owner rule, roles screen, second sign-in step.
3. **Scheduler, queue and files.**
4. **Messaging**: pipeline, message type table, templates with fixture checks, consent and suppression model with stops synced from the old app, emergency stops, inbox. Then the signing service and counterparties.
5. **Payments**: ledger, PayPal and Stripe, one webhook each, reconciliation, refund policies.
6. **API contract** package and the v1 skeleton, with contract tests wired into the website and till.
7. **Wave 1 modules**, in this order: invoicing and quotes, Orange Jelly work, receipts and expenses, cashing up and the trading day, MGD, mileage, the financial picture. Then the wave 1 switch.
8. **Wave 2 modules**: employees and onboarding, rota and leave, timeclock, pay engine and payroll, portal and training, recruitment, checklists, maintenance. Then the wave 2 switch.
9. **Wave 3 modules**: customers, hours and capacity, table bookings with front and back of house, events, private hire with signing and the booking portal, parking, vouchers, short links and reviews, marketing. Website and till moved to v1. Then the wave 3 switch.
10. **Menu handover**, when the till is ready.
11. **Retire the old app**: old database read-only, old routes and domains off, old repository archived.

The AI agent bridge is extended at each step, in the same change as the commands it exposes.

## 11. What is not carried

- The 857 migrations, the archive, backup and rollback folders. The new database starts from one baseline.
- About 490 scripts, most of them one-off. Only repeatable operational tools are rewritten.
- The planning folders, superseded specs and the direction document of the 0.5 release, much of which was reversed. They stay in the old repository as history.
- Dead code named in each chapter's "Retired" section.
- The roughly 100 data and binary files under `tasks/` in the old repository.

## 12. Risks

| Risk | What limits it |
|---|---|
| A rebuilt rule differs from what staff rely on today | Each chapter's rules are read by Peter before its module is built; shadow running compares figures for two weeks |
| Money does not reconcile after the move | SW-3, SW-4 and SW-11; mismatches settled before the switch |
| A message goes to someone who opted out | SW-5; one consent ledger; the emergency stops cover both apps throughout |
| The guest wave is large | It is built and shadow-run module by module; only the switch is on one morning, with a same-day way back |
| The old app keeps changing while the new one is built | Changes to the old app are limited to faults and safety; each one is checked against this spec and the chapter updated in the same change |
| Pay is wrong | Wave 2 switches at the start of a pay period, and only after the new app has matched the old app's last pay run to the penny (SW-22) |
| The website or till breaks on switch day | Contract tests in all three; the new app serves the old route shapes during the overlap |

## 13. Faults in the current app

The review also found faults in the current app that should not wait for the rebuild. They are listed privately, outside this repository, and are fixed as ordinary changes to the current app. Each fix is checked against this spec so the rebuild keeps it.
