# Private hire, document signing, booking portal and parking

Rebuild specification chapter. Rule prefix: PH. Sources: review 03 (`tasks/rebuildReview/review03PrivateBookings.md`), the current code it cites, and the website's `docs/SSOT.md` (called SSOT below). Nothing here was checked against the live database.

## 1. Purpose and who uses it

Private hire takes a party from first enquiry to a settled booking: room, price, deposit, contract, food agreement, the night itself and the money afterwards. Signing is a shared service that every module uses for anything a person must sign, accept or acknowledge. Parking sells and manages car park spaces.

- **Owners (Peter and Billy):** everything.
- **Managers:** money, approvals, overrides, refunds and settings (default).
- **Staff:** enquiries, booking details, sending documents, event day, parking desk (default).
- **Hire guests:** enquiry form, booking portal, signing page, feedback form.
- **Parking guests:** website booking and payment, their own booking page.
- **Other signers:** staff, clients, suppliers and outside people, for the document kinds their modules declare.

## 2. What it must still do

Private hire:
- List, calendar and growth report. Create, edit, cancel, reinstate, and remove an untouched mistaken entry.
- Rooms, catering packages, suppliers, other lines, electricity, line and booking discounts.
- Availability and clash checks, capacity checks, holds, hold extensions, confirmation.
- Deposit and balance by PayPal or in person (recorded in the app, PH-76), payment statements and receipts, extra charge invoices.
- Contract, food agreement, deposit deduction agreement and supplier confirmation.
- Readiness, risk review, waivers, suppliers, deductions, complaints, record lock.
- Event sheet, calendar entry, close-out after the night, outcome and feedback.
- Booking portal, enquiry API, live room and package prices for the website.

Signing:
- Generated documents, worded templates and uploaded PDFs with placed fields.
- Sign by emailed link, staff portal or in person on a venue device, with the evidence trail and finished copy.

Parking:
- Rates, availability, staff and website booking, payment, date changes, cancel, refund, complete.
- Front of house and till view of the next 14 days, guest booking page, reminders.

## 3. What the rebuild changes

| Problem (review reference) | How it is designed out |
|---|---|
| Three ways to create a booking, behaving differently (3.1) | One `privateHire.create` command with a source field; anything from the public is an enquiry. |
| "Draft" means lead, quoted, held and paid but blocked (8.3) | Separate `enquiry` and `hold` states; blockers are worked out and shown, never a state. |
| Deposit rules copied three times, state spread over five columns (3.3, 6) | One deposit record; paid, returned and kept are read from the Payments ledger. |
| Three writers of contract acceptance and three of waiver signed (3.5, 3.6, 4.11) | One agreement record per document, written only by three evidenced routes. |
| Two expiry functions, one unused (3.2, 5) | One `privateHire.expireHolds` command. |
| Several PayPal order and completion paths, hire and parking (3.4, 3.8) | One order and one capture path in Payments; the module is told the money arrived and runs one command. |
| Permission rules and screen buttons (3.7, 4.5, 4.6, 4.12) | The command layer holds the only permission rule and the screen asks it which buttons to show. |
| "Who holds the room" written in code and in SQL (6) | One database function, called by everything, table bookings included. |
| Money and timing rules in code, environment settings and contract text (4.13, 4.20) | The settings store and refund policy rows feed the contract, messages, portal and website. |
| One flag with "SMS" in its name switches off unrelated messages (4.17) | One switch per message type, named for what it does, in Messaging. |
| Reminders scheduled twice (4.18) | One scheduler. |
| What the record lock covers (4.3) | Lock is checked by every command that changes a locked booking. |
| Food agreement missed when "Outside food" was ticked (lesson of 13 October 2026) | One trigger rule reads every input; each signature block on paper is its own signature online. |
| Resending and closing signing requests (4.21) | New link is stored first, old link retired only once the replacement is accepted for delivery; closed requests refuse. |
| Parking money, state and reminder flags stored twice (6) | One booking row; money in Payments, sends in Messaging. |

## 4. Decided rules

"Default" means the owner can override the rule by its number.

### Enquiries and booking creation

- **PH-1** Staff, website and Christmas requests all use one create command that records the source. (recommended default)
- **PH-2** Every public request, Christmas included, becomes an enquiry with no hold, no deposit request and no calendar entry. (recommended default)
- **PH-3** A public enquiry needs a phone number (the website form also asks for a name) and takes 1 to 300 guests and notes of up to 2,000 characters, with email and date optional (`api/private-booking-enquiry/route.ts`). (recommended default)
- **PH-4** A date still to be confirmed is stored as an empty date with a flag, never as today at 12:00 or as a marker inside notes. (recommended default)
- **PH-5** The room a guest asks for is saved as a request and holds nothing. (recommended default)
- **PH-6** Every booking points to one customer found or created by the Customers module, and holds no copy of the name, phone or email. (recommended default)
- **PH-7** Staff cancel an enquiry or booking only with a reason from the fixed list, and "Other" needs a note (`lib/private-bookings/cancellation-reasons.ts`). (recommended default)

### Rooms, clashes and capacity

- **PH-8** A room is held only by a confirmed booking, or a hold that is live or has its deposit paid or waived, and never while the date is to be confirmed. (recommended default)
- **PH-9** A held room is busy from setup (or one hour before the start) to clear-down (or one hour after the end), or to midnight if there is no end time. (recommended default)
- **PH-10** A room marked as taking the whole venue clashes with every room, and any other special room behaviour is a room setting, never a room id written into code. (recommended default)
- **PH-11** Guest access starts one hour before and ends one hour after the event unless the booking states other times. (recommended default)
- **PH-12** A booking cannot take a hold or be confirmed without a room, a guest count and enough capacity. (recommended default)
- **PH-13** A manager may allow more guests than the rooms hold, with a reason, and the permission lapses if the rooms or layout change or the guest count rises above the figure allowed. (recommended default)
- **PH-14** Room minimum hours and setup fees apply to staff pricing and to any published price, and a manager may waive either with a reason. (recommended default)
- **PH-15** Money received is always recorded even if it creates a clash, and the clash raises a manager task on the shared `tasks` list; this applies to a cancelled private hire booking too, where the money is recorded and a task is raised for a manager to decide. (recommended default)

### Holds

- **PH-16** A standard hold lasts 14 days and ends at the end of that UK day, never later than the balance due date (`services/private-bookings/types.ts`). (recommended default)
- **PH-17** Inside the balance window a hold lasts 2 days and ends no later than the end of the day before the event, or the end of today if booked on the day or the day before. (recommended default)
- **PH-18** The same hold rule applies wherever a hold is set, including reinstating and confirming a deposit late. (recommended default)
- **PH-19** A hold can be extended by 7, 14 or 30 days with a reason, only while the deposit is neither paid nor waived, and only if the room is still free. (recommended default)
- **PH-20** A booking with its deposit paid or waived has no hold expiry. (recommended default)
- **PH-21** If a paid deposit is reversed or removed, or a waiver withdrawn, a new hold starts under PH-16 or PH-17. (recommended default)
- **PH-22** A lapsed hold with a deposit asked for is cancelled at 06:00 UK time after PayPal has been checked, except when the event is today or tomorrow or was booked under 14 days ahead, when a manager gets a task instead. (recommended default)
- **PH-23** A lapsed hold whose deposit was never asked for goes back to enquiry, releases the room and raises a staff task. (recommended default)

### Deposit

- **PH-24** The private hire deposit is £250, paid online or in cash, set on the rules screen (SSOT §11). (already decided by Peter, 11 December 2026)
- **PH-25** A deposit below the standard needs a manager and a reason, and nil needs a manager and a waiver reason. (recommended default)
- **PH-26** Permission for a reduced or waived deposit is asked only when the figure changes, so staff can still save other edits. (recommended default)
- **PH-27** A guest cannot pay a deposit until we have confirmed the amount to them. (recommended default)
- **PH-28** A deposit payment must equal the amount asked, to the penny. (recommended default)
- **PH-29** The deposit has one state (not asked, asked, paid, waived, returned, kept, part kept or applied to the bill), shown the same on every screen and the portal. (recommended default)
- **PH-30** A paid deposit is recorded even when something else blocks confirmation, and the blocker raises a manager task. (recommended default)
- **PH-31** A deposit is held separately from the event price, is never taken off the bill and is returned after the event (PH-67, SSOT §11), except under a written arrangement recorded by an owner (PH-124). (already decided by Peter, 11 December 2026)

### Confirmation and risk

- **PH-32** A booking is never confirmed unless its deposit is paid or waived, whether by the system or by hand. (recommended default)
- **PH-33** Confirmation also needs no clash, a room, a guest count, enough capacity, a contract sent and risk cleared. (recommended default)
- **PH-34** When staff confirm by hand a sent contract is enough, but the automatic check also needs a signature if the deposit was taken before the contract went out. (recommended default)
- **PH-35** A hold with every check passed confirms by itself. (recommended default)
- **PH-36** An unsigned food agreement does not block confirmation, but it is shown as outstanding and chased until signed. (recommended default)
- **PH-37** A booking of under 30 guests needs a manager's approval. (already decided by Peter, 5 December 2026)
- **PH-38** Keyword matching is replaced by a fixed list of event types, each with a "needs review" tick editable on screen. (recommended default)
- **PH-39** A booking is high risk if its event type is ticked, or it has under 18s, outside food, high-power equipment, a risk note or 100 guests or more. (recommended default)
- **PH-40** A manager approves or rejects risk with a reason, a manager confirming by hand counts as approval, and a later edit never overwrites a decision. (recommended default)
- **PH-41** A change that adds a new risk trigger clears an earlier approval. (recommended default)

### Price, discounts and charges

- **PH-42** A discount above the limit set on the rules screen needs a manager, and while no limit is set every discount needs a manager. (recommended default)
- **PH-43** Every discount is a percentage up to 100 or a fixed sum, with a reason of up to 200 characters. (recommended default)
- **PH-44** High-power equipment adds exactly one electricity line, at £25 as the starting value on the rules screen (`mutations.ts`, `lib/contract-template.ts`). (recommended default)
- **PH-45** Extra staffing is charged at £20 per staff hour as the starting value on the rules screen (`lib/contract-template.ts`). (recommended default)
- **PH-46** A bar tab is for private hire only, prearranged and prepaid, with a recorded limit (SSOT). (already decided by Peter, 11 December 2026)
- **PH-47** The balance and final details are due 14 days before the event, or at once if booked inside that window, and never after the event date. (recommended default)
- **PH-48** Private hire owns each catering package's name and price, separate from the till's menu, and the allergens of any dish in a package come from the published menu copy by item id (MN-38). (recommended default)

### Contract, food agreement and other documents

- **PH-49** The contract fixes the date, times, guest numbers, rooms and total price, and a change to any of them voids open requests and marks the signed contract out of date (`lib/private-bookings/contract-terms.ts`). (recommended default)
- **PH-50** Staff send the new version by hand, prompted by a task, and the last signed version stays on record. (recommended default)
- **PH-51** Paying the deposit counts as accepting a sent contract only if its terms still match the booking; otherwise the money is recorded and staff must resend. (recommended default)
- **PH-52** A food agreement is required when "Outside food" is ticked or any chosen package is marked as needing one, by one rule used everywhere. (recommended default)
- **PH-53** The food agreement is a separate document with its own signature, never folded into the contract. (recommended default)
- **PH-54** A change of date or guest numbers means a new food agreement signature. (recommended default)
- **PH-55** A food agreement is marked signed only by e-signature or by uploading the signed paper file. (recommended default)
- **PH-56** A contract accepted on paper or in writing may be recorded by staff with a note of 10 to 500 characters saying where the evidence is kept. (already decided by Peter, 13 October 2026)
- **PH-57** Every finished copy shows every signature line filled, including The Anchor's on the contract, signed by whoever sends it. (recommended default)
- **PH-58** Signing a deposit deduction agreement approves nothing and moves no money; a manager still decides the deduction. (recommended default)
- **PH-59** A proposed deduction is documented and discussed with the host before a manager decides it. (recommended default)
- **PH-60** Licensing hours, prices, refund promise and company details in the contract come from the settings store at the time of sending, and a signed copy never changes. (recommended default)

### Cancellation, refunds and after the event

- **PH-61** A cancellation 30 days or more before the event returns the deposit less 5% and any costs already committed, with a reason for each, and returns balance payments (`lib/contract-template.ts`). (recommended default)
- **PH-62** Inside 30 days a manager decides how much of the deposit to keep, up to all of it, with a reason, and balance payments are returned. (recommended default)
- **PH-63** An open dispute sends the refund to manual review, and a booking with its date to be confirmed counts as 30 days or more. (recommended default)
- **PH-64** If The Anchor cancels for a reason not caused by the host or by events outside our control, we offer another date or return sums paid for services not provided, as the contract says. (recommended default)
- **PH-65** Cancelling never refunds automatically; it records the sum owed, the date promised and a task, and a manager sends the refund. (recommended default)
- **PH-66** A cancellation refund is promised within 10 working days (`lib/private-bookings/refund-due.ts`). (recommended default)
- **PH-67** A deposit is held for up to 48 hours after the event and then refunded in full if there is no damage and the event went ahead as planned, with a task that chases it (SSOT §11). (already decided by Peter, 11 December 2026)
- **PH-68** A booking keeps the refund promise written in the contract it signed. (recommended default)
- **PH-69** Working days are Monday to Friday, and bank holidays are not skipped, so a promised date is never late. (recommended default)
- **PH-70** After the night a close-out records the balance, the deposit outcome and completion in one step or not at all, and sends the guest nothing. (recommended default)
- **PH-71** A hire still not closed out the morning after raises a daily task and is never completed automatically. (recommended default)
- **PH-72** A kept deposit and the 5% deduction are recorded as today, with no VAT split, and a deposit applied to an invoice follows that invoice, until the accountant sets a different rule. (needs the accountant)

### Record lock, permissions and the portal

- **PH-73** A locked booking refuses every staff and guest change, including edits, payments by staff, cancellation and removal, until unlocked. (recommended default)
- **PH-74** Money and signatures already on their way are still recorded on a locked booking and raise a manager task. (recommended default)
- **PH-75** A manager may lock a booking and only an owner may unlock it, with a reason. (recommended default)
- **PH-76** Recording, refunding or reversing money is its own permission, held by managers by default, and that includes cash. (recommended default)
- **PH-77** A payment is never deleted; a mistake is reversed, with the money permission and a reason. (recommended default)
- **PH-78** Whoever may send a contract may also download it. (recommended default)
- **PH-79** A booking is cancelled and never deleted, except that a mistaken entry that never took effect (no payment, document, message or lock) may be removed by the audited command `privateHire.removeUntouched` (DB-9). (recommended default)
- **PH-80** The portal shows a pay button only once the deposit has been asked for, and mentions a contract only if one has been sent. (recommended default)
- **PH-81** The portal shows the balance and due date and tells the guest how to pay, without an online balance payment. (recommended default)
- **PH-82** A portal link lasts up to 365 days, ends 30 days after the event, and staff can revoke it. (recommended default)
- **PH-83** The app refuses to start without its link signing secret. (recommended default)

### Signing

- **PH-84** Anything a person must sign, accept or acknowledge goes through this service, except table deposits and event tickets (paying is the agreement) and anything needing a witness. (already decided by Peter, 12 October 2026)
- **PH-85** A request stays open 30 days, with automatic reminders on days 3 and 7. (already decided by Peter, 12 October 2026)
- **PH-86** Only the owners, who are the super admins today, may upload their own PDFs for signing. (already decided by Peter, 4 December 2026)
- **PH-87** New template wording is switched off until every gap is filled and an owner switches it on. (already decided by Peter, 12 October 2026)
- **PH-88** Signed copies and the evidence trail are never edited or deleted; a change is a new version. (already decided by Peter, 12 October 2026)
- **PH-89** Resend, reminder and in-person signing are refused on a closed request. (recommended default)
- **PH-90** A manual reminder does not use up an automatic one. (recommended default)
- **PH-91** A replacement link does not retire the old one until the replacement has been accepted for delivery, and a failed send leaves the old link working. (recommended default)
- **PH-92** An in-person link lasts 30 minutes, and 5 wrong dates of birth lock the link until staff send a new one. (recommended default)
- **PH-93** Every document that expires or is declined raises a task for its sender, booking documents included. (recommended default)
- **PH-94** The signatures menu is shown by signing permission. (recommended default)

### Parking

- **PH-95** Parking is kept. (already decided by Peter, 22 December 2026)
- **PH-96** The price is the cheapest mix of hour, day, week and 30-day month, rounded up, with a 30 minute minimum (`lib/parking/pricing.ts`). (recommended default)
- **PH-97** All four rates must be above zero to be saved. (recommended default)
- **PH-98** Capacity starts at 10, set on the rules screen, and unpaid and confirmed bookings both use a space (`lib/parking/capacity.ts`). (recommended default)
- **PH-99** Availability is worked out in UK days and times. (recommended default)
- **PH-100** A manager may override price or capacity with a reason. (recommended default)
- **PH-101** An unpaid website booking is held for 30 minutes and an unpaid staff booking for 7 days, never past its start, then released automatically. (recommended default)
- **PH-102** A failed payment does not extend the time a space is held. (recommended default)
- **PH-103** Late money on an expired booking confirms it only if a space is free; otherwise it is refunded at once and a manager is alerted. (recommended default)
- **PH-104** A booking is confirmed and the guest told in the same way whichever route the money arrives by. (recommended default)
- **PH-105** A paid stay becomes completed automatically after it ends. (recommended default)
- **PH-106** Cancelling tells the guest and asks staff what to refund. (recommended default)
- **PH-107** A parking booking cancelled 24 hours or more before arrival is refunded less the payment processor's fee on the original payment, and inside 24 hours nothing is refunded except at a manager's discretion (SSOT §7). (already decided by Peter, 7 October 2026)
- **PH-108** A date change inside 24 hours is allowed, with the refund box starting at nil. (already decided by Peter, 24 November 2026)
- **PH-109** A stay whose end has passed can be extended for up to 7 days afterwards (`lib/parking/change-dates.ts`). (recommended default)
- **PH-110** A full refund cancels an unfinished stay, but never changes a completed one. (recommended default)
- **PH-111** PayPal refunds are offered up to 180 days after payment, and after that the refund is recorded as made by cash or card. (recommended default)
- **PH-112** Anyone with the refund permission sees the refund button, whatever else they can do. (recommended default)
- **PH-113** The guest page takes payment status from the ledger, and shows name and registration only to a holder of a signed, unguessable link. (recommended default)
- **PH-114** Unpaid parking gets one reminder before the pay-by time where there is time for one, and the unused week-before reminder is not built. (recommended default)
- **PH-115** Parking income and refunds are recorded as today, with no VAT split, until the accountant sets the treatment once in the accounts settings. (needs the accountant)

### Messages, prices and enquiries

- **PH-116** Contact details and send limits are edited on screen, not typed into code or environment settings, and alerts go to the addresses on the one alerts screen (PL-13). (recommended default)
- **PH-117** Each message type has its own switch, starting at switch-over as it really is in the live app. (recommended default)
- **PH-118** Balance reminders are named for what they are and go by text once 3 to 7 days before the due date and once the day before (`scheduled-sms.ts`). (already decided by Peter, 5 December 2026) A balance past its due date is not chased by text: it shows on the dashboard and in the weekly digest for a manager to act on, as today. Where an invoice has been raised for the booking, that invoice follows the weekly email chase in IV-39. (recommended default)
- **PH-119** Retired message names are not carried into the new send list. (recommended default)
- **PH-120** Every private hire price is plus VAT and is shown that way wherever it appears. (already decided by Peter, 11 December 2026)
- **PH-121** There is no price calculator or instant estimate for private hire, and the website shows live prices read from this app. (already decided by Peter, 17 November 2026)
- **PH-122** A new public enquiry raises a task to call the person back the same day, or the next morning if they asked late in the evening. (already decided by Peter, 17 November 2026)
- **PH-123** A parking refund screen shows the processor's fee to deduct and the person making the refund confirms it. (recommended default)
- **PH-124** An owner may record a written arrangement to apply a deposit to the bill, as the contract template allows, and it is recorded as a ledger entry by `payments.deposits.applyToBill`. (recommended default)

## 5. States and life cycle

### Private hire booking

| From | To | Who or what causes it |
|---|---|---|
| (new) | enquiry | Website or Christmas form, or staff |
| (new) | hold | Staff, when date, room and guest count are known and the room is free |
| enquiry | hold | `privateHire.placeHold` or `privateHire.askDeposit` |
| hold | enquiry | Staff release the hold, or PH-23 |
| hold | confirmed | Automatic check (PH-35) or staff (PH-34) |
| enquiry, hold, confirmed | cancelled | Staff with a reason, or hold expiry (PH-22, hold only) |
| confirmed | completed | Close-out only |
| cancelled | enquiry or hold | `privateHire.reinstate`; a hold gets a fresh expiry and a clash check |

`completed` is final. Cancelled bookings carry a reason code, including "hold expired". Blockers, "deposit state", "contract out of date" and "food agreement outstanding" are worked out and shown beside the status. They are not statuses. There is no direct move from enquiry to confirmed: the hold step runs first, in the same action if need be.

### Signing document

`sent` to `part_signed` to `completed`. From `sent` or `part_signed` to `declined` (signer), `voided` (staff, a newer version, or a changed or cancelled record) or `expired` (daily job). A completed document becomes `superseded` when its replacement is completed. Nothing leaves `declined`, `voided`, `expired` or `superseded`.

### Every signature and every trigger

| Document | Needed when | Signed by | Voided or out of date by | Settled another way |
|---|---|---|---|---|
| Booking contract | Every hire, before confirmation | Guest, and The Anchor at send | Date, times, guests, rooms or price change; cancellation | PH-56 note; deposit payment under PH-51 |
| Food agreement | Outside food tick or flagged package | Guest | Date or guest change; cancellation; need removed | Uploaded signed paper (PH-55) |
| Deposit deduction agreement | A manager proposes a deduction and asks for agreement | Guest | Changed proposal; decision withdrawn | Discussion recorded (PH-59) |
| Supplier confirmation | Staff ask a hire supplier to confirm | Supplier | New version; booking cancelled | Staff set supplier status with a note |

Cancelling a booking voids every open request on it. Signed copies remain.

### Parking booking

`pending_payment` to `confirmed` (money received) to `completed` (end passed). `pending_payment` to `expired` (pay-by passed) or `cancelled`. `confirmed` to `cancelled`. `expired` to `confirmed` only under PH-103. Payment state is read from Payments, not stored.

## 6. Data

All money is integer pence and all times carry a time zone. Audit entries go to the shared audit log.

### Private hire

| Table | Purpose and key columns | Old tables folded in |
|---|---|---|
| `hire_bookings` | id, reference, customer_id, source, status, event_type_id, event_date (may be empty), date_to_confirm, setup, start, end, clear-down, guests (total, adults, under 18), layout, balance_due_date, hold_expires_at, risk decision, open dispute, discount, bar tab, lock, cancel reason, portal revoked at, calendar id, outcome | `private_bookings` |
| `hire_booking_lines` | booking, type (room, catering, supplier, other, electricity), reference, quantity, unit price, VAT rate, discount | `private_booking_items` |
| `hire_deposits` | booking, required_pence, asked_at, waived_at, reason, treatment (held or applied), refund promise | deposit columns on `private_bookings` |
| `hire_settlements` | booking, kind (cancellation or close-out), owed back, kept, reason, promised date, decided by | refund and close-out columns |
| `hire_agreements` | booking, kind (contract or food), version, terms snapshot, accepted_at, method, signing_document_id, evidence note or file | contract and waiver columns |
| `hire_deductions` | booking, proposed pence, discussion, decision | `private_booking_deductions` |
| `hire_booking_suppliers` | booking, counterparty, status, documents, signing_document_id | `private_booking_suppliers`, supplier status columns |
| `hire_complaints` | booking, detail, state, outcome | `private_booking_complaints` |
| `hire_files` | booking, kind, stored file, added by | `private_booking_documents` |
| `hire_spaces` | name, capacities, hourly rate, minimum hours, setup fee, whole venue flag, table areas, active | `venue_spaces`, `venue_space_table_areas` |
| `hire_packages` | name, pricing model, prices, guest limits, needs food agreement, linked published menu item ids | `catering_packages` |
| `hire_event_types` | name, needs review, active | new, replaces the keyword list |

Held elsewhere: `private_booking_payments` and `_payment_receipts` go to Payments; `_sms_queue` and `_send_idempotency` to Messaging; `_invoices` and `_charge_batches` to Invoices, where each invoice points to its booking (the only link); `_audit` to the shared audit log; `vendors` to the shared `counterparties`, with a "hire supplier" role; things a person must do go to the shared `tasks` table, and portal and parking links to `guest_links`.

### Signing

| Table | Purpose and key columns | Old tables |
|---|---|---|
| `signing_documents` | kind, subject type and id, series, version, status, context, source and signed file, fingerprint, expiry | `signing_documents` |
| `signing_parties` | document, role, person reference, status, method, evidence | `signing_parties` |
| `signing_links` | party, token hash, expiry, retired_at, purpose (email, in person, copy) | link hashes on parties; new so two links can overlap |
| `signing_events` | append only trail | `signing_events` |
| `signing_fields`, `signing_upload_drafts`, `signing_user_signatures` | uploaded PDF fields, drafts, saved owner signature | same names |
| `signing_templates` | wording, version, switched on | `signing_templates` |

### Parking

| Table | Purpose and key columns | Old tables folded in |
|---|---|---|
| `parking_bookings` | reference, customer_id, vehicle, start, end, status, price and breakdown, override and reason, pay-by, source | `parking_bookings` |
| `parking_rates` | four rates, effective from (part of the settings store) | `parking_rates` |

`parking_booking_payments` and parking rows in `payment_refunds` go to Payments; `parking_booking_notifications` and the reminder flags go to Messaging. Contact details live only on the customer.

## 7. Commands and screens

Permissions are defaults until roles are worked out. Owners can run everything. A manager can also run every staff command.

| Default | Commands |
|---|---|
| Staff | `privateHire.create`, `privateHire.update`, `privateHire.setLines`, `privateHire.placeHold`, `privateHire.releaseHold`, `privateHire.extendHold`, `privateHire.askDeposit` (standard amount), `privateHire.confirm`, `privateHire.cancel`, `privateHire.reinstate`, `privateHire.removeUntouched`, `privateHire.sendContract`, `privateHire.sendFoodAgreement`, `privateHire.recordAcceptance`, `privateHire.uploadSignedFoodAgreement`, `privateHire.addSupplier`, `privateHire.setSupplierStatus`, `privateHire.logComplaint`, `privateHire.updateComplaint`, `privateHire.recordDeductionDiscussion`, `privateHire.sendPortalLink`, `privateHire.revokePortalLink` |
| Manager | `privateHire.setDeposit` (below standard or waived), `privateHire.applyDiscount` (above limit), `privateHire.allowOverCapacity`, `privateHire.decideRisk`, `privateHire.proposeDeduction`, `privateHire.decideDeduction`, `privateHire.decideRetention`, `privateHire.setDispute`, `privateHire.manageSuppliers`, `privateHire.closeOut`, `privateHire.lock`, `privateHire.manageSpaces`, `privateHire.managePackages`, `privateHire.manageEventTypes` |
| Owner | `privateHire.unlock`, `privateHire.issueExtraCharge` (calls `invoicing.invoices.raiseForBooking`), `privateHire.applyDepositToBill` (PH-124, calls `payments.deposits.applyToBill`) |
| System or guest | `privateHire.receiveDeposit`, `privateHire.receiveBalance`, `privateHire.expireHolds`, `privateHire.recheckConfirmation`, `privateHire.recordFeedback`, `privateHire.recordOutcome` |

Money is taken, recorded, refunded and reversed by Payments commands (manager by default, cash included).

| Default | Signing and parking commands |
|---|---|
| Staff | `signing.create`, `signing.remind`, `signing.resend`, `signing.startInPerson`, `signing.void` (subject to the module's own send permission); `parking.createBooking`, `parking.updateBooking`, `parking.changeDates`, `parking.cancel`, `parking.complete` |
| Manager | `parking.override`, `parking.refund` (through Payments), `parking.setRates` |
| Owner | `signing.uploadDocument`, `signing.sendUpload`, `signing.setTemplate` |
| System or signer | `signing.open`, `signing.checkIdentity`, `signing.sign`, `signing.decline`, `signing.finalise`, `signing.expire`; `parking.confirmPayment`, `parking.expireUnpaid`, `parking.completeEnded` |

A module registers each document kind with its subject, signer roles, send and view permission and one completion command. Completion runs once, retries safely, and checks that the version signed still matches the record. The service refuses to start with a kind that is missing any of these. Current kinds: contract, food agreement, deduction agreement and supplier confirmation (this chapter); staff, client, quote and uploaded document kinds (their own chapters and this service). Retired policy templates stay retired, with signed history kept.

Upload limits: 20 MB, 100 pages, 6 people, 200 fields (`lib/signing/uploads/limits.ts`). Uploads go straight from the browser to storage.

Staff screens: private hire list, calendar and report; booking page with next step, blockers, money, documents, suppliers, risk, complaints, messages and history; create and edit; rooms, packages, event types and suppliers settings; signatures; documents to sign; signing templates; parking list, booking, rates. Front of house and till: today and the next 14 days of parking, read only.

Public pages: `/booking-portal/[token]`, `/sign/[token]`, the staff portal document list, feedback form, manager outcome links, the parking guest page, opened by a signed link. The signing page links to the server-made PDF and never renders the contract's page layout itself.

API (website and till): private hire enquiry, published room and package prices, parking rates, availability, booking and payment. Every write takes an idempotency key.

## 8. Messages and scheduled jobs

Message types declared to Messaging. Hire messages go by email first, with text as the fallback. "Auto" sends without approval (the list marked automatic on 26 October 2026 in `lib/private-bookings/sms-approval.ts`). A new type not marked auto waits for approval.

| Group | Types |
|---|---|
| Hire, auto | enquiry received, deposit request (sent by the staff action), deposit reminders 7, 3 and 1 days, deposit received, booking confirmed, hold extended, hold expired, date changed, balance due date changed, balance reminder first and final, final payment received, cancellation (one per money outcome), event reminder, setup reminder, thank you, feedback request |
| Hire, staff alerts | new enquiry, blocked confirmation, lapsed hold not cancelled, refund owed, signature expired or declined, outcome request the day after |
| Signing | request, reminder, completed copy, secure copy link (30 days), declined or expired notice |
| Parking | payment request, payment reminder, payment received and confirmed, date changed, start reminder 3 days, end reminder 3 days, cancelled, refunded |

| Job | UK time | What it does |
|---|---|---|
| Expire hire holds | 06:00 daily | PH-22 and PH-23 |
| Hire reminders and follow-ups | 09:00 daily | deposit, balance, event and outcome messages (review requests are Messaging's) |
| Signing reminders and expiry | 09:30 daily | days 3 and 7, then expiry |
| Refund and close-out chaser | 10:00 daily | tasks for refunds owed and hires not closed out |
| Parking sweep | every 15 minutes | release unpaid, complete ended, send due reminders |
| Signing finaliser | every minute | retries completion and finished copies |

PayPal checking against our records is a Payments job. Send limits and quiet hours are Messaging's.

## 9. Links to other modules

- **Payments:** holds every order, capture, payment, refund and receipt. Refund policy rows for private hire and parking hold the percentages, windows and promises in PH-61 to PH-69 and PH-107.
- **Invoices:** holds hire invoices, extra charge invoices and quotes (quote validity and editing rules, review decision 19, are set there). Quotes are Orange Jelly invoice quotes with no link to private hire beyond using the signing service.
- **Customers:** the only holder of names and contact details.
- **Messaging:** every send, template, consent, limit, approval queue and message history.
- **Settings store:** deposit, hold, due date, charges, capacity, bank holidays, licensing hours, contact details.
- **Table bookings:** reads the hire room function; a hold or confirmation that would take a space diners have booked is refused.
- **Employees:** staff documents use the signing service; their wording and life cycle belong to that chapter.
- **Calendar:** one entry per held, confirmed or completed hire, removed on cancel or release, titled with status, reference and customer name.
- **Scheduler, audit log, AI agent bridge:** shared services; the bridge calls the same commands.

## 10. Moving the history across

Private hire and parking switch in wave 3, on one morning with Customers, table bookings and the other guest modules (overview section 9), so the room clash check is always inside one database. Everything moves, with old ids kept for tracing.

- The signing service is built in wave 0, because quotes and onboarding use it first. Open signing documents stay in the old app until the module that raised them moves.
- Until wave 3 the old app keeps creating, voiding and taking payment on private hire invoices. From wave 1 it takes each new invoice number from the new Invoicing module by a keyed call, so numbering has one source, and the new app shows those invoices read-only from an hourly copy. They move with private hire in wave 3 (SW-20).

| Old | New |
|---|---|
| draft with no live hold, no deposit asked, no payment | enquiry |
| draft with a live hold, or deposit paid or waived | hold |
| draft with a lapsed hold, deposit asked, unpaid | hold, with a staff task (never auto-cancelled during the move) |
| draft with a lapsed hold, deposit never asked | enquiry |
| confirmed, completed, cancelled | the same |
| auto, e-signature, deposit payment or staff acceptance | `hire_agreements` with that method |

Dirty data to handle, each listed in a reconciliation report:
- Placeholder dates of "today" and 12:00 where the date was never known: cleared and marked to confirm.
- The date marker inside internal notes: moved to the flag and removed from the note.
- Stored totals of 0: totals are recalculated from lines and compared with the old view.
- Customer names held four ways: matched through the customer link; unmatched rows go through find-or-create and are listed.
- Past hires still confirmed, deposits with no outcome and balances with no payment (`close-out.ts` records that these existed): kept as they are with a close-out task, never guessed.
- Waivers marked signed with no file or signature: carried as "recorded signed, no evidence held".
- Contracts with no terms snapshot: never flagged out of date.
- Deposits recorded on the booking with no payment row: turned into ledger entries from the PayPal ids or recorded method, and flagged if neither exists.
- Free text supplier rates: kept as text.
- Old Stripe or cash records: kept as history with their method.
- Parking rows where booking and payment states disagree: resolved from the money records and listed.

Switch-over day:
- **Open signing documents:** rows, events, files and link hashes copy across with the same hashing and web address, so emailed links still work. Every signed copy is checked file by file against its fingerprint.
- **Links already sent** (portal links, copy links, parking guest links where sent): the new app accepts them until they expire, checking each against the key it was issued under, held as its own setting.
- **Holds:** expiry times copy unchanged. The old expiry job is turned off before the new one is turned on.
- **Reminders:** sent stamps and message history copy across first, so no backlog is sent.
- **Payments in flight:** the one PayPal webhook, on the new app since wave 1 (SW-19), stops passing hire and parking events to the old app and recognises old order ids; unpaid parking keeps its pay-by time.
- **Calendar entries:** ids copy across so no duplicates appear.
- **Queued texts:** those awaiting approval move to the Messaging approval queue, and those already queued for a later time are moved into the new queue and keep their due time. Nothing queued is cancelled silently.
- **Website:** moves to the v1 enquiry and parking endpoints at the same switch; the new app also answers the old route shapes for a short overlap (SW-17).

## 11. Retired

- The separate Christmas private booking create path (`/api/external/create-booking`) and the closed `POST /api/public/private-booking`.
- `expireBooking`, the second monitor schedule in GitHub workflows, and the flag `PRIVATE_BOOKING_UPCOMING_EVENT_SMS_ENABLED`.
- The `draft` status, the keyword risk list, the hard-coded room id and hard-coded contact details.
- Hand-set waiver status, `waiver_status` "overdue", and payment deletion.
- SQL functions `queue_private_booking_sms`, `should_send_private_booking_sms`; views `private_booking_sms_reminders`, `private_booking_summary`.
- Unread columns `bar_tab_approved_by`, `cancellation_evidence_document_id` (values archived), and the unwritten high-power approval stamp.
- Old style portal tokens.
- `includes_waiver` and the combined contract and food agreement form (history kept); unused `supersedes_id` use.
- Redirect-only pages for items, communications, contract and settings.
- Unused parking code and RPCs: the `ParkingService` class, unused lookups, the two create functions, the duplicate payment completion writers, never-written reminder flags.
- Any unused duplicate screen component; only screens with a route are rebuilt.

## 12. Acceptance checks

Private hire:
1. A Christmas form request and a website enquiry both create an enquiry with no hold, no deposit and no calendar entry.
2. Confirming an unpaid, unwaived booking is refused from the screen, the API and the agent bridge.
3. The portal shows no pay button, and the order command refuses, until the deposit has been asked for.
4. A deposit paid after the date changed is recorded, the contract stays unaccepted and a resend task exists.
5. Changing the guest count voids the open contract and requires a new food agreement signature.
6. Ticking "Outside food" alone, or choosing a flagged package alone, each makes a food agreement required.
7. A finished contract shows both signatures and a finished food agreement shows its signature.
8. On a locked booking, edit, staff payment, cancel and remove are all refused, while a late PayPal capture is still recorded.
9. Removing a paid deposit starts a new hold.
10. A hold booked inside 14 days never expires later than the end of the day before the event, under both UK and UTC test clocks and across both clock changes.
11. "Kitchen supper" is not flagged by risk rules because of the letters "hen".
12. With no discount limit set, a staff discount is refused.
13. A close-out that fails part way changes nothing, and running it twice applies the deposit once.
14. A cancelled booking records the refund owed and promised date and sends no money by itself.

Signing and parking:
15. Resending a closed request is refused; a failed resend leaves the earlier link working.
16. Replaying a completion changes nothing the second time.
17. A parking payment arriving by webhook first sends the same confirmation as one arriving by return page.
18. Late money on a full date is refunded and alerts a manager, and the capacity limit is never passed by two bookings made at once.
19. A full refund of a completed stay leaves it completed.
20. The guest page shows "paid" only when the ledger says so.

Public write paths, each with a test that breaks a dependency and checks the person sees the failure and a way forward, and that an alert is raised:
21. Website enquiry, with the database down: an error and a phone fallback from the rules screen, never a success message.
22. Portal deposit order and capture, with PayPal or the database failing: an error, no false "paid", and any captured money found by reconciliation.
23. Sign, decline and date of birth check, with storage or database failing: nothing marked signed, the signer told to try again.
24. In-person signing and signature image upload, with storage failing: the same.
25. Completion command failing after a signature: the signature stands, the finaliser retries, staff are alerted if it keeps failing.
26. Feedback form and manager outcome links, with the database down: an error, nothing silently lost.
27. Website parking booking, with the database down: an error and no space held.
28. Parking payment capture and retry, with PayPal failing: an error and the booking still unpaid.
29. Hire and parking payment webhooks, with the database down: a failure reply so PayPal sends again, and no duplicate entry when it does.
30. An enquiry or parking booking whose confirmation message fails to send is still saved and shows on staff screens with the send failure.
