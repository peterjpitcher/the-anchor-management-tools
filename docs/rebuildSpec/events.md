# Events, tickets, capacity, door and check-in, event to-dos and promotion

Decision prefix: EV. Figures name their source file in the current app ("review02" and "review09" are the rebuild reviews). Every starting figure can be changed on the rules screen.

## 1. Purpose and who uses it

This module runs The Anchor's events from first draft to the morning after: what is on, who is coming, what they have booked, who turned up and how each night is promoted.

- Owners (Peter and Billy): everything.
- Managers: events, prices, refunds, free tickets, removing unused drafts, exports.
- Staff: bookings, the door, check-in and to-dos.
- Customers: the website, links in messages, replies to event texts and the public waiting list.
- The till: shows events and makes bookings. CheersAI: reads events, artwork and links for social posts.

## 2. What it must still do

- Create, edit, publish, postpone and cancel events, and remove unused drafts, with list, board and calendar views.
- Weekly repeating events, categories with defaults, FAQs, images and artwork.
- Ticket types, online discount, booking questions and named guests.
- Free, pay at the door and pay online bookings from the website, staff, front of house, till, text reply and door.
- Change seats and ticket types, add or remove guests, move a booking, cancel and refund.
- A working waiting list, and "tell me about the next one" sign-ups.
- Door kiosk: phone look-up, register, check in, walk-in. Attendance and door takings.
- Reminders, payment chasers, guest details chasers and promo messages, and telling Messaging which visits can be asked for a review.
- Event to-do checklist, marketing links, promotion copy, posters, QR pack and table talker sheet.
- Guest list PDF, booking sheets, kitchen summary, CSV export and Google Calendar copy.

## 3. What the rebuild changes

| Problem today (review02 unless stated) | Designed out by |
|---|---|
| Six ways to create a booking with different guards, five database versions (s3) | One command, `events.bookings.create`, with per-channel rules in one table |
| Six ways to cancel, three messaging styles, staff cancel not one transaction (s3, s4.9, s4.10) | One `events.bookings.cancel`, one refund calculation in Payments, one message rule, one transaction |
| Capacity box does nothing on table nights (s4.1) | Capacity always applies, tables are a second limit (EV-7) |
| "Sold out" does not stop sales (s4.2) | Sold out is calculated; staff stop sales with one switch |
| Door walk-in checks after the start (s4.3) | No direct inserts; the command checks status for every channel |
| Staff cannot replace a lapsed hold (s4.4) | One duplicate rule for all channels |
| Hold and reminder rules differ by channel without being written down (s4.5) | A hold table on the rules screen |
| Mother's Day is code on some paths only (s4.6) | A per-date "no event sales" setting |
| Refund bands bind nobody; door-paid money invisible at cancel (s4.7, s4.8) | One policy row and one ledger covering every payment method |
| Delete and export rights (s4.11) | Separate commands with their own permissions |
| What the website is shown (s4.12) | A public read model with published events and publishable fields only |
| Unused custom templates; review ask tied to promo switch (s4.13, s4.14) | Templates in Messaging; separate review switch |
| Flat estimate, invented board stages, stale comment, hard-coded values (s4.16 to s4.19) | Settings, real statuses, no typed values |
| Date maths, command rights, publish checks and send safety (s4.20 to s4.22) | Date module, command permissions, a short publish check, schema failures stop sends |
| Same fact stored twice: price, names, seats, date, sales open, category (s6) | One home for each (section 6) |
| Waiting list screens removed, join returns 410, code remains (s1, s5) | A simple working waiting list (EV-41 to EV-47) |
| The 6 ticket limit and other published limits (review09 4.2) | The app enforces every limit it publishes |
| Till event bookings: retries and staff identity (review09 2, 5) | Idempotency key required and the real staff member named |

## 4. Decided rules

### Module and event set-up
- **EV-1** All events, bookings and history move to the new database and every current feature in section 2 is kept. (already decided by Peter, 22 December 2026)
- **EV-2** Peter and Billy may run every command in this module. (already decided by Peter, 22 December 2026)
- **EV-3** An event starts as a draft and can be published only with a name, category, date, start time, booking type, payment type, ticket type and capacity setting. (recommended default)
- **EV-4** A new event cannot be dated in the past. (recommended default)
- **EV-5** Booking types are table, general and communal, default table, and old mixed events remain readable as history only. (recommended default)
- **EV-6** Every event has at least one ticket type, and price lives only on ticket types. (recommended default)
- **EV-7** Event capacity is always an upper limit, and table nights are also limited by free table seats. (recommended default)
- **EV-8** A blank capacity means unlimited on general nights only, and means "seats at free tables" on table and communal nights. (recommended default)
- **EV-9** Communal nights may set seated and standing limits, and the public is offered standing only once seats are gone. (recommended default)
- **EV-10** Places taken means confirmed bookings, live payment holds and live waiting list offers, and every screen, API and check uses that one count. (recommended default)
- **EV-11** Payment type is free, pay at the door or pay online, and it is locked once anyone has booked. (recommended default)
- **EV-12** A zero price needs the "free ticket" tick, at least one ticket type stays on sale, and a used type is switched off and never deleted. (recommended default)
- **EV-13** An online discount applies to pay online events only, ends no later than the start and is under 100 per cent. (recommended default)
- **EV-14** A change of date, time or price, a capacity below places sold, or reinstating a cancelled event needs a manager to confirm. (recommended default)
- **EV-15** A manager may remove, with the audited command `events.removeDraft`, only a draft that was never published and has nothing attached; every other event is cancelled or archived and never deleted (DB-9). (recommended default)
- **EV-16** Exporting guest data is its own permission, for managers. (recommended default)
- **EV-17** A changed web address keeps the old one, and the public API says where it moved. (recommended default)
- **EV-18** One upload rule covers all event images, starting at 25 MB (source `src/lib/events/imageVariants.ts`). (recommended default)

### Booking
- **EV-19** Every booking from every channel is made by one command with one set of checks. (recommended default)
- **EV-20** No channel may book a draft, postponed or cancelled event, or a night closed by a whole-pub private hire. (recommended default)
- **EV-21** After the start only the door and front of house may add a walk-in, with a warning if over capacity and never on a cancelled night. (recommended default)
- **EV-22** When an event is full or sales are stopped, online and text bookings are refused and staff may override with a warning and a reason. (recommended default)
- **EV-23** The online sales switch and cut-off time bind the website, text replies and waiting list acceptance, not staff, front of house, till or door. (recommended default)
- **EV-24** A date can be marked "no event sales" with a reason, and every channel obeys it, which replaces the Mother's Day code rule. (recommended default)
- **EV-25** Website and text reply bookings are limited to 6 tickets (figure from website `lib/constants.ts`). (already decided by Peter, 2 December 2026)
- **EV-26** Staff, front of house and till bookings are limited to 20 tickets each (figure from `src/app/api/event-bookings/route.ts`). (recommended default)
- **EV-27** A customer has one live booking per event, a lapsed unpaid hold is replaced, and more places are added by changing that booking. (recommended default)
- **EV-28** A booking is for a customer found or created by the Customers module, except a same-day walk-in who gives no phone or email, whose booking holds only a display name (CM-7). (recommended default)
- **EV-29** Every booking has ticket lines, and guest names and answers attach to those lines. (recommended default)
- **EV-30** A website payment hold lasts 15 minutes and every other payment hold 24 hours, never past the event start (source `src/services/event-bookings.ts`). (recommended default)
- **EV-31** A hold is released 10 minutes after its time, but never while the guest is checked in or PayPal is still deciding (source `src/app/api/cron/event-booking-holds/route.ts`). (recommended default)
- **EV-32** A website hold gets its payment link at once, and every 24 hour hold gets reminders 12 and 2 hours before it ends, whoever made it. (recommended default)
- **EV-33** A released hold tells the guest, with a one-tap rebook link for website holds lasting up to 14 days (source `src/lib/events/rebook-link.ts`), and walk-ins are not told. (recommended default)
- **EV-34** A customer may hold at most 3 unpaid website bookings and make 20 booking attempts an hour (source `src/lib/api/booking-rate-limits.ts`). (recommended default)
- **EV-35** If money arrives after a hold has gone, the booking is reinstated and confirmed if places remain, and otherwise the money is refunded in full and a manager and the guest are told (FN-8). (recommended default)

### Changes, moves, cancellation, refunds
- **EV-36** A guest may change seats, names and answers from their link, but a paid online change is a request to a manager and guests cannot cancel online. (recommended default)
- **EV-37** Guest changes are refused after the start, and guests with named places or several ticket types must ask the pub to change numbers. (recommended default)
- **EV-38** A confirmed booking can be moved once, to a published night, and a move to a dearer paid night is refused while any overpayment goes to a manager. (recommended default)
- **EV-39** The Events refund row is full money 7 or more London calendar days before, half for 3 to 6 days and none under 3 (source `src/lib/events/manage-booking.ts`). (already decided by Peter, 12 September 2026) The amount is pre-filled for staff and a manager may override it with a reason. (recommended default)
- **EV-40** Cancelling any booking with money held, however it was paid, needs a manager, and every refund is by a named person. (recommended default)

### Waiting list and interest
- **EV-41** The waiting list opens only when a published future event is full and online sales are open. (recommended default)
- **EV-42** A customer has one waiting list entry per event, for no more places than the channel's booking limit. (recommended default)
- **EV-43** Freed places are offered to the oldest waiting entry that fits, one offer at a time for each set of places. (recommended default)
- **EV-44** An offer holds its places until 24 hours after the message is sent or the event starts, whichever is first (source `supabase/migrations/20260420000005_waitlist_offer_lifecycle.sql`). (recommended default)
- **EV-45** Accepting a free or pay at door offer confirms the booking, and accepting a pay online offer starts a 24 hour payment hold. (recommended default)
- **EV-46** An expired offer ends that entry, the next entry is offered, and the person may join again. (recommended default)
- **EV-47** Staff may add, remove and offer out of turn, with a reason. (recommended default)
- **EV-48** "Tell me about the next one" needs a consent tick for each contact given and never opts an opted-out person back in. (recommended default)

### Door, attendance, money
- **EV-49** A door kiosk walk-in is one place and is refused on pay online nights and nights with required questions, where staff use the full booking form. (recommended default)
- **EV-50** "Came" is a check-in, "did not come" is ticked by staff, and nothing is marked automatically. (recommended default)
- **EV-51** There is one check-in per booking, recording how many arrived. (recommended default)
- **EV-52** The door price is the full ticket price, and staff may give the online price with a note. (recommended default)
- **EV-53** Free tickets are given by managers only, with a reason. (recommended default)
- **EV-54** A pay at door night may record one till total in the Payments ledger, and reports never add it to per-booking door payments for the same money. (needs the accountant)
- **EV-55** VAT on ticket sales, discounts and refunds follows the VAT rate held on each ticket type (`event_ticket_types.vat_rate`), and Payments applies it. (needs the accountant)
- **EV-56** The event page shows real ticket takings beside "estimated venue spend", a per-head setting starting at £25 (source `src/lib/events/stats.ts`). (recommended default)

### Cancel and move events, messages, public data, promotion
- **EV-57** Cancelling an event waits 10 minutes so it can be undone, checks the status again, then releases holds, cancels bookings and refunds all money held (source `src/lib/events/event-change-guard.ts`). (recommended default)
- **EV-58** Money taken at the bar for a cancelled event is listed as owed until a manager records the refund. (recommended default)
- **EV-59** Postponing stops sales and keeps bookings, and a guest who cannot make a moved date gets a full refund on request. (recommended default)
- **EV-60** Cancellations, postponements and date or time changes go by both email and text, and everything else goes by email with text only if no email can be sent. (recommended default)
- **EV-61** An attended event makes a guest eligible for a review request, which Messaging times and sends (CM-64), with its own switch there, separate from promo messages. (recommended default)
- **EV-62** Event promo and cross-promotion messages count towards Messaging's one shared marketing cap (CM-55 and CM-56), and Events has no cap of its own. (recommended default)
- **EV-63** There is no per-event custom message wording; wording lives in Messaging templates. (recommended default)
- **EV-64** The public sees published, postponed and cancelled events and never drafts, internal briefs or internal notes, and lists show published events unless asked. (recommended default)
- **EV-65** If places cannot be counted, the public API returns an error and never shows an event as available. (recommended default)
- **EV-66** Each event gets six to-dos due 56 days before and a WhatsApp reminder to-do due 3 days before (source `src/lib/event-checklist.ts`). (recommended default)
- **EV-67** Printing posters and table talkers is not a to-do. (already decided by Peter, 16 November 2026)
- **EV-68** Weekly series are rules in London time, a date can be skipped by hand or by a full closure, and a one-off event can replace it. (recommended default)
- **EV-69** SEO and promotion scores are advice and never block publishing. (recommended default)
- **EV-70** Guest names and answers can be removed 90 days after the event by a switch that starts off, as today (source `src/lib/events/guest-details-retention.ts`). (recommended default)
- **EV-71** Guest details are chased 3 days before the event (source `src/lib/events/guest-details-chase.ts`). (recommended default)
- **EV-72** Every till booking carries an idempotency key and the real staff member, and the till has no deposit or booking refund actions (XS-7); it may refund only till bill payments. (recommended default)

## 5. States and life cycle

Past, full and sold out are calculated, never stored as statuses.

### Event

| From | To | Caused by |
|---|---|---|
| (new) | draft | Manager creates, or copies a series date |
| draft | published | Manager publishes (EV-3) |
| published | postponed | Manager postpones |
| postponed | published | Manager sets the new date |
| published, postponed | cancel_pending | Manager cancels |
| cancel_pending | previous status | Manager undoes within 10 minutes |
| cancel_pending | cancelled | Scheduler |
| cancelled | published | Manager reinstates, confirmed (old bookings stay cancelled) |

Sales are refused in cancel_pending. A date change on a published event keeps it published and records the old date.

### Booking

| From | To | Caused by |
|---|---|---|
| (new) | held | Pay online booking or accepted paid offer |
| (new) | confirmed | Free or pay at door booking, staff comp |
| held | confirmed | Payments reports payment received, or staff record it |
| held | expired | Scheduler (EV-31) |
| held, confirmed | cancelled | Staff, manager, event cancellation or move |
| expired | confirmed | Late payment with places free (EV-35) |

A cancelled booking records a reason: staff, guest request, event cancelled, moved, or creation failed. Attendance is separate: not_recorded, came, did_not_come. Review progress is held by Messaging in `review_requests`.

### Other lists

| Thing | Statuses and moves |
|---|---|
| Waiting list entry | waiting to offered (scheduler or staff); offered to accepted (guest) or expired (scheduler) or waiting (places lost through our fault); waiting or offered to withdrawn (guest or staff); any open to closed (event cancelled or started) |
| Waiting list offer | live to accepted, expired or withdrawn |
| To-do | open to done or not_needed, and back (staff) |
| Series | active to ended (manager) |

## 6. Data

All money is in Payments. All tables carry created and updated times with time zones.

| New table | Purpose and key columns | Old sources folded in |
|---|---|---|
| events | id, slug, name, category, series, starts_at, ends_at, status, previous_status, booking_type, payment_type, capacity, seated_limit, standing_limit, online_sales_open, sales_cutoff_at, discount, promo_on, review_on, copy and SEO fields, internal_brief, questions, collect_guest_details, poster id | `events` (date and time plus `start_datetime` become starts_at; `booking_open` and `bookings_enabled` become one switch; price, `is_free` and `event_type` dropped as copies) |
| event_history | event, what changed, old and new date, old slug, who | `event_slug_history`, date move records |
| event_categories | name, slug, defaults, active | `event_categories` |
| event_faqs, event_images | event or category, content, file variants | `event_faqs`, `event_images`, `event-images` bucket, old category images |
| event_series, event_series_skips | weekly rule; skipped dates and reasons | same names |
| event_ticket_types | event, name, price_pence, vat_rate, free tick, on sale, seating type | `event_ticket_types`, event price columns |
| event_bookings | event, customer (nullable), display_name (walk-in with no contact, CM-7), status, reason, channel, places, seating, hold_expires_at, attendance, staff actor, idempotency key | event rows of `bookings`, `booking_holds`, `event_communal_seat_allocations` |
| event_booking_lines | booking, ticket type, quantity, unit price agreed, guest names, answers | `booking_items`, `attendee_names`, `attendees` |
| event_booking_moves | from booking, to booking, who | `event_ticket_transfers` |
| event_waiting_list, event_waiting_offers | entry and offer as in section 5, places, expiry | `waitlist_entries`, `waitlist_offers` |
| event_interest | customer, category, source, consent reference | next-date sign-ups, `event_interest_manual_recipients` |
| event_check_ins | booking, arrived count, when, who, method | `event_check_ins` |
| event_tasks | event, task, due date, status, who | `event_checklist_statuses` |
| event_no_sales_dates | date, reason | Mother's Day code rule |
| event_promotions | event, customer, kind, Messaging log reference | new; Messaging moves `promo_sequence` and `sms_promo_context` |
| event_legacy_archive | read-only old rows with no new use | `default_reminder_hours`, dropped columns, image backup table (Messaging moves `event_message_templates`) |

Homes elsewhere: `payments`, `event_booking_refund_requests`, `event_payment_exceptions` and `event_door_takings` money go to Payments; `event_payment_reminders` and `event_guest_details_reminders` to the Messaging log; guest tokens to `guest_links` (platform) and short links to Messaging; things a person must do to `tasks` where they are not event to-dos; customer category figures become a Customers view over bookings; table reservations stay with Table bookings, holding the event booking id.

## 7. Commands and screens

Every permission below is a default, and owners may run all of them.

| Command | Default |
|---|---|
| `events.create`, `events.update`, `events.publish`, `events.setSales` | manager |
| `events.postpone`, `events.cancel`, `events.undoCancel`, `events.reinstate`, `events.removeDraft` | manager |
| `events.ticketTypes.save`, `events.categories.save`, `events.series.save`, `events.noSalesDates.set` | manager |
| `events.series.skipDate`, `events.images.upload`, `events.artwork.compose`, `events.copy.generate`, `events.links.create`, `events.promos.send` | manager |
| `events.bookings.create`, `events.bookings.changeSeats`, `events.bookings.changeTickets`, `events.bookings.updateGuests`, `events.bookings.move` | staff (customers only through their channel) |
| `events.bookings.cancel` | staff with no money held, otherwise manager |
| `events.bookings.override` (full or stopped sales), `events.bookings.compTicket` | override staff, comp manager |
| `events.payments.recordDoor` (asks Payments) | staff |
| `events.waitlist.join`, `events.waitlist.accept`, `events.waitlist.withdraw` | staff or the customer |
| `events.waitlist.offer` (out of turn) | staff, with reason |
| `events.interest.register` | public |
| `events.door.checkIn`, `events.door.walkIn`, `events.door.register`, `events.attendance.set` | staff |
| `events.tasks.set` | staff |
| `events.bookers.message` | manager |
| `events.guestData.export` | manager |
| `events.guestList.print` (PDF, booking sheets, kitchen summary) | staff |

Staff screens: events (list, board by real status, calendar, series); event page (bookings, waiting list, tickets, guests and answers, replies to chase, attendance and takings, to-dos, promotion and artwork); all to-dos; door kiosk; categories and event rules settings; front of house and till booking panels.

Public pages and API: website event list, detail, series and categories; book and pay; guest link pages (pay, manage, rebook); waiting list join and offer accept; next-date sign-up; text reply booking. There is one payment path, used by website and guest link alike. The till and CheersAI use their own scoped, versioned endpoints.

## 8. Messages and scheduled jobs

Message types declared to Messaging (service messages unless marked marketing):

- booking confirmed, payment link, payment reminder, hold released with rebook link
- booking changed, moved, cancelled, refund outcome, change request received and answered
- event cancelled, postponed, date changed
- reminder the day before (not sent for late bookings, `src/lib/events/reminder-eligibility.ts`)
- guest details chase, attendee message from staff
- waiting list joined, offer, offer expired
- promo and next-date notice, event email campaign, reply-to-book answers (marketing)
- staff: overdue to-dos, payment exception, refund to decide, job failure

Messaging supplies the contact number, quiet hours, limits and kill switches.

| Job (UK time) | Schedule |
|---|---|
| Release lapsed holds, expire offers, send next offer | every 5 minutes |
| Finish pending event cancellations and event change messages | every minute |
| Payment reminders, day-before reminders, promo sends | every 15 minutes (Messaging applies quiet hours) |
| Google Calendar copy, stopping the orphan sweep if more than half look orphaned | every 15 minutes |
| Overdue to-do email, only when something is overdue | 08:00 daily |
| Guest details chase | 10:00 daily |
| Guest details removal (when switched on) | 03:00 Sunday |

PayPal reconciliation belongs to Payments.

## 9. Links to other modules

- Customers: identity, contacts and consent. Events stores only the customer id.
- Payments: ledger, refunds, refund policy row, refund requests, payment exceptions, PayPal. Events never stores paid or refunded amounts.
- Messaging: every send, template, log and limit.
- Table bookings: table reservations and free seats for table and communal nights, starting 15 minutes before the event, 180 minutes long if no duration is set, parties up to 20 (source `supabase/migrations/20261026135338_event_payment_confirm_communal_seats.sql`), held on the rules screen.
- Private hire and hours: whole-pub hire clashes and closures.
- Marketing and short links: campaigns, tracked links and QR codes. CheersAI reads them.
- Settings store: every limit here, published to website and till.
- Performance and reporting: read Events and Payments; no copies.

## 10. Moving the history across

Status mapping:

| Old | New |
|---|---|
| Event scheduled, rescheduled | published |
| Event sold_out | published with online sales closed |
| Event draft, postponed, cancelled | same |
| Booking pending_payment | held if live, otherwise expired |
| Booking confirmed, cancelled, expired | same |
| Booking visited_waiting_for_review, review_clicked, completed | confirmed, attendance from check-ins; review dates go to Messaging's `review_requests` |
| Booking no_show | confirmed, did_not_come |
| Waiting entry queued | waiting if the event is in the future, otherwise closed |
| Offer sent | live if unexpired, otherwise expired |
| Offer or entry cancelled | withdrawn |

Dirty data:

- Bookings with no ticket lines get one line priced as `src/lib/events/event-payments.ts` prices them today, marked derived.
- Where seats, ticket lines, names and table party size disagree, the booking's seats win and the difference goes to a review list.
- Mixed events keep the label in history; any future one is changed to table after a manager checks it.
- `is_reminder_only` rows become interest records, not bookings.
- Events missing `start_datetime` use date and time in London; unreadable ones go to the review list.
- Staff bookings after the start, several bookings by one customer, and over-capacity history are kept as they are; limits apply to new actions only.
- Check-ins with no booking are kept against event and customer.
- Money stored as decimal pounds is converted to pence and totals are matched event by event.

Switch-over day:

- Events switch in wave 3 with the other guest modules (overview section 9): a quiet weekday morning with no event, old screens read only, a final move, checks, then the switch, with website and till moved to v1 (SW-17).
- Freeze writes while copying.
- Carry live holds with the same expiry, live offers, open refund requests and exceptions, and open tasks.
- Let pending cancellations finish first. Queued event messages due later are moved into the new queue and keep their due time (customers and messaging chapter, section 10).
- Guest links, rebook links, short links, QR codes and web addresses keep working.
- PayPal orders in flight are matched by order id by the new Payments module, which has held the one PayPal webhook since wave 1 (SW-19).
- Carry "already sent" marks so no reminder, chase or review request repeats.
- Carry Google Calendar entry ids so no entry is doubled.
- Seed no-sales dates from the Mother's Day rule, and future World Cup 2026 events keep promo off.
- Compare places taken and money held for every future event before opening sales.

## 11. Retired

Code paths only; no history rows are thrown away.

- Database functions `create_event_booking_v05` to `v09` and request wrappers, old write paths, the five other cancel paths.
- `cancel_event_booking_v05` and the unused guest self-cancel.
- Old waiting list code, replaced by section 4; `mixed` mode for new events.
- Event status `sold_out` and `rescheduled`; `booking_open` and `bookings_enabled` as two switches.
- `EVENT_TICKET_TYPES_ENABLED` (types are always on), `EVENT_GUEST_DETAILS_RETENTION` (now a setting), messaging pause flags (now rules).
- World Cup and Mother's Day code rules, typed phone numbers, fallback email and calendar id in code.
- `event_message_templates`, `default_reminder_hours`, `events.event_type`.
- `/api/events/recurring` (review09 found no caller) and `/g/[token]/event-payment/checkout`, after 30 days of usage logs show no use.
- The unscheduled marketing link backfill, the old category image upload route, the duplicate payment route set.

## 12. Acceptance checks

Behaviour:

1. The same booking request through website, staff, front of house, till, text and door gives the same answer except where a rule names the channel.
2. A table night with capacity below free seats stops at capacity.
3. Two people booking the last place at once: one succeeds.
4. No channel can book a cancelled or draft event, before or after the start.
5. A lapsed hold is replaced on every channel.
6. A no-sales date refuses every channel.
7. Cancelling a cash-paid booking shows the cash and needs a manager.
8. Refund suggestions are right at 7, 6, 3 and 2 days, across both clock changes, under London and UTC test runs.
9. Event cancellation undone within 10 minutes sends nothing and refunds nothing; otherwise each guest is told once and refunded once, even if the job runs twice.
10. A freed place offers the oldest fitting entry, and an expired offer moves to the next.
11. The public API returns no draft and no internal brief.
12. A repeated idempotency key creates one booking.
13. After migration, places taken, money held and check-ins match the old app for every event.

Each public write, with a dependency made to fail, must show the person an error with a way to reach the pub, raise a staff alert and leave no half record:

| Public write | Injected failure and extra expectation |
|---|---|
| Website booking | Database, then table reservation: nothing booked, no places held |
| Payment create | PayPal down: hold kept until expiry, guest told |
| Payment capture | Database fails after capture: payment exception raised, never a silent loss |
| Guest seat, ticket or detail change | Database fails: old booking unchanged |
| Guest change request | Request cannot be saved: guest told it was not sent |
| Rebook link read | Look-up fails: guest gets the plain event form |
| Waiting list join | Customers or database fails: no "you are on the list" message |
| Offer accept | Database or table failure: offer stays live |
| Next-date sign-up | Customers or consent store fails: error, not success |
| Text reply booking | Booking command fails: apology text or, if sending fails, a staff alert |
| Till booking | Timeout then retry with the same key: one booking; app down: till says not booked |
| PayPal webhook | Database fails: non-success reply so it is retried |

Also: a confirmation message that cannot be sent leaves the booking in place, shows it on screen and alerts staff.
