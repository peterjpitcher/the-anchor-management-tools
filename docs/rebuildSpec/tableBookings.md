# Table bookings, deposits, front of house and back of house, tables, hours and availability

## 1. Purpose and who uses it

This module takes table bookings, decides what times can be offered, seats guests and keeps the pub's opening and kitchen hours.

- Guests: book on the website, pay a deposit, and change, cancel or confirm through a private link.
- Staff: run the floor on the iPad front of house screen and on the till.
- Managers and owners: run the back office, set the rules, and publish hours.
- The website and the till: read availability, hours and published rules, and send commands through the API.

Private hire enquiries (including the Christmas enquiry that today posts to `external/create-booking`) belong to the Private hire chapter.

## 2. What it must still do

- Book food, drinks and Christmas tables, from the website, by staff and as walk-ins.
- Record high chairs, outside seating, accessibility need, dietary and allergy notes, celebration and special requests.
- Take, chase, waive and refund deposits, by PayPal (on the website or by link) or cash at the bar.
- Offer live availability, kitchen load and a busy indicator.
- Allocate tables, join tables, move, pin and hold tables.
- Seat, mark left, no-show, undo, cancel, change time and party size, record a walkout.
- Let guests change, cancel, confirm "still coming", reply to a no-show and choose Christmas food.
- Run seasonal booking periods, food pre-orders and reminders, and follow up unfinished Christmas bookings.
- Convert a booking to Christmas, message one guest or many, and tell Messaging which visits can be asked for a review.
- Show staff lists: not yet confirmed, not told of a cancellation, still open from earlier.
- Print booking sheets, pre-order sheets and totals, and show reports.
- Hold opening hours, kitchen hours and special dates, with history and an impact check.
- Warn when website bookings stop, and summarise refused online bookings.

## 3. What the rebuild changes

| Problem today (review 01 unless stated) | Design |
|---|---|
| At least six ways to create a booking, on different engine versions (s3) | One `tableBookings.create` command. "Who is asking" (guest, staff, till, event) is an input. |
| Override and walk-in bookings (s3) | Same command. Each skipped rule is named, permitted and audited. |
| Five cancel routes with different results (s3, s4.4, s4.9) | One `tableBookings.cancel` command with one permission and one refund decision. |
| Front of house and back office change time and tables differently (s3) | One command for each change, used by every screen. |
| Live database functions differ from the repository (opening note) | The engine is versioned code. The old live functions are dumped and used as the reference before build. |
| Date and time stored twice; three party sizes; several deposit columns (s6) | One start and end, one party size, deposit money only in Payments. |
| "Seated" and "left" are not statuses, so past bookings stay "confirmed" (s4.10) | A full status list, with automatic completion. |
| Allergies saved by a second write that can fail (s4.14) | Saved in the same transaction as the booking. |
| Website builds its own time grid and pre-check (review 09 s4.1) | The app returns the finished list of times. The website builds nothing. |
| Rules typed on the website and in database functions (review 09 s4.2) | One settings store. Published through the API. |
| Two pacing systems and two hours APIs (s3) | One pacing model and one hours API. |
| Till writes: retries and staff identity (review 09 s2a, s5) | Every write carries a key, and the till sends the real staff member. |
| Which commands the till may run (review 09 s2a) | The till has its own allow list of commands. |
| Phone number typed into messages (s4.16) | Contact details come from settings. |
| No prompt when the Christmas period ends (s4.17) | A scheduled check asks the owners to set the next one. |

## 4. Decided rules

Figures below are the starting values for the rules screen. Changing one there changes the app, the website and the till.

### Deposits and refunds

- **TB-1** A party of 7 or more pays a deposit of 1,000 pence a person, on any day (`lib/table-bookings/deposit.ts`). (already decided by Peter, 6 December 2026)
- **TB-2** A Christmas booking pays 1,000 pence for each Christmas diner at any party size, and if the group rule gives a larger sum only the larger sum is owed (`deposit.ts`). (already decided by Peter, 26 November 2026)
- **TB-3** A manager's waiver beats every deposit rule and records who, when and why. (recommended default)
- **TB-4** The amount due is stored on the booking when it is made or resized and is never worked out again just to show it. (recommended default)
- **TB-5** A change to the deposit rule applies to new bookings and growing parties only, never to bookings already taken. (already decided by Peter, 6 December 2026)
- **TB-6** A group deposit is refunded in full when the guest cancels 2 or more whole London days before the booking date, and not at all closer than that. (already decided by Peter, 6 December 2026)
- **TB-7** A seasonal deposit keeps the cut-off it was sold with, all or nothing; the figure lives only in the refund policy table of Money and finance (FN-20). (already decided by Peter, 6 December 2026)
- **TB-8** The group and Christmas cut-offs stay different, and both are shown together on the rules screen, stored as rows of the Payments refund policy. (recommended default)
- **TB-9** If the pub cancels, everything held is refunded, and a manager may choose a different amount with a reason. (recommended default)
- **TB-10** Money that arrives after a booking was cancelled is refunded in full automatically, and for a no-show or completed booking a manager decides. (recommended default)
- **TB-11** A cash deposit refund creates a task on the shared `tasks` list to hand the cash back, and it is not marked refunded until a person confirms it. (recommended default)
- **TB-12** A party that grows from under 7 to 7 or more waits for payment until the earlier of its start and 24 hours, then is cancelled if unpaid, and dropping back under 7 clears it. (already decided by Peter, 6 December 2026)
- **TB-13** A party that crosses the deposit line inside 24 hours of its start stays confirmed with the deposit owed, and a seated party is never asked. (already decided by Peter, 6 December 2026)
- **TB-14** A group party that shrinks 2 or more days ahead and still owes a deposit is refunded the difference to PayPal automatically; cash, seasonal, under 7 and later changes are flagged for a manager. (already decided by Peter, 6 December 2026)
- **TB-15** An unpaid hold is cancelled 10 minutes after it expires, but if PayPal cannot be read it waits up to 2 further hours and then a manager is told and decides (FN-10). (recommended default)
- **TB-16** Sending a new payment link for a lapsed hold needs a manager and starts a new 24 hour hold after checking the table is still free. (recommended default)
- **TB-17** Waiving, recording cash for a deposit and extending a hold are manager actions by default, and the till cannot record a deposit. (recommended default)
- **TB-18** Walk-ins of 7 or more pay no deposit unless they are having Christmas dinner. (already decided by Peter, 22 November 2026)
- **TB-19** A booking that needs a deposit is refused unless a way to pay is chosen or a manager waives it, and if no payment link can be made a website booking is not kept and the guest is told to phone. (recommended default)
- **TB-20** The table that goes with an event booking never carries its own deposit at any size, because the event takes its own money (this removes the old 10 and 15 thresholds). (recommended default)
- **TB-21** Table bookings take card money through PayPal only, and Stripe survives only as history in Payments (the till's Stripe bill payments are a different module). (recommended default)

### Party size, times and capacity

- **TB-22** A table books online up to 20 people (one setting, "largest table booking"), a bigger party is asked to call us, and it is taking a private space, not the number, that makes a booking private hire, at any size; the Christmas sit-down limits are in TB-23. (already decided by Peter, 11 December 2026)
- **TB-23** Christmas dinner is limited to 26 online and 60 for staff (`party-limit.ts`). (already decided by Peter, 10 November 2026)
- **TB-24** A Christmas party above 26 may sit at tables that are not joined. (recommended default)
- **TB-25** The smallest Christmas party is 4 (`christmas.ts`). (already decided by Peter, 6 September 2026)
- **TB-26** Online Christmas table bookings need 192 hours' notice, read from the period, while the Christmas party enquiry form, which is a private hire enquiry, keeps its own 24 hours. (already decided by Peter, 6 November 2026)
- **TB-27** A booking period holds its own dates, deposit, party limits, notice and food choice deadline, and the app refuses a seasonal booking outside its dates. (recommended default)
- **TB-28** Last food booking is 30 minutes before the kitchen closes, checked once, by the engine, for every day including Sunday. (recommended default)
- **TB-29** Sunday lunch is not a booking type, slot type or pre-order, only a day with its own hours and menu. (recommended default)
- **TB-30** Table time is 90 minutes for 1 or 2, 105 for 3 or 4, 120 for 5 or 6 and 150 for 7 or more, plus 15 on Sunday, plus a 15 minute turnaround (live settings, review 01). (recommended default)
- **TB-31** The kitchen takes 15 covers each half hour, plus a walk-in reserve of 5, counting table, private hire and event food, and a lone party always fits. (recommended default)
- **TB-32** A special date may change the kitchen pace and walk-in reserve for that date only. (recommended default)
- **TB-33** Walk-ins and drinks bookings skip kitchen pacing, and a manager may bypass it with an audit entry. (recommended default)
- **TB-34** The busy and filling indicator is worked out from the same pacing figures, with no second set of settings. (recommended default)
- **TB-35** Capacity always counts the current party size, so a late reduction frees the seats at once. (recommended default)
- **TB-36** The drinks arrivals limit (40), high chairs (2), outside seating and the table list are rules-screen values, and seating capacity is the sum of bookable tables. (recommended default)
- **TB-37** The system may move unpinned future bookings to make room, shows staff what moved, never moves a pinned booking and does not message the guest. (recommended default)
- **TB-38** A table chosen or moved by hand is pinned until staff unpin it. (recommended default)
- **TB-39** A table hold or a private hire booking blocks its tables, and creating one lists the clashing bookings without moving or cancelling them silently. (recommended default)

### Who may skip a rule

- **TB-40** Staff may book inside any notice period, including Christmas, but the screen must warn them and the skip is recorded. (recommended default)
- **TB-41** Override is a permission, not a role name, held by managers and owners, and lists every rule it skips before saving. (recommended default)
- **TB-42** A walk-in blocked by hours, notice or past time is saved through the same command with the skipped rules recorded and no message sent. (recommended default)
- **TB-43** A repeat of the same write with the same idempotency key returns the first result, replacing the 60 second duplicate check. (recommended default)
- **TB-44** A guest who already holds an active booking for that time gets that booking back as a clear answer, and nothing on it is changed. (recommended default)

### Guests, floor and records

- **TB-45** A guest may cancel at any time before the start and may change only a confirmed booking before its start. (recommended default)
- **TB-46** A guest's party size increase is capped by the same settings as booking. (recommended default)
- **TB-47** A guest's manage link stops working 48 hours after the start. (recommended default)
- **TB-48** A website booking needs an email address when the mobile is not a UK number, and for Christmas without food chosen. (recommended default)
- **TB-49** Every screen, including the till, may seat a party that has not paid its deposit, after a clear warning that is recorded. (recommended default)
- **TB-50** A booking that was seated becomes completed automatically by the end of day sweep (TB-52). (recommended default)
- **TB-51** A confirmed booking with no outcome when its trading day ends is marked a no-show, but never a table linked to an event or one still waiting for payment. (already decided by Peter, 22 November 2026)
- **TB-52** The trading day is the one defined in FN-63, its end of day sweep runs after the pub's close, even after midnight, and nothing is swept when hours cannot be read. (recommended default)
- **TB-53** A seated or completed booking cannot be cancelled or marked a no-show until staff undo the seating. (recommended default)
- **TB-54** Staff cancel and keep a booking; nobody can permanently delete one (personal data removal is done by Customers). (recommended default)
- **TB-55** A walkout is recorded as an incident with an amount and note, and never raises a charge. (recommended default)
- **TB-56** A table linked to an event is changed or cancelled only from the event booking. (recommended default)
- **TB-57** A manual staff booking length is between 30 and 360 minutes, and a closed booking cannot be edited. (recommended default)
- **TB-58** Christmas food choices reference dishes published by the till, and each pre-order line saves the item id plus a snapshot of name, price and allergens as they were when ordered; this app holds no menu editor. If the menu handover has not happened when wave 3 switches, the published menu copy is refreshed at least hourly from the old app's menu screens, which stay the one editor until then (overview SW-24), so wave 3 does not wait for the till. (recommended default)
- **TB-59** A guest is asked to confirm they are still coming at 10:00 the day before and nudged at 14:00, and silence never cancels a booking. (recommended default)
- **TB-60** A table visit makes a guest eligible for a review request only if the party was seated; Messaging owns the job and its timing (CM-64 and CM-65). (recommended default)
- **TB-61** A no-show gets one email at 10:00 the next morning, with no text fallback, and the reply is optional. (already decided by Peter, 22 November 2026)
- **TB-62** An unfinished Christmas booking gets one email at 10:00, only while still bookable online and without opt-out, and the lead, a working record that never took effect (DB-9), is removed by the audited command `tableBookings.leads.removeExpired` 30 days after its date. (already decided by Peter, 10 November 2026)
- **TB-63** Staff may send at most 3 manual messages an hour about one booking. (recommended default)
- **TB-64** If saving a Christmas lead fails, the guest carries on booking and the failure raises a visible alert to us. (recommended default)

### Hours, publishing and watching

- **TB-65** Hours are published as versions with a start date, special dates override them, and hours are always resolved by date. (recommended default)
- **TB-66** Publishing an hours change shows the bookings it affects and never cancels any by itself. (recommended default)
- **TB-67** The website and till read limits, deposits, cut-offs, periods and hours from the app, and the app enforces each one it publishes. (recommended default)
- **TB-68** The till has no command to waive, record, refund or extend a deposit, though it may make a booking and send the guest a payment link. (recommended default)
- **TB-69** When the season ends with no later period set, the owners are reminded monthly until one is added or they switch the reminder off. (recommended default)
- **TB-70** Managers are told once when there has been no website booking for 72 hours, no website availability call for 6 hours (24 during a kitchen closure of two days or more), 3 server errors in 3 hours, or a confirmed booking within 7 days with an unpaid deposit (`booking-watch.ts`). (already decided by Peter, 22 November 2026; the closure limit 23 December 2026)
- **TB-71** For a party of more than 20 that has called (TB-22), a manager may record a table through the override permission, which the till does not have. This does not apply to Christmas sit-down bookings, whose limits are in TB-23. (recommended default)

## 5. States and life cycle

Booking status is one database-enforced list. Seated, left and cancelled times are separate facts.

| From | To | Caused by |
|---|---|---|
| (new) | pending_payment | create, when a deposit is due and unpaid |
| (new) | confirmed | create, when nothing is due, it is waived, or cash is taken |
| (new) | seated | walk-in |
| pending_payment | confirmed | Payments reports paid; manager waives or takes cash; party drops below the line |
| pending_payment | cancelled | hold expires (system), guest, staff |
| pending_payment | seated | staff, with warning (TB-49) |
| confirmed | pending_payment | party grows across the line (TB-12) |
| confirmed | seated | staff or till |
| confirmed | cancelled | guest, staff, pub |
| confirmed | no_show | staff, or end of day sweep |
| seated | completed | staff marks left, or end of day job |
| seated | confirmed | staff undo |
| completed | seated | staff undo on the same trading day |
| no_show | confirmed or seated | staff, after table and deposit checks |
| cancelled | (none) | final; a new booking is made instead |

"Left" stores `left_at` and frees the table; the status moves to completed at once. Cancelled stores who (guest, staff, pub, system), why and when.

Christmas lead list: open, booked, followed_up, opted_out, then removed (TB-62).

## 6. Data

All money is in pence, all instants carry a time zone, and every status column is a fixed list.

| Table | Purpose | Key columns | Old tables folded in |
|---|---|---|---|
| `table_bookings` | One booking | reference, customer_id (empty for a walk-in with no contact), display_name (CM-7), start_at, end_at, party_size, christmas_diner_count, kind (food, drinks), period_id, status, source, deposit_due_pence, deposit_waiver, payment_charge_id, hold_expires_at, seated_at, left_at, cancelled_by, cancel_reason, no_show_at, no_show_reply, notes, allergies, dietary, accessibility, high_chairs, outside, pinned, event_booking_id, skipped_rules, outcome_recorded | `table_bookings`, hold rows of `booking_holds` |
| `table_booking_tables` | Which tables, and when | booking_id, table_id, start_at, end_at | `booking_table_assignments`, `outside_reservations` |
| `tables` | The room | number, area, seats, bookable, step_free, high_chair, priority | `tables`, `table_areas` |
| `table_joins` | Tables that may be pushed together | group, table_id | join groups, members and links |
| `table_blocks` | Tables held out of use | dates, weekday, time window, tables, reason | `table_holds` |
| `booking_periods` | Seasonal rules | dates, deposit, min and max party, notice, food deadline | `booking_periods` (its refund cut-off moves to Payments `refund_policies`) |
| `period_menu_links` | Which till dishes are offered | period_id, course, till_item_id | `booking_period_menu_items` |
| `preorder_seats` and `preorder_choices` | Food chosen per guest | booking_id, seat, course, till_item_id, name, price and allergens as ordered | covers, selections, `table_booking_items` |
| `booking_leads` | Unfinished Christmas bookings | lead_ref, contact, date, status | `table_booking_leads` |
| `booking_incidents` | Walkouts and calls made | booking_id, type, amount_pence, note, staff | walkout events, confirmation call audit rows |
| `hours`, `special_days`, `service_periods` | Weekly pub and kitchen hours, dates that differ, service windows | effective_from, date, opens, closes, kitchen windows, pace override | `business_hours_versions`, `business_hours`, `special_hours` |
| `booking_signals` | Refusals and form stalls, codes only | type, reason, page, at | `booking_funnel_events` |

Held elsewhere: rules and settings (settings store), charges, payments and refunds (Payments), sends and reminder history and review requests (Messaging), guest links (`guest_links`), follow-up tasks (`tasks`) and audit (platform), customers (Customers).

## 7. Commands and screens

All permissions are defaults until manager and staff permissions are worked out. Owners can do everything. "Guest" means a valid private link; "website" means the website's API key.

| Command | Default permission |
|---|---|
| `tableBookings.create` | guest (website), staff, till |
| `tableBookings.changeDetails` (party, notes, needs, food) | guest (own), staff |
| `tableBookings.changeTime` | staff |
| `tableBookings.cancel` | guest (own), staff |
| `tableBookings.seat`, `.leave`, `.noShow`, `.undo`, `.moveTables`, `.pin` | staff |
| `tableBookings.recordIncident`, `.recordConfirmationCall`, `.confirmByPhone`, `.markGuestTold` | staff |
| `tableBookings.requestDeposit`, `.sendPaymentLink` (live hold) | staff |
| `tableBookings.waiveDeposit`, `.recordCashDeposit`, `.extendHold`, `.renewLapsedHold`, `.chooseRefund` | manager |
| `tableBookings.convertToChristmas`, `.override` | manager |
| `tableBookings.confirmAttendance`, `.replyNoShow`, `.chooseFood` | guest (own) |
| `tableBookings.messageGuest` | staff |
| `tableBookings.messageManyGuests` | manager |
| `tableBookings.leads.save`, `.resume`, `.optOut` | website or guest |
| `tableBookings.leads.removeExpired` | job |
| `tableBookings.tables.save`, `tableBookings.tableJoins.save`, `tableBookings.tableBlocks.save`, `tableBookings.periods.save` | manager |
| `hours.saveDraft`, `hours.saveDateOverride` | manager |
| `hours.publish`, `tableBookings.rules.save` | owner |

Money is taken and returned by Payments commands. These commands call them and never touch a provider.

Staff screens:
- Front of house: today's room, bookings, walk-in, the three call lists, moves made by the system. Event, parking and voucher panels are drawn by their own modules.
- Back office: list and search, day load, booking detail, Christmas follow-ups, reports, booking sheets, pre-order totals.
- Settings: tables and joins, holds, booking rules (one page), seasonal periods, hours.

Public pages: manage booking, pay deposit, confirm attendance, no-show reply, food choices (organiser and guest). Each shows the real state and a phone number from settings when it cannot act. Old retired links show a plain "this link is no longer used" page.

API (versioned, one error shape, idempotency key on every write):
- Website: availability (offered times, deposit quote, party limits and the message to show), booking policy, periods, hours, create booking, deposit start and capture, lead save and resume, refusal and payment failure signals.
- Till: schedule, availability, tables, trading days, awaiting confirmation, why a booking left the list, and an allow list of floor commands, each with a signed staff actor. A "something changed" ping prompts the till to read again.
- Anything behind a key is never cached publicly. Public hours state their own cache time.

## 8. Messages and scheduled jobs

Message types declared to Messaging (it handles channel, consent, quiet hours, limits, kill switches and logs):

- Booking created or confirmed; booking changed; rescheduled; cancelled (with refund outcome).
- Deposit request; hold reminder; deposit received; refund sent; late payment refunded.
- Still coming; nudge; no-show follow-up.
- Food choice invite, organiser reminder, guest reminder, manager call list.
- Christmas lead follow-up.
- Staff manual message; message to many guests.
- To managers: new booking alerts, party size and deposit flags, pre-order alerts, booking watch, refusals summary, payment failure, missing next season, food order alert. Each goes to one of the addresses on the alerts screen (PL-13), and the food order alert uses the operations alerts contact. This module has no alert number or address setting of its own.

| Job | UK time | Notes |
|---|---|---|
| Deposit hold reminders and expiry | every 5 minutes | TB-15 |
| End of day: complete and no-show | hourly | acts once the trading day has ended |
| Still coming / nudge | 10:00 / 14:00 | TB-59 |
| No-show follow-up | 10:00 | TB-61 |
| Food choice reminders | 09:00 and 12:00 | period deadline |
| Food and party size drift check | 06:30 | report only |
| Christmas lead follow-up and lead clean-up | 10:00 | TB-62 |
| Booking watch | hourly | TB-70 |
| Website refusals summary | 08:00 | one email |
| Next season reminder | 09:00 daily | TB-69 |

PayPal recovery is one Payments job, replacing both booking safety crons.

## 9. Links to other modules

- Payments: owns every charge, payment and refund and the refund policy. A booking stores only the amount due, the waiver and the charge reference. "Paid" is always read from Payments.
- Messaging: all sends and reminder history.
- Customers: one find-or-create. Booking counts, no-show history and labels are worked out from bookings.
- Events: asks `tableBookings.create` to reserve tables, and supplies event food covers for pacing.
- Private hire: supplies blocked spaces and food covers; takes enquiries for a private space.
- Money and finance: defines the trading day (FN-63) and holds the refund policy, seasonal cut-offs included.
- Till: supplies dishes and allergens for food choices; consumes floor, tables and hours.
- Website: holds no rules, grid or hours logic of its own. Its bot check stays on the website.
- Rota, cash-up and reports: read published hours from here.
- Parking and vouchers: shown on the front of house screen by reference.

## 10. Moving the history across

| Old | New |
|---|---|
| `booking_date`, `booking_time`, `duration_minutes`, `start_datetime`, `end_datetime` | `start_at`, `end_at`. Disagreements are listed and checked before switching. |
| `committed_party_size` | Archived; live capacity uses `party_size`. |
| `sunday_lunch` type or purpose | food |
| confirmed and seated, not left, today | seated |
| past confirmed with seated or left time | completed |
| past confirmed never seated or left | completed with `outcome_recorded = false`, so it counts neither as attended nor as a no-show |
| visited_waiting_for_review, review_clicked | completed if the date has passed, with review dates moved to Messaging's `review_requests`; otherwise confirmed or seated |
| pending_card_capture | past: cancelled; future: listed and settled by hand before switching |
| event table with a pending deposit (old 10 to 14 case) | deposit cleared, noted in history |
| deposit amount columns, PayPal ids, `payments`, `table_booking_payments`, refunds | Payments ledger in pence, keeping provider ids and dates, including all Stripe history |
| waiver and cash method | waiver on the booking; cash payment in the ledger |
| reminder ledgers, follow-up and review claims | Messaging history, so nothing is sent twice |

- Booking references, customer links, audit history and cancel reasons are kept exactly.
- Deposit totals are checked booking by booking and in sum against the old data and PayPal. Unpaid and unverified sums are never turned into payments.
- Rows from tables no code uses (`service_slot_config`, `service_slots`, `booking_time_slots`, `table_booking_modifications`, `table_booking_sms_templates`, `table_booking_reminder_history`, `table_configuration`, `table_combinations`) and unused columns and settings go to a read-only archive, not the live tables.

Switch-over day:
- Table bookings switch in wave 3, on one quiet weekday morning with Customers, events, private hire and the other guest modules (overview section 9). Messaging and Payments are already built.
- Make the old screens read only, make the final move, check counts and totals, then point website and till at the v1 API; the new app also answers the old route shapes for a short overlap (SW-17).
- If the menu handover has not happened when wave 3 switches, the old app's menu screens stay the one place menus are edited and the published menu copy is refreshed from them at least hourly (overview SW-24), so wave 3 does not wait for the till and price and allergen changes keep reaching guests.
- Unexpired holds keep their expiry. There is already one PayPal webhook, on the new Payments module since wave 1 (SW-19); from wave 3 it keeps table booking events instead of passing them to the old app, and open PayPal orders are captured into the new ledger.
- Guest links already sent keep working, because their token hashes are carried across.
- Any open Stripe session or unsettled Stripe deposit is closed or settled by hand in Stripe before the switch, and the result recorded.
- Till actions queued before the switch are replayed once, with their keys.

## 11. Retired

- Every old create, change and cancel function and route, old write paths, and the event-only engine.
- Duplicate front of house routes for the till, and till routes the till never calls.
- Back office delete of a booking.
- `/api/business/hours` and `/api/business-hours` as two shapes: one versioned hours endpoint.
- Both booking PayPal safety crons, `generate-slots`, and load "pacing" settings.
- Charge requests, card capture, `pending_card_capture`, Stripe deposit code.
- Sunday lunch type, Sunday pre-order pages and routes, after the food choice screens cover any live use.
- Unread settings: the three fee per head keys and `restaurant_capacity`; `capacity` inside hours slots.
- The website's slot grid, service window pre-check and typed deposit, limit and season constants.
- `/table-booking*`, `/booking-success`, `/booking-confirmation` remain only as redirects to the website.

## 12. Acceptance checks

Engine and rules:
- Guest, staff, till and event creates for the same request give the same table, price and pacing result, except recorded skips.
- Party of 6 owes nothing, 7 owes 7,000 pence, 6 Christmas diners owe 6,000, 12 seats with 4 diners owe 12,000.
- A cancel exactly 2 days ahead refunds a group deposit; 1 day ahead does not; Christmas uses the cut-off it was sold with.
- Changing a setting changes the website's next availability answer and the app's enforcement, with no release.
- Two requests for the last table at once produce one booking.
- Every date test passes in Europe/London and UTC, including clock change weekends and an after-midnight close.
- Every cancel path gives the same refund, message and audit entry.
- The till is refused every deposit command in TB-68, and each floor action names the staff member.
- Migration counts, statuses and deposit totals reconcile, and an old guest link opens the right booking.

Public write paths, each tested with the dependency made to fail:

| Path | With a failure the guest sees | And we get |
|---|---|---|
| Create booking (database down) | no booking, an error and the phone number | a logged failure and website alert that does not depend on this app |
| Create booking (payment link fails) | not booked, asked to phone | manager alert, table freed |
| PayPal order (PayPal down) | cannot pay now, try again or phone; hold unchanged | payment failure alert |
| PayPal capture (database down after payment) | "we are checking your payment", never a false success | recovery job records it, alert raised |
| Lead save (database down) | booking carries on | visible alert (TB-64) |
| Lead resume or opt out | clear error and phone number | logged failure |
| Guest change or cancel | "not saved", booking unchanged, phone number | logged failure |
| Confirm attendance, no-show reply, food choice | "not saved", phone number | logged failure |
| Refusal or payment failure signal | nothing changes for the guest | website logs it and uses its own email path |

A message that cannot be sent never undoes a booking or cancellation: the guest appears on the "not told" list and staff are warned on screen.
