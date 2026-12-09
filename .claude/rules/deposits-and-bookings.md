---
paths:
  - "src/lib/table-bookings/**"
  - "src/lib/private-bookings/**"
  - "src/lib/bookings/**"
  - "src/app/api/table-bookings/**"
  - "src/app/api/event-bookings/**"
  - "src/app/api/private-bookings/**"
  - "src/app/api/private-booking-enquiry/**"
  - "src/app/actions/*booking*.ts"
  - "tests/**/table-bookings/**"
---

# Deposits and bookings

- **Group deposit: £10 per person for parties of 7 or more**, any day, any booking type. It is a PayPal deposit, NOT a credit card hold; holds were old functionality and any "credit card hold" language in code or templates is a bug. The threshold is 7 to stop larger groups not turning up (owner decision, 6 December 2026; it was 15 from 9 August 2026 and 10 before that). Single source of truth: `src/lib/table-bookings/deposit.ts`, pinned to the SQL function `resolve_table_booking_deposit_v02` by the parity test `create-path-deposit.test.ts`. Do not duplicate the rule anywhere else. Bookings taken before the move were left alone: never decide a deposit is owed from the party size of an existing booking, read what the booking records. The table half of an event booking takes no table deposit (`create_event_table_reservation_v05` clears it below 15, deliberately left there).
- **Group deposit refunds: in full 2 or more whole London days before the booking, nothing closer** (`GROUP_DEPOSIT_REFUND_CUTOFF_DAYS`, owner decision, 6 December 2026; it replaced the 7 day, 3 to 6 day and under 3 day bands). If the pub cancels, all of it goes back. Seasonal bookings keep the cutoff they were sold on.
- **A party that grows across the deposit line is held until it pays** (owner decision, 6 December 2026, reversing BK-044). A confirmed booking that goes from under 7 to 7 or more becomes `pending_payment` with a hold that ends at the sooner of its start and 24 hours; the timeout cron cancels it unpaid, and dropping back under the line clears it. A party already seated is never asked. The exception: a change made inside 24 hours of the start stays `confirmed` with the deposit owed (`partySizeChangeKeepsBooking`), so a table is never cancelled hours before the party arrives. A booking already over the line that owes nothing is left alone. All of it lives in `src/lib/table-bookings/staff-deposit-transitions.ts`.
- **A paid group deposit follows a party that gets smaller in time** (owner decision, 6 December 2026): reduced 2 or more days before, while the smaller party still owes a deposit, the deposit for the places dropped is refunded to PayPal automatically (`refundDepositForSmallerParty` in `src/lib/table-bookings/refunds.ts`). Cash, seasonal deposits, a party that drops under 7 and anything closer than 2 days stay flagged for a manager. `deposit_amount_locked` always stays at what was captured; what is held is that less the `payment_refunds` rows, which is what the booking sheet shows.
- **Christmas bookings** (`booking_type = 'christmas'`) take a deposit at ANY party size, so a party of 6 owes £60. A manager waiver (`deposit_waived`) beats both rules.
- Events hosted by the venue itself are exceptions to deposit rules (their `deposit_amount` may be NULL).
- **Deposits are captured by PayPal and recorded on the booking itself** (`paypal_deposit_capture_id`, `deposit_amount_locked`); no `payments` row is written. Code deciding "was a deposit paid" must read the booking, not the `payments` ledger. Stripe deposits are historical only (the last was 2026-03-14); the Stripe webhook and refund paths stay for old records. Build nothing new on Stripe.
- **Reading the `payments` ledger for deposits** misses every PayPal deposit (see Domain rules).
- **Multi-state RPC wrappers gate on `state`, never on payload presence.** The `customer_conflict` response carries the existing `booking_id`, and a null-check on it mutated a live booking on the first live table booking. Test the "customer already holds an active booking" path before shipping any booking flow; it is the commonest real retry.
- **A reconcile generator that deliberately leaves some items out of its desired set** (floating checklist tasks with an open instance) must skip them in its retract step too, or a re-run deletes live data. Never call a job safe to retry until a literal second run has been traced.
