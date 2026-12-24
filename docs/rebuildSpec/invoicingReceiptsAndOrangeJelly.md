# Invoicing, receipts and expenses, and Orange Jelly work

This chapter is the design for three modules in the new build: Invoicing (IV), Receipts and expenses (RC) and Orange Jelly client work (OJ). It assumes the shared parts described elsewhere: the command layer, Payments, Messaging, counterparties, the shared file store (`files`), the scheduler, the settings store and the finance trading day and P&L.

## 1. Purpose and who uses it

- Invoicing raises, sends, chases and records money owed to Orange Jelly Limited.
- Receipts and expenses explains every bank and card line, holds the evidence and builds the accountant's quarterly pack.
- Orange Jelly client work records hours, miles and charges, and turns them into invoices with time cards.
- The Anchor and Orange Jelly are one company, but every invoice, bank line, expense and report carries a business and can be seen per business.

| Who | Uses it for | Default access |
|---|---|---|
| Owners (Peter and Billy) | Everything | Unrestricted |
| Manager | Day to day invoices, receipts, expense claims, logging work | Manager commands |
| Staff | Their own expense claims | Staff commands |
| Client or customer | Paying an invoice, accepting a quote | Public links only |
| Accountant | Receives the quarterly pack | No login |

All permissions in this chapter are defaults until the owners set manager and staff access.

## 2. What it must still do

### Invoicing and quotes
- List, search and filter invoices, including unpaid and overdue, with summary figures.
- Draft, edit, issue, email, chase, void, write off and credit invoices, with line and invoice discounts and VAT per line.
- Download invoice PDFs and export a date range as PDFs and CSV.
- Record bank, card, cash, cheque and other payments, with an optional receipt email.
- Take PayPal through a public invoice portal.
- Keep a catalogue of line items.
- Manage customers, their contacts, payment terms and whether PayPal is offered.
- Run recurring invoices, including "generate now".
- Raise private hire invoices and extra (supplementary) invoices from a booking.
- Draft, email, sign online, accept, reject and convert quotes.
- Send automatic reminders, hold them, and give the owners a summary of what needs a person.

### Receipts and expenses
- Import bank and Amex statements without duplicates, classify Amex payments, fees and refunds, and check the bank balance runs on.
- Classify lines by hand, in bulk, by rule, by AI and by invoice pairing, with history and undo.
- Manage rules: preview, apply, undo, test, health, proposals, conflicts and a lock date.
- Attach, view and remove receipt and claim files.
- Manage suppliers: confirm, rename, merge, watchlist, review, spend movement and cost review.
- Show monthly figures, the daily bank balance and lines still missing a receipt.
- Keep expense claims for out of pocket spending, with files and insights.
- Build the quarterly pack.

### Orange Jelly
- Manage clients, billing settings, recurring charges, projects, budgets and work types.
- Log time, mileage and one-off charges, and edit them.
- Preview and run monthly billing, with caps, statement mode and retainer hours.
- Produce invoices, time cards, work records and statements, and reissue an invoice.
- Show each client's balance and the client's signed agreement and documents.

## 3. What the rebuild changes

| Review finding | Designed out by |
|---|---|
| Four ways to void (invoices 3.1) | One `invoicing.invoices.void` command with one set of checks |
| "Sent" held as both a status and a date (3.7) | One `invoicing.invoices.issue` command; sending is read from the message record |
| Overdue counted several ways (3.8, 4.4, 4.9) | Paid, part paid and overdue are derived in one place from the ledger |
| Four places make invoice numbers (3.2) | One numbering function inside the issue transaction |
| Recurring invoice can be raised twice (4.2) | Invoice and next date are saved in one transaction with a unique period key |
| "Generate now" differs from the nightly run (3.4) | Both call `invoicing.recurring.generate` |
| Three ways to pick recipients (3.6, OJ 3) | One recipient resolver used by every send |
| Screens, PDFs and jobs do their own sums (3.9, OJ 3) | One totals function and one pricing module |
| Voided or deleted draft can be emailed (OJ A1) | Send re-reads the invoice and refuses anything not issued and live |
| Deleted draft strands work (OJ A2) | Invoices are never deleted once issued; voiding a draft or an invoice releases the work |
| Editing an entry re-prices it (OJ A3) | Price is stored on the entry and changes only by `orangeJelly.entries.reprice` |
| A "preview" that creates real records (OJ A4) | Preview runs the pricing module and saves nothing |
| Client stuck at "billing in progress" (OJ A5) | A run is one transaction; no half state outlives it |
| Entries cut in two before an invoice exists (OJ A6) | No row splitting; an allocation record holds the part billed |
| Draft recalculation can leave no lines (OJ A7) | Draft rebuild is one transaction |
| Note and figure disagree (OJ A8) | Lines, notes and totals come from the same result |
| No split between the two businesses (receipts 0) | A required business field on every money record |
| Two expense systems that can double count (receipts 3.1) | A claim links to the bank line that repays it, and counts once |
| Two upload stacks (3.2) | One shared file service (`files`) |
| Protection order stated twice and writers differ (3.3, 3.4, 4.1) | One `receipts.lines.change` path applies protection, lock and history |
| What the lock date covers (4.2) | The database refuses any change to a locked line |
| Two supplier lists (3.9) | One counterparties list |
| AI settings (4.20) | AI key and address come from the server environment only |
| Reads that stop silently at 1,000 rows (4.17) | Every total is worked out in the database or paged to the end |

## 4. Decided rules

### Invoicing and quotes

- **IV-1** Every invoice, quote, credit note and recurring schedule carries a business, The Anchor or Orange Jelly (recommended default, following Peter's decision of 22 December 2026 to keep the two businesses separate in the app).
- **IV-2** Quotes are kept in full, even though none is recorded today (already decided by Peter, 22 December 2026).
- **IV-3** The default business is The Anchor for booking invoices, Orange Jelly for client work, and chosen on screen for anything else (recommended default).
- **IV-4** All documents name Orange Jelly Limited, including the PayPal checkout, whichever business they belong to (recommended default).
- **IV-5** A draft is never money owed, never overdue, never chased and never payable online (recommended default).
- **IV-6** An issued invoice with money outstanding after its due date is overdue, including a part paid one (recommended default).
- **IV-7** Payment terms are the customer's own terms, else the house default of 7 days, for new invoices, converted quotes and recurring invoices (recommended default).
- **IV-8** A private hire invoice falls due on the booking's balance due date, never earlier than the day it is issued (recommended default).
- **IV-9** A due date can never be earlier than the invoice date (recommended default).
- **IV-10** Lines and amounts can be changed only on a draft (recommended default).
- **IV-11** The due date of an unpaid issued invoice and the customer reference of any invoice that is not void can be changed, with a history entry (recommended default).
- **IV-12** Invoice discount is between 0 and 100 per cent and is shared across the lines before VAT (needs the accountant).
- **IV-13** VAT is worked out and rounded to pence line by line, then added up (needs the accountant).
- **IV-14** A VAT rate of zero is saved as zero, and a blank rate takes the default from the rules screen (needs the accountant).
- **IV-15** Invoice and quote numbers keep today's two series and formats, and a number is never reused or changed (recommended default).
- **IV-16** An invoice receives its number when it is issued, inside the issue transaction, so a draft has none, and a discarded draft stays on file as void (recommended default).
- **IV-17** Credit note numbers are the year and a counter compared as a number, so the count can pass 999 (recommended default).
- **IV-18** A credit note can be raised on any issued invoice, paid or not, up to its total less earlier credits (recommended default).
- **IV-19** Credit on money already paid must end as a recorded refund or a customer credit balance held by Payments (FN-73), used with `payments.credits.apply` or paid back with `payments.credits.repay` (recommended default).
- **IV-20** A credit note uses the VAT rates of the lines it credits, after discounts, not one blended rate (needs the accountant).
- **IV-21** Every invoice PDF, portal page and export shows its credit notes (recommended default).
- **IV-22** An invoice can be voided only when no money has been received and no PayPal order is open, and a reason is required (recommended default).
- **IV-23** Only an owner can write off a debt, a reason is required, and a written off invoice cannot then be voided (recommended default).
- **IV-24** A recorded payment cannot exceed the balance, but a PayPal overpayment is recorded and flagged to the owners (recommended default).
- **IV-25** "Sent outside the app" needs a sent date and starts the same reminder schedule, with wording that does not claim we emailed it (recommended default).
- **IV-26** A typed send also copies the contacts marked to receive copies, and every recipient is shown before sending (recommended default).
- **IV-27** Private hire invoices and reminders go to the booking contact only (recommended default).
- **IV-28** A second request to send the same message says "not sent, already sent at this time" and offers Messaging's audited send again command, `messaging.sendAgain` (CM-77), which a person may use at any time (recommended default).
- **IV-29** The message record keeps the exact subject and text that went, for invoices, quotes and statements (recommended default).
- **IV-30** A recurring schedule keeps its chosen day of the month, so the 31st returns to the 31st after a short month (recommended default).
- **IV-31** A recurring invoice is dated the day it is raised, whether by the nightly run or "generate now", and is issued and emailed by both (recommended default).
- **IV-32** A schedule that has fallen behind raises every missed period in one run, each dated that day and labelled with its period (recommended default).
- **IV-33** The old "days before due" setting is dropped in favour of IV-7 (recommended default).
- **IV-34** A quote has a valid until date, "expired" is worked out from it, and moving the date revives the quote (recommended default).
- **IV-35** Changing a sent quote returns it to draft and cancels its signing link (recommended default).
- **IV-36** A quote is marked accepted by signature (the shared signing service, built in wave 0) or by a person, a draft may be accepted directly, and only an accepted quote converts, once (recommended default).
- **IV-37** Only a never sent draft quote can be removed, and it is hidden, not destroyed (recommended default).
- **IV-38** A first reminder goes 5 to 13 days overdue, a second 14 to 20 days overdue and at least 7 days later, and a missed window is not caught up (already decided by Peter, 4 October 2026).
- **IV-39** From 21 days overdue the customer is emailed every week until the invoice is paid, voided or written off, and private hire invoices start at this stage (already decided by Peter, 29 October 2026).
- **IV-40** The weekly email goes on Monday for every invoice 21 or more days overdue that day, whatever else the customer was sent, once a week only (already decided by Peter, 2 November 2026).
- **IV-41** One weekly email covers all of a customer's due invoices, and a chase sent by hand that week stands in for it (already decided by Peter, 29 October 2026).
- **IV-42** The only things that can stop a reminder are: nothing owed, paid, void, written off, a hold date, a cancelled booking's invoice awaiting credit, an unmatched bank receipt that fits, that customer already chased that week, no usable address, or an email kill switch (already decided by Peter, 2 November 2026).
- **IV-43** If Monday's email fails, the next weekday run that week sends it, and an unknown outcome is not repeated that week but is flagged to the owners (recommended default).
- **IV-44** Any new rule that could stop a promised send must be listed and approved by an owner before it is switched on (recommended default).
- **IV-45** A blocked or bounced address alerts the owners at once, naming what blocked it, and the fix includes stopping that writer (recommended default).
- **IV-46** An invoice portal link works for 90 days, a newer one can be sent, and the app refuses to start without its signing secret (recommended default).
- **IV-47** Exports quote every CSV field properly and leave drafts out of money owed (needs the accountant).

### Receipts and expenses

- **RC-1** Every bank line, part and expense claim carries a business, The Anchor or Orange Jelly (recommended default, following Peter's decision of 22 December 2026 to keep the two businesses separate in the app).
- **RC-2** A line takes its business from a person, then the paired invoice, then a rule, then the supplier's default, else The Anchor (recommended default).
- **RC-3** A purchase shared by both businesses is split into parts that add up exactly to the bank line (needs the accountant).
- **RC-4** Expense claims are kept, even though none is recorded today (already decided by Peter, 22 December 2026).
- **RC-5** Claims are for out of pocket spending only, record the date paid and link to the repaying bank line, which never counts as a second cost (needs the accountant).
- **RC-6** Statement lines are recognised again by the same fingerprint as today, and a repeat import adds nothing (recommended default).
- **RC-7** A value set by a person or accepted from AI outranks import, then invoice pairing, then rules, then AI (recommended default).
- **RC-8** Bulk changes never overwrite a value set by a person, an accepted AI answer, an import or an invoice pairing unless the user ticks to include it (recommended default).
- **RC-9** "Can't find" closes a line and needs a reason, and it is still counted and listed separately (recommended default).
- **RC-10** Marking a line complete without a file needs a reason, and every status other than pending keeps its reason (recommended default).
- **RC-11** Nobody can change a line on or before the lock date, by hand or automatically, until an owner moves the date with a reason (recommended default).
- **RC-12** Invoice part payments are recorded from the bank automatically, but never from a locked line (recommended default).
- **RC-13** An invoice counts as paid in pairing only when its money is in, never because it is void or written off (recommended default).
- **RC-14** Money is paired to an invoice automatically only on an exact reference or a single certain match, and everything else waits for a person (recommended default).
- **RC-15** An invoice more than 120 days old is never paid automatically without its reference (recommended default).
- **RC-16** A wage line is closed as "no receipt needed" only when the full staff name and payroll reference both match, both read until wave 2 from the old app's interim feed (SW-21) (recommended default).
- **RC-17** The payroll reference is editable on the rules screen (recommended default).
- **RC-18** AI may write a supplier and category without review, but "no category applies" stays a suggestion for a person (already decided by Peter, 1 October 2026).
- **RC-19** AI answers below the confidence threshold on the rules screen (70 today) are not written (recommended default).
- **RC-20** AI has a monthly spend cap set on the rules screen, stops at the cap and tells the owners (recommended default).
- **RC-21** A supplier default set by a person beats AI and is recorded as "supplier default", not as AI (recommended default).
- **RC-22** Clearing a value is recorded as cleared, so nothing learns the old value as the new one (recommended default).
- **RC-23** Only an owner can switch a rule on, and only after seeing a preview of what it will change (recommended default).
- **RC-24** A rule made from a suggestion starts switched off (recommended default).
- **RC-25** Keywords match whole words unless a rule says "match inside words" (recommended default).
- **RC-26** Two rules conflict when they share a priority and differ in any result, including "no category" (recommended default).
- **RC-27** Bulk groups ignore dates and card reference numbers in descriptions, so near identical lines group together (recommended default).
- **RC-28** Watchlist and review changes need manage access (recommended default).
- **RC-29** The P&L includes pending and "can't find" lines and shows them separately (needs the accountant).
- **RC-30** The P&L nets supplier refunds against their category (needs the accountant).
- **RC-31** The P&L stays gross of VAT for bank spend and says so on screen until the accountant rules otherwise (needs the accountant).
- **RC-32** Online booking income is shown on its own line and left out of total sales and gross profit, as today (needs the accountant).
- **RC-33** Bank lines hold no VAT figure, while expense claims keep a VAT amount between zero and the claim amount (needs the accountant).
- **RC-34** The quarterly pack is built per business, with an option to take both as separate folders, so Orange Jelly items leave the pub's pack (needs the accountant).
- **RC-35** The pack uses calendar quarters, except machine games duty, which uses its own HMRC period (needs the accountant).
- **RC-36** The pack is refused, with a plain message, if its contents change while it is being built (needs the accountant).
- **RC-37** A receipt or claim file is removed only when storage confirms it, and the file limit is enforced by the database (recommended default).
- **RC-38** A completed line with no evidence and no reason raises an item in the owners' daily summary (recommended default).
- **RC-39** Every date, quarter and period is worked out on the UK calendar (recommended default).
- **RC-40** Every threshold (pairing windows, rule priority, batch sizes, supplier movement) lives in the settings store with today's value as its starting value (recommended default).

### Orange Jelly

- **OJ-1** Logging hours, producing invoices and producing time cards are core and must always work (already decided by Peter, 22 December 2026).
- **OJ-2** There is no built-in hourly, mileage or VAT rate: a client cannot be billed until each is set on the client (needs the accountant).
- **OJ-3** An entry stores its rate and VAT rate when created and keeps them through every edit unless an owner re-prices it with a reason (recommended default).
- **OJ-4** Changing an entry's time or miles recalculates its amount at the stored rate (recommended default).
- **OJ-5** Each time entry is rounded up to the next 15 minutes, and the invoice says so (recommended default).
- **OJ-6** Miles are recorded to one decimal place, at least 0.1, and are shown and charged at the same rate precision (recommended default).
- **OJ-7** Client mileage rates are set per client and are separate from HMRC reimbursement rates (recommended default).
- **OJ-8** Client mileage carries VAT, and older entries keep the VAT they have (already decided by Peter, 17 October 2026).
- **OJ-9** One-off and recurring charges each store a VAT rate, and a missing rate blocks saving rather than guessing (needs the accountant).
- **OJ-10** A journey is recorded once: the mileage module holds the trip and the client entry points to it (recommended default).
- **OJ-11** A missing driver or vehicle does not stop work being logged: the trip is flagged for an owner, and billing never fails because of the mileage module (FN-59) (recommended default).
- **OJ-12** Billing covers the previous month plus any older unbilled billable work (recommended default).
- **OJ-13** The run starts on the first weekday of the month and retries on weekdays up to the 7th, then alerts the owners (recommended default).
- **OJ-14** Billing creates drafts that wait for an owner to approve before they are sent (recommended default).
- **OJ-15** Drafts not yet approved are listed to the owners every weekday until approved or voided (recommended default).
- **OJ-16** A client has at most one live billing run per month (recommended default).
- **OJ-17** A deactivated client with unbilled work or charges is held, not billed, and the owners are told (recommended default).
- **OJ-18** A paused, completed or archived project refuses new work (recommended default).
- **OJ-19** A project with entries cannot be moved to another client, and an edit never changes its status by accident (recommended default).
- **OJ-20** A retainer is a monthly hours budget on the client, not a generated project, and it creates no fee of its own (recommended default).
- **OJ-21** Work logged with no project goes to the client's general work, and counts to the retainer budget of its own month when one is set (recommended default).
- **OJ-22** Non-billable time is never invoiced and is shown beside, not inside, a budget's used figure (recommended default).
- **OJ-23** "Billed this month" means amounts on issued invoices, not work dated that month (recommended default).
- **OJ-24** A budget bar turns red above 90 per cent, and an hours budget takes priority over a money budget (recommended default).
- **OJ-25** Monthly caps are kept, set per client, and are optional (recommended default).
- **OJ-26** A cap fills in this order: recurring charges, one-off charges, mileage, then time, oldest first (recommended default).
- **OJ-27** Part of an item may be billed to fill a cap (time in 15 minute steps, one-offs never), and the entry itself is never split or rewritten (recommended default).
- **OJ-28** If nothing fits under a cap, the run records "nothing billed, over cap" and tells the owners (recommended default).
- **OJ-29** A reissued invoice obeys the same cap as the original (recommended default).
- **OJ-30** Statement mode shows account balance payment lines and can be switched on only with a cap (recommended default).
- **OJ-31** A client's balance is issued invoices less credits and payments, with drafts left out and unbilled work shown separately (recommended default).
- **OJ-32** Payments are applied to the invoice they are recorded against, never shared in proportion across the balance, and no wording says otherwise (recommended default).
- **OJ-33** Recurring charges may be monthly, quarterly or annual, with no part charge at the start and a part final charge by calendar days after an end date (recommended default).
- **OJ-34** An ended charge is frozen, and a disabled charge cancels, rather than deletes, its unbilled periods (recommended default).
- **OJ-35** Work already on a draft can be edited and the draft rebuilds, but work on an issued invoice is locked until that invoice is voided (recommended default).
- **OJ-36** A reissue gets a fresh invoice date and due date, includes only that month's work, warns about older unbilled work and keeps the cap and carried forward notes (recommended default).
- **OJ-37** No reissue or void is allowed once money has been paid on the invoice: use a credit note (recommended default).
- **OJ-38** Every Orange Jelly invoice carries its time card, a dated list of the work behind it, with UK times (recommended default).
- **OJ-39** Invoice, time card and work record use one wording and one set of figures (recommended default).
- **OJ-40** A project may name contacts chosen from the client's contacts, with add and remove (recommended default).
- **OJ-41** Billing alerts and reminders go only to the owners, never to the payroll accountant (recommended default).
- **OJ-42** The owners are told when a finished month has work or charges but produced no invoice (recommended default).

## 5. States and life cycle

Stored states are fixed lists enforced by the database. "Derived" values are worked out, never stored.

| Record | Stored states | Allowed moves | Derived |
|---|---|---|---|
| Invoice | draft, issued, void, written off | draft to issued or void; issued to void or written off | part paid, paid, overdue, credited, sent |
| Quote | draft, sent, accepted, rejected | draft to sent or accepted; sent to accepted, rejected or draft | expired, converted |
| Credit note | issued, void | issued to void | settled by refund or customer credit |
| Recurring schedule | active, paused, ended | active and paused both ways; either to ended | due, behind |
| Receipt line | pending, completed, auto completed, no receipt needed, can't find | any to any by a person before the lock date; automation only from pending, plus invoice pairing from can't find | outstanding (pending only), locked |
| Expense claim | draft, submitted, approved, rejected, paid | draft to submitted; submitted to approved or rejected; rejected to draft; approved to paid | linked to repayment |
| Time or charge entry | open, cancelled | open to cancelled | unbilled, on a draft, billed, paid (from allocations) |
| Billing run | drafted, approved, sent, nothing to bill, held, failed, cancelled | drafted to approved or cancelled; approved to sent or cancelled; failed or held to drafted | paid |

Notes:

- Voiding a draft or issued invoice releases its allocations and cancels its billing run in the same transaction.
- A billing run is "approved" once its invoice is issued. A send that fails leaves it approved, and only a confirmed send makes it "sent".
- A send with an unknown outcome is never retried by itself; an owner checks the Sent Items and confirms or resends.
- An expense claim an owner enters may be approved in the same step.

## 6. Data

Money is integer pence (DB-2). The one exception is a unit price or rate that is multiplied by a quantity (line unit price, hourly rate, mileage rate): it may hold fractions of a penny, its column name says so, and each line total is rounded once to whole pence by one function. Quantities, hours, miles, discounts and VAT rates are decimals. Every time carries a time zone.

### Invoicing

| Table | Purpose and key columns | Folds in |
|---|---|---|
| counterparties, counterparty_contacts (shared) | Customers, clients and suppliers: roles, payment terms, PayPal switch, default business, primary and copy contacts, active | invoice_vendors, invoice_vendor_contacts, receipt_vendors |
| invoices | number, business, counterparty, source (manual, recurring, booking, client work, quote), billing month, dates, state, totals, reference, issued at, sent outside date, hold until, booking link | invoices, private_booking_invoices, private_bookings invoice link |
| invoice_lines | invoice, order, description, quantity, unit price, discount, VAT rate, stored net, VAT and total | invoice_line_items |
| quotes, quote_lines | number, business, state, valid until, accepted how, converted invoice | quotes, quote_line_items |
| credit_notes, credit_note_lines | number, invoice, state, reason, net, VAT by rate | credit_notes |
| recurring_schedules, recurring_schedule_lines | business, counterparty, frequency, anchor day, next date, end date, state; unique invoice per schedule and period | recurring_invoices and their lines |
| invoice_reminders | invoice, stage, week, claimed at, outcome, message link | reminder stamps on invoices |
| number_series | series name, next value | invoice_series |
| catalogue_items | description, unit price, VAT rate, active | line_item_catalog |

Payments, refunds and customer credit balances (`customer_credits`, FN-73, used and repaid by `payments.credits.apply` and `payments.credits.repay`) live in Payments (folding in invoice_payments). Message history and templates live in Messaging (invoice_email_logs, invoice_email_templates).

### Receipts and expenses

| Table | Purpose and key columns | Folds in |
|---|---|---|
| statement_imports | account, source, file fingerprint, counts, rejected rows | receipt_batches |
| bank_lines | date, description, type, money in, money out, balance, fingerprint, status, reason, supplier, category, business, source of each value, matched rule | receipt_transactions |
| bank_line_parts | line, amount, business, category | new |
| bank_line_history | line, who or what, before, after, when | receipt_transaction_logs |
| money_rules, rule_runs, rule_run_changes, rule_suggestions | conditions, priority, results, active; preview, apply, undo | receipt rules tables; receipt_rules_transaction_type_backup is archived read only |
| supplier_aliases, supplier_reviews, supplier_watchlist | names seen on statements and review marks | receipt_vendor_aliases, receipt_vendor_reviews, receipt_vendor_watchlist |
| ai_attempts, classification_signals | one attempt per line and prompt version; what was learnt | receipt_ai_attempts, receipt_classification_signals |
| invoice_matches | line, invoice, state from a fixed list, amount, payment entry | receipt_invoice_matches |
| expense_claims | claimant, date, business, supplier, justification, amount, VAT, state, paid date, repaying line | expenses |
| files (shared, platform) | stored object, name, type, fingerprint, linked record | receipt_files, expense_files, receipt_upload_intents |

The lock date and matching settings move from receipt_settings to the settings store. AI cost stays in the shared usage record.

### Orange Jelly

| Table | Purpose and key columns | Folds in |
|---|---|---|
| client_billing_settings | client, mode (full or cap), cap, rates, VAT rate, statement mode, retainer hours, client code | oj_vendor_billing_settings |
| client_projects, project_contacts | code, client, state, budgets, deadline, brief, notes | oj_projects, oj_project_contacts |
| work_types | name, active | oj_work_types |
| work_entries | client, project, type (time, mileage, one-off), date, times, raw and rounded minutes, miles, trip link, amount, rate and VAT, billable | oj_entries |
| recurring_charges, charge_periods | amount, VAT rate, frequency, end date; one row per period | oj_vendor_recurring_charges, oj_recurring_charge_instances |
| billing_allocations | invoice line, entry or charge period, pence and minutes billed | entry status, billing_run_id, invoice_id, split_from_entry_id |
| billing_runs | client, month, state, invoice, reason; one live run per client and month | oj_billing_runs, billing pass records |

Project hours and spend are a view built from entries and allocations (replacing oj_project_stats). Client agreements and documents stay in the signing module.

## 7. Commands and screens

Every command validates input, checks permission and writes an audit entry. "Owner", "manager" and "staff" are defaults; a higher role can always do what a lower one can.

### Invoicing commands

| Command | Default |
|---|---|
| `invoicing.invoices.saveDraft`, `.issue`, `.send`, `.markSentOutside` | manager |
| `invoicing.invoices.changeDueDate`, `.changeReference`, `.holdReminders`, `.chase` | manager |
| `invoicing.invoices.recordPayment` (calls Payments; cash included) | manager |
| `invoicing.invoices.void`, `invoicing.creditNotes.raise`, `invoicing.creditNotes.void`, `invoicing.invoices.writeOff` | owner |
| `invoicing.quotes.save`, `.send`, `.setOutcome`, `.convert`, `.removeDraft` | manager |
| `invoicing.recurring.save`, `.pause`, `.end`, `.generate` | manager |
| `invoicing.invoices.raiseForBooking` (from wave 3) | owner |
| `invoicing.numbers.take` (the keyed call the old app makes for each new private hire invoice number between waves 1 and 3, SW-20) | the old app's named key |
| `invoicing.catalogue.saveItem`, `invoicing.counterparties.save` | manager |
| `invoicing.invoices.export` | owner |

### Receipts and expenses commands

| Command | Default |
|---|---|
| `receipts.statements.import`, `receipts.lines.change`, `receipts.lines.split`, `receipts.lines.bulkChange`, `receipts.lines.undoBulkChange` | manager |
| `receipts.files.add`, `receipts.files.remove` | manager |
| `receipts.matches.confirm`, `receipts.matches.dismiss` | manager |
| `receipts.rules.save` (switched off), `receipts.rules.preview` | manager |
| `receipts.rules.activate`, `receipts.rules.applyToHistory`, `receipts.rules.undoRun`, `receipts.lockDate.set`, `receipts.aiSettings.save` | owner |
| `receipts.suppliers.confirm`, `receipts.suppliers.setReview` | manager |
| `receipts.suppliers.merge`, `receipts.suppliers.rename`, `receipts.suppliers.undoMerge` | owner |
| `receipts.claims.save`, `receipts.claims.submit` (own claims) | staff |
| `receipts.claims.approve`, `receipts.claims.reject`, `receipts.claims.linkRepayment` | owner |
| `receipts.quarterPack.build` | owner |

### Orange Jelly commands

| Command | Default |
|---|---|
| `orangeJelly.entries.logTime`, `.logMileage`, `.logCharge`, `.edit`, `.cancel` | manager |
| `orangeJelly.entries.reprice` | owner |
| `orangeJelly.clients.save`, `orangeJelly.projects.save`, `orangeJelly.workTypes.save`, `orangeJelly.projects.setContacts` | manager |
| `orangeJelly.billing.saveSettings`, `orangeJelly.charges.save`, `orangeJelly.charges.end`, `orangeJelly.charges.disable` | owner |
| `orangeJelly.billing.preview` (reads only) | manager |
| `orangeJelly.billing.run`, `.approveRun`, `.cancelRun`, `.reissue`, `.sendStatement` | owner |

`orangeJelly.billing.run` does this for one client and month in one transaction: take the run's unique key, price the work, create the draft, its lines and allocations, and link the run. Any failure saves nothing but the failure message. `orangeJelly.billing.approveRun` issues the invoice, then asks Messaging to send it. The send step re-reads the invoice and sends only if it is issued, not void and still the run's invoice.

### Screens

- Money owed: invoice list with filters by business and state, invoice detail (PDF, send, chase, pay, credit, void, history, next reminder), editor, catalogue, export.
- Quotes: list, editor, detail with sign, accept and convert.
- Recurring: list, editor, detail.
- Customers and suppliers: one screen over counterparties, with their invoices, bank lines and work.
- Bank lines: list with business filter, bulk view, rules, suppliers, monthly view, bank balance, missing receipts, quarterly pack.
- Expense claims: my claims, approvals, insights.
- Orange Jelly: overview with quick logging (usable on a phone), entries, projects, client page (settings, charges, balance, statement, time cards, documents), billing screen (preview, drafts to approve, run history), work types.
- The P&L screen belongs to the finance chapter and reads these modules per business.

### Public invoice portal

- Reached by a signed, expiring link for one invoice.
- Shows number, dates, balance, payments and credits, and offers PayPal when the invoice is issued, has a balance, the customer has PayPal on and any linked booking is live.
- Amounts match to the penny. A void, written off or paid invoice says so and takes nothing.
- A failed payment shows an error and another way to pay, and alerts the owners.
- Quote acceptance uses the shared signing feature and succeeds only if the content and total are unchanged.

## 8. Messages and scheduled jobs

All email goes through Messaging, obeys the kill switches and is recorded. A held or refused send is never recorded as sent.

| Message | To | When |
|---|---|---|
| Invoice, with time card for client work | Resolved recipients | On send, recurring run or billing approval |
| Payment receipt | Payer | On manual request, or on a PayPal payment |
| First, second and weekly reminders | Customer | IV-38 to IV-43 |
| Quote and signing link | Customer | On send |
| Statement | Client | On request |
| Money owed summary: what goes next, what needs a person, unsent drafts | Owners | Weekdays with the reminder run |
| Drafts to approve, billing failures, held clients | Owners | With the billing run |
| Time to log your work | Owners | 3 days and 1 day before the month's first weekday |
| Receipts gaps, AI cap, storage faults | Owners | Daily summary |

Jobs run on the shared scheduler at UK clock times. Weekend and bank holiday handling: weekday jobs skip weekends; bank holidays are not treated specially.

| Job | When | Does |
|---|---|---|
| Invoice reminders | 09:30 Monday to Friday | Decides and sends reminders, sends the summary |
| Recurring invoices | 09:00 Monday to Friday | Raises and sends everything due |
| Client billing | 09:05 Monday to Friday | Drafts last month's invoices in the billing window |
| Work logging nudge | 09:00 daily, acts on the two nudge days | Emails the owners |
| Upload tidy | 03:50 daily | Removes abandoned uploads, reports unlinked files, never deletes a filed one |
| Statement follow-up, AI, pairing, invoice PDF filing, rule suggestions | Queue, after import | Each safe to repeat |
| PayPal reconciliation | Payments module | Settles stuck orders and missing receipts |

Reminder switches (go-live date and weekly start date) become settings. They stay off if unset or unreadable, and carry today's live values across.

## 9. Links to other modules

- Payments: owns every payment, refund and customer credit. Invoice balance is total less credits less ledger entries. A booking deposit is one ledger entry linked to both booking and invoice, never copied.
- Messaging: sends and records everything, and reports blocked addresses back.
- Counterparties: one record for a customer, client and supplier, so pairing and reminders need no name matching between lists.
- Shared files (`files`): receipts, claim images, invoice PDFs filed against bank lines, attachments.
- Private hire: asks Invoicing to raise, void or credit; a cancelled booking calls the same commands as a person.
- Finance and P&L: receives, per business, categorised bank spend, claims, issued invoices, credits and money received.
- Mileage: owns trips, drivers, vehicles and HMRC rates.
- Machine games duty: supplies its file to the quarterly pack.
- Payroll: supplies staff names and the payroll reference for wage recognition (until wave 2 through the interim read-only feed from the old app, refreshed at least hourly, SW-21).
- Signing: quote acceptance and client agreements.
- AI agent bridge: calls the same commands with the same permissions.

## 10. Moving the history across

Invoicing, client work and receipts switch over together in wave 1 (overview section 9), after Payments, Messaging, counterparties, the signing service, the shared file store and the scheduler are built in wave 0. Pairing writes payments on invoices, so these three cannot live in different systems. The one exception is private hire invoices, whose bank payments are recorded in the old app until wave 3 and are marked, not paired, on the new pairing screen (overview SW-20). Until wave 3 the old app keeps creating, voiding and taking payment on private hire invoices. It takes each new number from the new Invoicing module by a keyed call, so numbering has one source, and the new app shows those invoices read-only from an hourly copy. They move with private hire in wave 3 (SW-20). From wave 1 the new app holds the one PayPal webhook (SW-19).

### Rules for the move
- Switch after that month's client invoices are all issued, never from the 1st until the billing pass is finished.
- Freeze writes and stop the old jobs first, so no invoice, reminder or import happens twice.
- Every old record keeps a reference to its old id.
- Invoice, quote and credit note numbers do not change, and each series continues from its old counter.
- Issued invoices keep their stored totals exactly. Nothing historic is recalculated.
- Amounts become whole pence by exact conversion (SW-3); totals are compared before and after, per table and per month, and any difference of a penny stops the run.
- Unit prices and rates become pence and keep their fractions (DB-2).
- Drafts that already hold a number keep it.

### Old to new

| Old | New |
|---|---|
| draft | draft |
| sent, partially paid, overdue, paid | issued (the rest is derived) |
| void, written off | the same |
| Quote expired | sent, with its valid until date |
| Entry billed, paid | allocation to its invoice |
| Entry billing pending | resolved by hand before the move; none may remain |
| Entry unbilled | open, with no allocation |
| Split entry halves | both kept, linked for history |
| Retainer and general projects | kept as ordinary projects, retainer months marked closed |

### Care points
- Before deriving status, compare each invoice's paid amount with its payment rows, and each old status with the derived one. Every difference is fixed or signed off by an owner.
- Payments with no method recorded come across as "not recorded".
- Mirrored booking deposits are counted once.
- Invoices marked sent by hand with no sent date take the invoice date as the sent outside date, flagged as assumed.
- Reminder stamps, holds and this week's claims carry over, so nobody gets a repeat or misses a Monday.
- Unpaid invoices stay payable: portal links already emailed keep working until they expire.
- Open PayPal orders are settled or moved with their order ids before the old reconciliation stops.
- Unbilled work and charge periods carry their stored rate and VAT unchanged, and the first new billing preview is compared with the old one.
- Entries with no stored rate or VAT take what the old app would have charged, flagged for review.
- Any client with statement mode and no cap is listed for an owner to fix before the first run.
- History with no business field: client work invoices and their paired lines become Orange Jelly, booking invoices and all other bank lines become The Anchor, and other manual invoices are listed for an owner to confirm.
- Receipt lines keep their fingerprints, so re-importing an old statement adds nothing.
- Stored files are copied with their names and fingerprints, counted and checked, before the old bucket is made read only. Nothing is deleted at switch-over.

## 11. Retired

- The second invoice creation routine and every second numbering, totals, VAT, pricing, balance and recipient routine.
- The old void paths and direct table updates from booking code.
- Stored paid, part paid, overdue and payment state values, and the paid amount copy.
- Direct Microsoft Graph or Resend calls for invoices, quotes, statements and billing reminders, and the invoice email provider switch.
- The release switch environment variables (replaced by settings).
- The billing run's `preview` flag, `force` path, entry splitting, `billing_pending` state, run id markers in invoice notes and reference text matching.
- The retainer project job and both duplicate retainer indexes.
- The oj_entries to mileage_trips copying trigger.
- The one-off client data scripts.
- The separate expense upload stack and image processor, and the old manual classification write.
- Duplicate candidate storage, and unused or empty tables: invoice_audit, invoice_emails, invoice_reminder_settings, recurring_invoice_history, receipt_duplicate_reviews, receipt_anomalies (any row found is archived first).
- Unused database functions: generate_invoice_reminder_digest, check_expired_quotes, get_vendor_invoice_email.

## 12. Acceptance checks

Each is tested with a UK clock and with the server on UTC. Every public or payment path also has a test with a failing dependency that shows the user the failure.

### Invoicing
1. A draft appears in no owed, overdue, reminder or portal result.
2. A part paid invoice past its date shows as overdue.
3. A catalogue item at zero VAT produces a zero VAT line.
4. A recurring run that fails part way and is retried leaves exactly one invoice per schedule and period.
5. "Generate now" and the nightly run give identical invoices for the same day.
6. A schedule on the 31st raises in a short month on its last day and returns to the 31st.
7. A void is refused when money has been received or a PayPal order is open.
8. A credit on a paid invoice cannot complete without a refund or customer credit.
9. A mixed rate, discounted invoice credited in full returns net and VAT to zero.
10. Credit note 1000 follows 999.
11. An invoice 21 or more days overdue on a Monday is emailed that day even if the customer had an invoice that morning.
12. A customer with several due invoices receives one weekly email listing all of them.
13. An unmatched bank receipt that fits stops the reminder and tells the owners.
14. With email suspended nothing is recorded as sent, and the next run that week sends it.
15. The PDF, portal, export and screen show the same totals, including credits.

### Client work
16. A logged time entry keeps its price after its description, date or project is edited and after the client's rate changes.
17. A billing run retried after a failure never sends a voided or duplicate invoice.
18. Voiding a billing draft returns all its work to unbilled in the same action.
19. A preview changes no table and uses no number.
20. No billing invoice is sent without an owner's approval.
21. A capped month never exceeds its cap, including on reissue, and no entry is rewritten.
22. Every client invoice sent has a time card whose total matches the lines it covers.
23. A deactivated client with work is held and the owners are told.
24. A journey logged for a client appears once in mileage.

### Receipts and expenses
25. Importing the same statement twice adds nothing.
26. No command, job or bulk change alters a line on or before the lock date.
27. A repaid expense claim appears once in the P&L.
28. A bulk change leaves invoice paired and hand set values alone unless ticked.
29. A totals test with more than 1,000 rows matches the database sum.
30. The Orange Jelly pack contains no line, claim or invoice belonging to The Anchor, and the reverse.

### Move
31. Row counts, money totals, numbers and file counts match old and new.
32. Every unpaid invoice has the same balance and next reminder date, and every unbilled entry the same value, on both sides of the switch.
