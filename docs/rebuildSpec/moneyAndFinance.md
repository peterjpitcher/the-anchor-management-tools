# Money and finance

Decision prefix: FN. This chapter defines the Payments module that every other chapter uses, and the single finance area built on top of it.

## 1. Purpose and who uses it

One place for every pound that comes in or goes back, and one picture of how the pub and Orange Jelly are doing.

| Who | What they use it for |
|---|---|
| Owners (Peter and Billy) | Everything: the finance screen, profit and loss, checks, rates, refunds, filing machine games duty |
| Managers (default) | Refunds, approving cash-ups, vouchers, machine collections, mileage, daily targets |
| Staff (default) | Entering a cash-up, taking a payment, handing out and redeeming vouchers |
| Customers | Paying online, getting a refund, using a voucher |
| Till | Cash-ups, daily figures, targets, vouchers, phone payments of a bill |
| Website | Deposit, ticket and parking payments through the API |
| Jobs and the AI agent bridge | The same named commands as the screens |

The Anchor and Orange Jelly are one company (Orange Jelly Limited) but two businesses inside the app. Every money record carries one of them.

## 2. What it must still do

- Take online payments for table deposits, event tickets, private hire deposits, parking and invoices, and take phone payments of part of a till bill.
- Record money taken by cash, card machine, bank transfer, cheque or other means.
- Refund in full or part, through the provider or by hand, and track money still owed back.
- Receive provider notices, reconcile stuck payments, record fees, and alert on reversals and failures.
- Show money taken online, with refunds and fees, and export it as CSV.
- Daily cash-up with cash count, sales split, approval, weekly grid and print, history, spreadsheet import and the till's end of day send.
- Vouchers: types and offers, printed batches, hand out, redeem, undo, balance vouchers, reminders, expiry, the till routes, the terms sheet and the website terms.
- Machine games duty: collections, quarter returns, box figures, machine count, filed and paid.
- Mileage: trips with legs, destinations, distances, drivers, cars, HMRC and fuel VAT reports, OJ Projects trips.
- Daily and profit and loss targets, the dashboard money figures, profit and loss with PDF, insights, the Friday manager report and the quarter pack figures.

## 3. What the rebuild changes

| Problem found | How it is designed out | Finding |
|---|---|---|
| Payment facts live in at least six places, and a paid deposit may be missing from the payments table | One payments ledger and one refunds ledger; bookings store no paid amounts | review06 s6; review08 s4 |
| Money is pounds in most places and pence in a few | Whole pence everywhere | review08 s4 |
| Refund code written three times; event refunds stored differently | One refund command and one refunds table | review06 s3 |
| The table refund rule across cancel and refund screens | Every refund is priced by the same policy table | review06 s4 Payments |
| Five reconciliation jobs, two with no run record | One reconciliation job with run records and alerts | review06 s3 |
| Old per-area PayPal webhook addresses; unused Stripe checkout code | One webhook per provider; dead paths not rebuilt | review06 s5; review01 |
| Amount matching allows 1p on one path and none on another | Exact pence on every path | review06 s3 |
| Cash-up status moves | Status moves and permission enforced by the command and the database | review06 s4 Cashing up |
| Removing a cash-up | Void only | review06 s4 |
| Three different gap thresholds | One rules screen, one set of figures | review06 s4 |
| Takings worked out in five places with different filters | One takings function on the trading day | notesMileageMgdInsights s3 |
| Date target overrides ignored by the dashboard and cash-up screens | One target function | notesMileageMgdInsights s4 |
| Profit and loss mixes sales with and without VAT | Sales and takings are two labelled figures, never swapped | notesMileageMgdInsights s4 |
| Dashboard week and last year comparisons use mismatched days | Complete Monday to Sunday weeks | notesMileageMgdInsights s4 |
| Fuel VAT rate table ran out on 30 November 2026 and nobody was told | Dated rates on screen with an expiry warning | notesMileageMgdInsights s4 |
| MGD lock and totals | Database lock; open totals derived, filed totals frozen | notesMileageMgdInsights s4 |
| Chart clicks give wrong date ranges; four meanings of "year" | One period module | notesMileageMgdInsights s4 |
| Manager report is silent when there are only amber items | Sends every Friday | notesMileageMgdInsights s4 |
| Cash-up, machine duty, wages and bills never meet | One trading day record and a checks screen | recommended default |
| Till phone payments are never compared across the two systems | Daily check of the till's online figure against the ledger | review09 s2 |
| Voucher actions differ between web, front of house and till | One voucher service | review06 s3 |
| No business field, so both businesses are summed together | Business on every money record | review06 s2 Receipts |

## 4. Decided rules

### General and ownership

- **FN-1** Every money record carries a business, The Anchor or Orange Jelly, and every report can be shown for one business or both together. (recommended default, following Peter's decision of 22 December 2026 to keep the two businesses separate in the app)
- **FN-2** Private hire money, including its invoices, belongs to The Anchor even though Orange Jelly Limited issues the documents, and consultancy money belongs to Orange Jelly. (recommended default)
- **FN-3** All money is stored as whole pence, and only the Payments module writes payments and refunds. (recommended default)
- **FN-4** A booking, hire or invoice never stores "paid" or a paid amount of its own, because those states are worked out from the ledger. (recommended default)

### Payments

- **FN-5** A payment or refund is never deleted; a wrong hand entry is voided with a reason by a manager. (recommended default)
- **FN-6** The provider amount must match the amount asked for to the penny, and any difference is recorded as received, not treated as settled, and raised as an exception. (recommended default)
- **FN-7** An overpayment is recorded in full, flagged, and a refund of the extra is offered to a manager. (recommended default)
- **FN-8** Money that arrives after a cancellation, including a lapsed hold, is refunded in full automatically and a manager is told, unless the owning module can still honour the booking (it reinstates it) or its chapter says a manager decides (private hire, PH-15). (recommended default)
- **FN-9** An outage, timeout or unclear provider answer is never treated as a failure or a decline; the payment stays pending until the provider answers. (recommended default)
- **FN-10** A booking module does not release a hold while its payment is still being checked, for up to 2 hours, after which a manager is told and decides. (recommended default)
- **FN-11** A payment request expires at the time the calling module gives (so private hire's and parking's own hold lengths stand), or 24 hours after it was made when none is given, once the provider confirms no money was taken. (recommended default)
- **FN-12** A provider fee that is not known stays empty and is shown as unknown, never as zero. (recommended default)
- **FN-13** A reversal, chargeback or refund that cannot be recorded alerts the money alerts address on the alerts screen (PL-13), once per record and kind in 30 days. (recommended default)
- **FN-14** Every ledger row says whether the money is already inside till takings, so that money is never counted twice. (recommended default)
- **FN-15** Stripe stays for till phone payments and for refunding old Stripe deposits only, and Stripe checkout for bookings is not rebuilt. (recommended default)
- **FN-16** A till phone payment is between 1p and 10,000 pounds and is answered "declined" only when Stripe says so. (recommended default)
- **FN-17** Till phone payments stay out of the online income report. (already decided by Peter, 13 December 2026) They are recorded in the ledger with their own kind (product till_bill) so they can be reconciled. (recommended default)

### Refunds

- **FN-18** Each product keeps its own refund rule, all rules live in one table with dated versions, and the version in force when the customer paid is the one applied. (recommended default)
- **FN-19** A table deposit for a large group is refunded in full when the guest cancels 2 or more London days before, otherwise not at all. (already decided by Peter, 6 December 2026)
- **FN-20** A seasonal table deposit uses the cut-off in the refund policy version in force when it was paid (7 days for Christmas 2026), where zero means never refundable, and the figure is held only in the refund policy table. (recommended default)
- **FN-21** A smaller party gets a part refund of a group deposit only when changed 2 or more London days before, and not on seasonal bookings. (recommended default)
- **FN-22** An event ticket is refunded in full 7 or more London days before, half from 3 to 6 days, and nothing inside 3 days. (already decided by Peter, 12 September 2026)
- **FN-23** A private hire deposit cancelled 30 or more days before is refunded less 5% and any direct costs already incurred or committed (PH-61), inside 30 days a manager decides how much to keep, and balance payments are always refundable. (recommended default)
- **FN-24** A private hire with no date yet counts as 30 days or more away, and an open dispute goes to a manager. (recommended default)
- **FN-25** A parking payment cancelled 24 hours or more before arrival is refunded less the payment processor's fee on the original payment, and inside 24 hours nothing is refunded except at a manager's discretion (PH-107). (already decided by Peter, 7 October 2026) Cancelling always asks about the refund and tells the customer, and the refund screen shows the fee to deduct for the person to confirm. (recommended default)
- **FN-26** When the pub cancels, everything paid and still held is refunded in full. (recommended default)
- **FN-27** A refund goes out by itself only where the policy row says so, and otherwise staff screens fill in the policy amount and only a manager may pay a different amount, with a reason, up to what is still held. (recommended default)
- **FN-28** A refund a person issues needs a named person with refund permission. (recommended default)
- **FN-29** PayPal refunds are offered for 180 days after capture, and after that the refund is made by hand and recorded. (recommended default)
- **FN-30** A cash or bank refund shows as "owed" until a person confirms the money was handed over. (recommended default)
- **FN-31** A private hire deposit is held for up to 48 hours after the event and then refunded if there is no damage and the event went ahead as planned (PH-67), and it stays on the manager's list until done. (already decided by Peter, 11 December 2026)

### Cashing up

- **FN-32** There is one live cash-up per trading date, and a voided date counts as missing until a manager enters a new one. (recommended default)
- **FN-33** An approved cash-up is never edited in place; a manager reopens it with a reason. (recommended default)
- **FN-34** Cash-ups are voided, never deleted. (recommended default)
- **FN-35** A different person approves where two people are available, otherwise the record shows it was self-approved. (recommended default)
- **FN-36** A gap over 5 pounds, between sales and takings or between expected and counted money, needs a note before submitting, and over 50 pounds shows red everywhere. (recommended default)
- **FN-37** A day sent by the till is read only until a manager takes it over, and the till can never overwrite a hand entry or an approved, locked or voided day. (recommended default)
- **FN-38** Cash counts are whole notes and coins, cash taken is the count less the float, and service charge is kept apart from sales. (needs the accountant)
- **FN-39** Only submitted, approved and locked cash-ups count as takings, and drafts are shown separately. (recommended default)
- **FN-40** The net take of each machine collection is entered on the cash-up for the collection date as its own line, outside takings and sales, and can be added even on a till-sent day. (needs the accountant)
- **FN-41** A cash-up is missing when a day the pub was open has none 3 days later, looking back 365 days. (recommended default)

### Vouchers

- **FN-42** A voucher is redeemed as a way of paying at the till, so it creates no ledger payment and no new income. (needs the accountant)
- **FN-43** A voucher may be valid for at most 90 days everywhere, unless a manager overrides it. (recommended default)
- **FN-44** A voucher past its date counts as expired at once, and only a manager may redeem it anyway, with a reason. (recommended default)
- **FN-45** Staff may undo a redemption for 60 seconds, the till may undo one for the order that used it at any time, and a manager may undo with a reason. (recommended default)
- **FN-46** A balance voucher is only issued for a fixed money voucher with no till offer, once per original, with the same expiry date. (recommended default)
- **FN-47** Front of house web users may read the voucher list and history without manage rights. (recommended default)
- **FN-48** Reminders go 7 and 3 days before expiry, "expiring soon" lists 14 days, and low stock means 5 or fewer. (recommended default)
- **FN-49** Every voucher action records the named person who did it, including actions from the till. (recommended default)

### Machine games duty

- **FN-50** MGD quarters are February to April, May to July, August to October and November to January, defined only in the period module. (recommended default)
- **FN-51** Duty is net take multiplied by the dated MGD rate (20% today), one rate only, and the wording about a second rate is removed. (needs the accountant)
- **FN-52** A return can be marked submitted only after its quarter ends, and marked paid only with a real payment date. (recommended default)
- **FN-53** A submitted or paid quarter is locked in the database, its figures are frozen, and only an owner can reopen it with a reason. (recommended default)
- **FN-54** The quarter pack for a calendar quarter carries the MGD quarter that starts in its second month, and prints both date ranges. (needs the accountant)

### Mileage

- **FN-55** HMRC mileage rates come from the dated rates table (45p then 25p from 6 April 2023, 55p then 25p from 6 April 2026, changing at 10,000 miles), banded per driver per tax year across both businesses. (needs the accountant)
- **FN-56** Fuel VAT is the advisory fuel cost divided by 6 and rounded down per driver, and a period with no rate shows "rate missing" instead of a figure. (needs the accountant)
- **FN-57** A trip cannot be in the future, starts and ends at home base, and its typed distances are remembered only when the trip saves. (recommended default)
- **FN-58** A trip is voided with a reason instead of deleted, and every export is audited. (recommended default)
- **FN-59** An OJ Projects trip is read only in mileage and shows as its own line in the destination report (as do journeys home, so it adds up), and a missing OJ driver flags the trip instead of blocking the OJ entry. (recommended default)
- **FN-60** An owner edits drivers, cars and the home base address on screen, home base is never deleted, and each mileage claim records the date it was paid. (recommended default)
- **FN-61** What Orange Jelly charges a client per mile stays separate from the HMRC repayment rate. (recommended default)

### Takings, targets and the financial picture

- **FN-62** One trading day record per business and date is where all financial records for that date meet. (recommended default)
- **FN-63** A trading day is named by the London date it starts on and runs from 05:00 UK time (set on the rules screen) to the same time the next day, so a late close stays on the night it began; till money takes the date the till gives it, and all other money uses the London calendar date. (recommended default)
- **FN-64** "Takings" includes VAT and comes from the counted cash-up, "sales" excludes VAT and comes from the till, and every figure is labelled with which it is. (needs the accountant)
- **FN-65** Online booking income is its own line, dated by the day the money was taken, shown beside the visit date, limited to the first and last dates of the period, and left out of total sales. (needs the accountant)
- **FN-66** Profit and loss includes pending and "cannot find" bank lines marked as unfinished, takes off refunds, and shows costs as paid including VAT. (needs the accountant)
- **FN-67** Wages in the daily and profit and loss figures come from the pay engine (until wave 2, a read-only feed from the old app, refreshed at least hourly and labelled as such, SW-21), and wage bank lines are used only as a check, never added again. (needs the accountant)
- **FN-68** The business year is the calendar year, the tax year is used only for mileage, and weeks run Monday to Sunday. (recommended default)
- **FN-69** A date target replaces the weekday target everywhere, and a date target of zero means no target that day. (recommended default)
- **FN-70** A figure that cannot be read shows as "unknown", never as zero, and totals are worked out in the database so nothing is cut off. (recommended default)
- **FN-71** The manager report is sent every Friday from 06:00 London time even when nothing is red, waiting until 09:00 for any part that could not be checked; this module owns the report and its job, and other modules only supply figures. (recommended default)
- **FN-72** A private hire cancellation refund is promised within 10 working days and stays on the manager's list until done (PH-66). (recommended default)
- **FN-73** A customer credit is money held for a customer or counterparty from a credit note or overpayment, kept as a balance in `customer_credits`, and used only against a later invoice or paid back, where repaying a credit is a refund that refers to the credit, not to a payment id. (recommended default)

### Where the figures come from

| Rules | Source file of the figure |
|---|---|
| FN-10, FN-11 | `api/cron/table-booking-deposit-timeout/route.ts`, `api/cron/event-paypal-reconciliation/route.ts` |
| FN-13, FN-16 | `src/lib/money-alerts.ts`, `src/lib/till/bill-payments.ts` |
| FN-19, FN-21, FN-22 | `src/lib/table-bookings/deposit.ts`, `refunds.ts`, `src/lib/events/manage-booking.ts` |
| FN-20 | live booking period row, review01 |
| FN-23, FN-24, FN-25 | `src/services/private-bookings/financial.ts`, `src/lib/contract-template.ts`, `src/lib/parking/change-dates.ts`, website `docs/SSOT.md` §7 |
| FN-29, FN-31, FN-72 | `src/app/actions/refundActions.ts`; website `docs/SSOT.md` §11, `src/lib/contract-template.ts`, `src/lib/private-bookings/refund-due.ts` |
| FN-36, FN-41 | `src/lib/cashing-up/sales-gap.ts`, `src/services/cashing-up.service.ts`, `src/lib/insights/thresholds.ts`, `src/app/actions/missing-cashups.ts` |
| FN-43, FN-45, FN-48 | `supabase/migrations/20261215150000_voucher_slips.sql`, `src/lib/vouchers/constants.ts`, `src/app/actions/vouchers.ts` |
| FN-50, FN-51 | `src/lib/mgd/quarterMapping.ts`, `supabase/migrations/20260405130000_mileage_expenses_mgd.sql` |
| FN-55, FN-56 | `src/lib/mileage/hmrcRates.ts`, `src/lib/mileage/report/model.ts` |
| FN-71 | `src/lib/manager-report/schedule.ts`, `delivery.ts` |

## 5. States and life cycle

All states are fixed lists enforced by the database. Only the listed moves are allowed.

### Payment

| State | Meaning | Moves to |
|---|---|---|
| requested | Asked for, provider order or intent made | pending, succeeded, failed, cancelled, expired |
| pending | Approved or held but not captured, or the provider answer is unknown | succeeded, failed, cancelled, expired |
| succeeded | Money taken or recorded | reversed, voided (hand entries only) |
| failed | Provider says no money was taken | end |
| cancelled, expired | Request withdrawn or timed out | succeeded only if the provider later proves money was taken (then FN-8 applies) |
| reversed | Chargeback or provider reversal | end |
| voided | Hand entry made in error | end |

"Part refunded" and "refunded" are worked out from completed refunds. "Held", "applied", "kept" and "earned" are worked out from the booking.

### Refund

| State | Meaning | Moves to |
|---|---|---|
| awaiting_approval | A manager must agree the amount | approved, cancelled |
| approved | Amount reserved against the payment | sending, owed, cancelled |
| sending | Asked of the provider, answer not yet known | completed, failed |
| owed | To be handed over by cash or bank | completed, cancelled |
| completed | Money has gone back | end |
| failed | Provider refused, reservation released, manager told | approved (retry), owed |
| cancelled | Dropped with a reason | end |

The reservation is atomic, so two refunds can never exceed the amount paid.

### Voucher

generated to issued or cancelled; issued to redeemed, expired, cancelled or replaced; redeemed back to issued by undo (FN-45); expired to redeemed only by manager override.

### Cash-up

| From | To | Who (default) |
|---|---|---|
| draft | submitted | staff |
| submitted | approved, or back to draft with a reason | manager |
| approved | locked, or back to draft with a reason | manager |
| locked | approved, with a reason | owner |
| draft, submitted, approved | voided, with a reason | manager |

A voided date takes a new draft. The voided record stays in history.

### MGD quarter

open to submitted (after quarter end); submitted to paid; submitted or paid back to open (owner, reason). Reopening keeps the filed figures in history and clears the submitted and paid marks.

## 6. Data

All amounts are `_pence` whole numbers. All times carry a time zone. All tables carry `business` where they hold money.

| Table | Purpose | Key columns | Old tables that fold in |
|---|---|---|---|
| payments | Every payment | product (table_deposit, event_ticket, private_hire, parking, invoice, till_bill, voucher), subject type and id, invoice id, customer id, purpose, amount, state, method, provider, provider order, capture, intent, charge and session ids, external reference, fee, in_till_takings, policy version, taken_at, money date, bank line id, idempotency key, history source | payments (charges), table_booking_payments, table_bookings deposit columns, private_bookings deposit and balance columns, private_booking_payments, private_booking_payment_receipts, parking_booking_payments, invoice_payments, till_bill_payments, paypal_capture_fees |
| refunds | Every refund | payment id (or credit id when a customer credit is repaid), amount, state, method, provider refund id, request id, policy version, policy amount, override reason, requested and approved by, completed_at | payment_refunds, refund rows in payments, till_bill_payment_refunds, booking refund columns, event_booking_refund_requests |
| refund_policies | The one policy table | product, booking period (seasonal rows), trigger (customer cancel, pub cancel, party smaller, date change), bands, fee percent or the processor's fee on the original payment, automatic on cancel, effective_from | refund rules in code, season cut-off days |
| provider_events | Each webhook once | provider, event id (unique), payload, outcome | webhook_logs (payment rows), idempotency claims |
| payment_exceptions | Things a person must settle | kind, payment or provider id, amounts, resolved by and how | event_payment_exceptions |
| voucher_types, voucher_batches, vouchers, voucher_events, voucher_number_counters, voucher_print_requests, voucher_terms_versions | Vouchers | code (unique), value, state, expiry, balance_of, create key, actor, till order | Same names; voucher_reminders becomes events plus Messaging records; terms_versions |
| trading_days | One per business and date (FN-63) | open or closed, notes | new |
| customer_credits | Credit held for a customer or counterparty (FN-73) | customer or counterparty id, business, amount_pence (plus and minus entries), source credit note or payment, used against payment | new |
| till_day_snapshots | Daily copy of the till's figures, versioned | sales by split with and without VAT, cash, card, online, voucher and refund totals, service charge, fetched_at | pnl_sales_imports (as historic rows) |
| cashups, cashup_payment_lines, cashup_cash_counts, cashup_sales_lines | The counted day | trading day, state, source (hand or till), float, service charge, machine money, prepared, approved, void reason | cashup_sessions and its breakdown tables |
| cashup_versions | Earlier versions of a day | cash-up id, snapshot, who, why | new |
| daily_targets | Weekday and date targets | weekday with effective_from, or date, amount | cashup_targets, cashup_target_overrides |
| finance_targets, finance_manual_figures, finance_benchmarks | Profit and loss targets and typed figures | metric, period, amount | pl_targets, pl_manual_actuals, Greene King benchmark tables |
| finance_check_results | Each cross-check run | check, business, period, both figures, difference, state, explanation | new |
| mgd_collections | Machine collections | date, net take, rate, duty, supplier VAT, return id | mgd_collections |
| mgd_returns | Quarter returns | period (unique), state, machine count, filed totals, submitted and paid details | mgd_returns |
| mileage_trips, mileage_trip_legs, mileage_destinations, mileage_distances, mileage_drivers, mileage_vehicles | Mileage | business, driver, date, miles in tenths, miles at each rate, amount, claim paid date, OJ entry id | Same names |

Rates (HMRC, advisory fuel, MGD, VAT) live in the shared settings store as dated rows, which warns before a rate expires. Receipts, invoices and pay figures stay in their own modules and join the trading day by business and date.

## 7. Commands and screens

### The Payments interface (the only way in for other modules)

| Command | Input | Returns | Default permission |
|---|---|---|---|
| `payments.requestPayment` | business, product, subject type and id, purpose, amountPence, customerId, expiresAt, return addresses, idempotencyKey | paymentId, state, provider, checkout details | staff; also the public and website API for their own booking |
| `payments.capturePayment` | paymentId | state | same as request |
| `payments.cancelRequest` | paymentId, reason | state | staff |
| `payments.recordPayment` | business, product, subject, amountPence, method (cash, card_terminal, bank_transfer, cheque, other), takenAt, inTillTakings, note, idempotencyKey | paymentId | manager for a table deposit, a private hire payment or an invoice, cash included; staff for cash for event tickets at the door; the till cannot record a deposit |
| `payments.voidPayment` | paymentId, reason (hand entries only) | state | manager |
| `payments.getPosition` | subject type and id | paidPence, refundedPence, netPence, pendingPence, owedBackPence, list of payments and refunds | anyone who can view the subject |
| `payments.quoteRefund` | subject, trigger, at | suggestedPence, maximumPence, rule and version | anyone who can view the subject |
| `payments.requestRefund` | paymentId, amountPence, trigger, reason, idempotencyKey | refundId, state | manager; automatic only where the policy row says so |
| `payments.approveRefund`, `payments.cancelRefund` | refundId, reason | state | manager |
| `payments.confirmHandRefund` | refundId, method, reference | state | manager |
| `payments.resolveException` | exceptionId, action, note | state | manager |
| `payments.credits.apply` | creditId, invoiceId, amountPence, idempotencyKey | credit balance | manager |
| `payments.credits.repay` | creditId, amountPence, method, reason, idempotencyKey | refundId, state | owner |
| `payments.deposits.applyToBill` | subject type and id, amountPence, where the written arrangement is kept, reason, idempotencyKey | ledger entry id | owner |

`purpose` is a fixed list: deposit, balance, ticket, extra_seats, parking_fee, extra_charge, invoice_settlement, bill_part. The `voucher` product is kept for a voucher sold for money, and nothing writes it today.

Automatic on cancel starts as it behaves today: yes for a table deposit (guest or pub cancels) and a cancelled event; no for private hire, parking, invoices and till bills, where a manager approves.

Contract for every owning module:

1. The owning module decides what is due. Payments reports what was paid. The module compares the two.
2. Each product registers one handler for "payment settled", "payment failed", "refund completed" and "payment reversed". The handler is safe to run twice. If it fails, the money stays recorded, the handler is retried and a person is alerted.
3. Callers never send a provider id or a paid state; they send a subject and an amount.
4. The same idempotency key returns the same result and never takes or returns money twice.
5. Invoices, bank matching and private hire use these commands. A private hire payment that counts on an invoice is one row with both ids, never a copy. A bank line that pays two invoices makes two rows with the same bank line id.

One webhook per provider (`/api/webhooks/paypal`, `/api/webhooks/stripe`): verify, claim the event id once, place it, run the command. An event that cannot be placed is stored as an exception and acknowledged.

The till keeps its phone payment routes (create, capture, cancel, read, refund) with their own named permission, all calling the commands above. They refund till bill payments only: the till has no deposit or booking refund actions (XS-7).

### Other commands

| Command | Default permission |
|---|---|
| `cashup.saveDraft`, `cashup.submit` | staff |
| `cashup.approve`, `cashup.sendBack`, `cashup.reopen`, `cashup.lock`, `cashup.void`, `cashup.takeOverTillDay` | manager |
| `cashup.unlock`, `cashup.importSpreadsheet` | owner |
| `cashup.receiveTillDay` | the till's named scope |
| `cashup.recordMachineMoney`, `finance.setDailyTarget` | manager |
| `vouchers.handOut`, `vouchers.redeem`, `vouchers.undo`, `vouchers.issueBalance` | staff and till |
| `vouchers.manageTypes`, `vouchers.createBatch`, `vouchers.cancel`, `vouchers.replace`, `vouchers.overrideExpiry` | manager |
| `mgd.saveCollection`, `mgd.setMachineCount` | manager |
| `mgd.markSubmitted`, `mgd.markPaid`, `mgd.reopen` | owner |
| `mileage.saveTrip`, `mileage.voidTrip`, `mileage.saveDestination` | manager |
| `mileage.saveDriver`, `mileage.saveVehicle`, `mileage.markClaimPaid` | owner |
| `finance.setTarget`, `finance.saveManualFigure`, `finance.explainCheck`, `payments.refundPolicies.save` | owner |

### Screens

| Screen | Shows | Default access |
|---|---|---|
| Finance home | Today, week, month and year against target and last year, takings, sales, online income, machine money, wages, bills, money owed in and out, open checks, for each business | owner |
| Finance day | One trading day: cash-up, till figures, online money by date taken and by visit date, machine collections, wages, bank lines, invoices, vouchers redeemed, check results | manager (wages for owners) |
| Profit and loss | Periods, targets, benchmark, typed figures, PDF | owner |
| Checks | Every difference, its explanation and history | owner |
| Payments | The ledger, refunds owed, exceptions, online income with CSV export | manager |
| Refund box | One shared box on every booking, hire, parking and invoice page: paid, policy amount, rule applied, chosen amount, reason | manager |
| Cashing up | Daily entry, weekly grid and print, history, import, missing days | staff |
| Vouchers and front of house vouchers | Overview, types, batches, hand out, ledger, detail, redeem | staff and manager as above |
| Machine games duty | Collections, quarter return, box figures, history charts | manager |
| Mileage | Trips, destinations, drivers, cars, reports, charts | manager |
| Insights | Weekly health report | owner |

The dashboard shows the same figures from the same functions as Finance home, limited to what the person may see.

## 8. Messages and scheduled jobs

All messages go through the Messaging module, which applies quiet hours and kill switches. No money record depends on a message being sent. A held or failed message is shown to staff.

| Message | When | To |
|---|---|---|
| Payment link and payment receipt | On request and on success | customer |
| Refund confirmation, or how cash will be returned | Refund completed or owed | customer |
| Money alert (reversal, unrecorded refund, mismatch, handler failure) | At once, once per record and kind in 30 days | money alerts address (PL-13) |
| Voucher reminders | 7 and 3 days before expiry, 11:00 London | holder |
| Rate expiring or missing | A set time before (on the rules screen) and on expiry | owners |
| Manager weekly report | Friday from 06:00 London | manager and owner addresses on the alerts screen (PL-13); if neither is set, the job fails and alerts the operations alerts address |

| Job (London time) | Schedule | Does |
|---|---|---|
| Payment reconciliation | every 15 minutes | Checks every requested, pending and sending row with its provider, completes it, expires it or raises an exception; fills missing fees; writes a run record; alerts if a run fails or does not happen |
| Webhook health | daily 07:20 | Confirms each provider's webhook is registered and events are arriving |
| Refunds owed | daily 09:00 | Lists refunds owed or past their promise on the manager's list |
| Voucher lifecycle | 02:00 expiry, 11:00 reminders | Expires and reminds |
| Till day copy | hourly while open, and again next morning | Stores the till's day figures as a new version when they change |
| Finance checks | daily 07:30 | Runs section 9 and records results |
| Rate expiry | daily | Warns before a rate runs out |
| Manager report | Friday | Sends the report |

## 9. Links to other modules, and cross-checks

| Module | Link |
|---|---|
| Table bookings, events, private hire, parking | Ask for, record and refund through Payments; supply the subject dates that policies need |
| Invoices | Invoice paid, part paid and balance come from the ledger less credits; a credit on paid money creates a refund or customer credit |
| Receipts and expenses | Bank lines attach by business and date; matching records payments through Payments |
| Pay and rota | Gives the day's wage cost (by interim feed from the old app until wave 2, SW-21); reads takings, targets and the trading day (FN-63) from here |
| OJ Projects | Creates mileage trips by command; its invoices are Orange Jelly money |
| Till | Sends cash-ups, is read for daily figures through the versioned API, reads targets and vouchers |
| Customers, Messaging, settings store, scheduler | As defined in their chapters |

Interim read-only feeds during the switch-over (SW-21) are refreshed at least hourly, and each figure shown from one says which system it came from:

| From | To | What | Until |
|---|---|---|---|
| Old app | New app | Wage cost, employee names and payroll references | wave 2 |
| Old app | New app | Opening hours, special days, events, private hire invoices, voucher and online booking income | wave 3 |
| New app | Old rota screens | Targets and daily takings, from wave 1 | wave 2 |

The till's day figures must include sales by split with and without VAT, cash, card, online, voucher and refund totals, and service charge.

| Check | Figures compared | Tolerance | When they differ |
|---|---|---|---|
| Cash count | Count less float, and cash entered | exact | Cannot submit |
| Expected against counted | Till or expected figure per payment type, and counted | 5 pounds | Note required; red over 50 pounds |
| Sales against takings | Sales split total, and takings | 5 pounds | Note required |
| Till against cash-up | Till day copy, and cash-up sales and payments | the gap figure on the rules screen (FN-36) | Flag the day for a manager |
| Phone payments | Cash-up online line, and ledger till bill money net of refunds | exact | Flag and alert; reconciliation re-reads Stripe. Till phone payments stay with the old app until wave 3 |
| Vouchers | Redemptions in the app, and the till's voucher total | exact | Flag the day, list the vouchers |
| Machine money | Machine money on cash-ups in the MGD quarter, and collections net take | the gap figure on the rules screen (FN-36) | Warn on the quarter, ask for an explanation before submitting; filing is not blocked |
| MGD payment | Filed duty, and the bank line paying it | exact | Stays on the checks list |
| Online money | Ledger rows, and provider records | exact | Payment exception |
| Bank transfers | Ledger bank payments, and matched bank lines | exact | Stays unmatched on the checks list |
| Wages | Pay engine cost for a pay period, and wage bank lines | set on the rules screen | Flag for an owner |
| Mileage claim | Claim total, and the bank line repaying it | exact | Claim stays unpaid |
| Missing days | Open days, and cash-ups | none after 3 days | Listed on Finance home and the weekly report |

A difference never changes either figure. An owner can record an explanation, which clears the flag and stays in history.

Weekly insights flag a change of 20% or more that is also above the money floor for that measure, and a trend at 10%; these start at the current figures (`src/lib/insights/thresholds.ts`) and are edited on the rules screen.

## 10. Moving the history across

### Order

The Payments ledger is built in wave 0 (overview section 9). Invoices, cashing up with the till's feed, the trading day, the financial picture, MGD and mileage switch in wave 1; vouchers and the guest products switch in wave 3. Until a product has moved, its old money records are copied one way into the new ledger. From wave 1 there is one PayPal webhook: the new Payments module receives every event, keeps those for records it owns and passes the rest to the old app unchanged until wave 3 (SW-19). Till phone payments and the Stripe webhook move in wave 3 with the till's other payment calls. Until each module has moved, the facts needed from it come from the interim read-only feeds in section 9, refreshed at least hourly (SW-21).

### Pounds to pence

- Convert inside the database with exact decimal arithmetic, never floating point.
- Any amount of money with more than two decimals stops the run and is listed. Unit prices and rates may hold fractions (DB-2).
- Carry stored results as they are (MGD duty, mileage amounts, VAT, fees). Recalculate alongside and report differences without changing history.
- For each old table and month, old pounds times 100 must equal new pence exactly, for count and sum.

### Payments and refunds

| Old record | New record |
|---|---|
| payments charges and refund rows | payments and refunds; provider "manual" door money keeps its method and is marked inside till takings |
| table_bookings PayPal deposit | one payment per capture id |
| Deposit paid on the booking with no ledger row (cash and others) | one payment with history source "booking record" |
| table_booking_payments, Stripe deposits in payments | matched by provider id first, so one movement is one row |
| private_bookings deposit and private_booking_payments | one payment each; held-separately or deducted treatment stays with the hire |
| parking_booking_payments | one payment each |
| invoice_payments of kind booking_payment or booking_deposit | no new row: the invoice id is added to the booking's payment |
| Other invoice_payments | one payment each, bank matches keep the bank line id |
| till_bill_payments and refunds | payments and refunds, product till_bill |
| payment_refunds | refunds |
| paypal_capture_fees | fee on the matching payment; unknown stays empty |

The deposit amount is the provider's captured amount, then the locked deposit amount, then the deposit amount. Every disagreement is listed for review (7 of 17 locked table rows differed on 22 December 2026, review08). A booking marked paid with no amount goes on the exception list and is never guessed. A refund state on a booking with no refund row behind it also goes on that list.

Ids to keep: PayPal order, capture and refund ids; Stripe session, intent, charge and refund ids; till online payment ids and refund request ids; voucher codes and create keys; mileage request ids and OJ entry ids; claimed webhook event ids still in date. Old booking links must still resolve.

### Cash-up, vouchers, MGD and mileage

- Cash-ups come across with their full history back to 2019, all four tables, keeping state, preparer, approver, notes and imported spreadsheet content. On 22 December 2026 there were 2,911 sessions (2,598 approved, 313 submitted, review08).
- Old approved days are not re-checked against the new 5 pound rule. Two rows on one date are listed for a person before loading.
- Imported till net sales become historic till day rows marked with their source. Dates without one show takings only, labelled as including VAT.
- Machine money has no history. That check starts with the first full MGD quarter after cashing up moves.
- Vouchers move in wave 3, in one step with the till routes, so a code is live in one system only. Numbering carries on from the old counters in the same AN-YYMM-NNNN form.
- MGD filed quarters keep their filed totals.
- Mileage trips, legs, distances and driver history move as stored; bands are recalculated only as a comparison.
- Load current advisory fuel rates before mileage moves.

## 11. Retired

- The separate payment and refund records listed in section 6, and the paid and refund columns on bookings and hires.
- The five per-area PayPal webhook addresses and the five PayPal reconciliation jobs.
- Stripe checkout for table deposits and events, and its branches in the old Stripe webhook.
- The three separate PayPal refund code paths and the refund rules written in screens and jobs.
- The `online_income_movements` view (replaced by a ledger read).
- The three cash-up write routes and the two differently named cash-up API folders.
- The one-off till sales import path.
- Stored MGD running totals and the MGD and mileage maths repeated in SQL and TypeScript.
- Hard-coded HMRC, fuel, MGD and gap figures, and `VOUCHER_QR_ENABLED` (now a setting).
- Separate front of house, web and till voucher logic.
- Unused dashboard fields, `getAllMgdQuarters`, `updateWeeklyTargetsAction`, old mileage v01 functions.
- Hard-coded report recipient fallbacks.

## 12. Acceptance checks

Payments, failing provider (each must show the customer or staff an error with a fallback, raise an alert, and record no success):

1. Table deposit: PayPal order creation fails, then capture times out; the payment stays pending and the booking keeps its hold.
2. Event ticket: the same two failures on website checkout and on the guest link.
3. Private hire deposit: the same two failures on the booking portal.
4. Parking: the same two failures on the parking link and website.
5. Invoice portal: the same two failures.
6. Till phone payment: create, capture, cancel and refund with Stripe down each answer an error, never "declined".
7. PayPal refund refused or timed out: the refund is failed or sending, the customer is not told it was made, and the balance cannot be refunded twice.
8. Stripe refund of an old deposit fails the same way.
9. A booking handler that throws after money is taken leaves the payment recorded, retries and alerts.

Payments, behaviour:

10. The same PayPal webhook delivered twice, and twice at the same moment, makes one payment, one handler run and one customer message.
11. The same Stripe webhook delivered twice changes nothing the second time.
12. A webhook and a capture arriving together make one row.
13. A repeated command with one idempotency key takes or returns money once.
14. Two refunds started together can never exceed the amount paid.
15. Each refund policy gives the right amount on both sides of each boundary, across a clock change, under London and UTC test zones.
16. A payment for a cancelled booking is refunded and a manager is told, unless the booking is reinstated; for a cancelled private hire it is recorded and a manager task is raised (PH-15).
17. A staff user cannot refund; only a named person with refund permission can.
18. A till phone payment appears in the ledger and not in the online income report.
19. No code outside the Payments module can write to payments or refunds.

Cashing up, vouchers, duty, mileage and finance:

20. Cash-up approval is one command that checks the approver's permission, an approved cash-up cannot be edited in place, and the database enforces both.
21. The till cannot overwrite a taken-over, approved, locked or voided day.
22. Two people redeeming one voucher at once: only one succeeds.
23. A submitted MGD quarter refuses changes made directly in the database, and submission before quarter end is refused.
24. Machine money within the rules screen tolerance of the collections passes; outside it raises a warning.
25. A trip with no fuel rate shows "rate missing", and a rate due to expire raises a warning.
26. A date target shows the same figure on the till, rota, dashboard, cash-up and profit and loss.
27. With the till unreachable, finance screens show "unknown", not zero.
28. Invoice copies of booking money, door money and till phone payments are each counted once on a trading day.
29. The migration reconciliation shows equal counts and pence for every money table before any module switches over.
30. The Friday report is sent when everything is green.
