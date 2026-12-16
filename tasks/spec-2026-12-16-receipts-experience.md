# Spec: the optimised receipts experience

Date: 16 December 2026. Status: draft, waiting for Peter's answers to the open questions (they are in chat, not here). Code read at origin/main `a94096d58`; live figures from the production database on 16 December 2026. Reviewed by Fable before writing; its corrections are folded in.

## 1. What Peter asked for

1. Open on the payments that need action, not a stack of cards.
2. "Bank statement" upload becomes "Statement upload" (Amex goes through it too).
3. Only Orange Jelly Limited statements can be imported, never personal ones.
4. Upload several CSV files at once.
5. Quarterly export becomes an action, not a card.
6. The seven stat cards become one line.
7. Accountant handover: each pack holds only what the accountant has not already had, including a receipt attached in November to a September payment after September was handed over.
8. Rules and the rules screen reviewed. Every receipts subpage brought into the same style.

## 2. What is there today (the problems)

- **Order on the page:** customer payments to confirm, alerts, seven stats in a four-wide grid (AI spend, Pending, Completed, Completed no receipt, Auto completed, No receipt required, Can't find), upload and quarterly export side by side, a filters card with a button for every month, then the 100-row list. Rules sit collapsed under "Show" below the list.
- **Live position:** 188 outstanding (all 2026), 7,991 completed, 701 no receipt needed; 8,566 bank lines and 314 Amex lines; 182 active rules; 141 imports.
- **Upload:** one file; you choose bank or Amex from a dropdown; nothing is detected. No check of account, card or name, so a personal statement with the same columns would import. The bank (Metro) file carries no account number at all (Date, Details, Transaction Type, In, Out, Balance). The balance check runs after the lines are stored and only warns.
- **Export:** a quarter ZIP built on demand. Nothing records what went in it beyond one audit row with counts (Q3 2026 taken on 3 November 2026; six earlier exports have no quarter recorded). A late receipt can only be spotted by comparing upload dates by hand; a later status or category change cannot be spotted at all.
- **Lock date:** set to 30 June 2026 (returns submitted to then). It stops rules, AI and invoice auto-attach on locked payments, but not manual marks, uploads or deletes.
- **Rules:** sensible ranking, and rules never overwrite a person's choice. But the app cannot say how often a rule fires: the stored "rule applied" link is set on payments for only 64 of the 182 active rules, so 118 look unused when many are not. And rules can close payments as "no receipt needed" on import with nobody seeing it; hit counts only appear behind a "Check Rule Health" button; the editor is desktop only and buried at the bottom of the main page.
- **Subpages:** stat grids 3, 4 and 5 wide; tables switch to cards at different widths; hard-coded colours and chart heights; only one page uses the shared data table.

## 3. The new main page: a work queue

**Header:** "Receipts", the tab row, and two buttons: **Upload statements** and **Accountant pack**. "Re-classify untagged" moves into a "More" menu.

**One-line stat strip** (scrolls sideways on a phone). Each chip filters the list when clicked:

| Chip | Shows |
|---|---|
| Outstanding | payments with no receipt and no decision (188 today) |
| Can't find | marked as missing |
| Done, no receipt | completed with no file and no reason |
| To confirm | customer payments waiting for a person (only when there are any) |
| New for accountant | changes since the last pack sent (arrives with release 2) |

Lifetime totals (Completed, Auto completed, No receipt required) and AI spend leave the main page: the totals go to Reports, AI spend to the Rules tab.

**Alerts** (failed counts, failed AI jobs, possible wage payments) collapse into one notice bar: "2 things need checking", with Show.

**Customer payments to confirm** stop sitting above everything: they are the "To confirm" chip, which opens that queue in place of the list.

**Filter toolbar, one line:** search, a status switch (Outstanding / All / Done), and a "More filters" pop-over holding direction, source, cardholder and a month picker (replaces the strip of month buttons). "Group by vendor" stays as a toggle. "Needs expense type" becomes a filter, which retires the separate Expense Gaps page.

**The list** comes straight after the toolbar, as now: outstanding first, grouped by vendor, highest value first. Each row gets a labelled **Attach receipt** button and a "..." menu for Mark done, No receipt needed, Can't find, Reopen and History, instead of five unlabelled icons.

**Rules** leave this page for their own tab.

## 4. Statement upload

Opens as a side drawer titled **Statement upload**.

1. Drop or choose up to 12 CSV files (4 MB each).
2. Each file is recognised from its columns: bank or Amex. No dropdown.
3. Before anything is stored, each file shows a check row: type, account or card, date range, number of lines, how many are new and how many already held, and the ownership result (section 5). A file that fails is marked red with the reason and is not imported.
4. **Import N files** sends one file at a time, oldest first, so each file's opening balance can join the one before it. One failure does not undo files already imported.
5. Afterwards, a summary per file: lines added, duplicates skipped, and **what the rules did** ("Rules closed 6 payments as no receipt needed, set 14 categories") with a link to those payments.

Files go one per request because the server takes at most 20 MB per request and runs the follow-up work per file.

## 5. Making sure it is Orange Jelly Limited

The check lives in the import service, not just the screen, so the agent connector and any script are held to it too.

**Amex.** Every line's card account must be one of the company's registered cards. A file whose card is not registered, or which has no card account column, is refused before anything is stored. The registered cards are a short list kept in the receipts settings (no new table). The Amex lines that record a card show two card accounts, ending 71001 and 71019, each with one card member.

**Bank.** The bank file names no account, so the check uses the running balance:
- The balance column becomes required.
- The file's first and last lines must join the balances already held on either side (and, in a multi-file upload, the file before it). Only the file's two edges are tested, so old gaps left on purpose do not block anything.
- A file that overlaps dates already held but matches none of the held lines is not this account and is refused.
- The check runs before the lines are stored (today it runs after).
- A file that does not join is refused. A super admin can override with a written reason, which is kept on the import record. There is no "tick to confirm" box: the person making the mistake would tick it.

## 6. Accountant packs (replaces the Quarterly Export card)

**Idea:** every time a pack is sent, the app keeps a copy of what the accountant saw for each payment. The next pack compares today with that copy and includes only what is new or different.

**Accountant pack** button opens a dialog:
- **Next pack** (default): the next quarter, plus a **Late additions** section for every payment in a quarter already sent that has changed since, or that did not exist when it was sent (a late import).
- Counts before you download: "Q4 2026: 412 payments. Late additions: 3 receipts added, 1 category changed, 1 receipt removed".
- **Download** builds the ZIP and saves the pack as a draft. **Mark as sent** fixes the record. Until then nothing moves, so downloading twice to check it does no harm and nothing is ever lost (it can only repeat).
- A list of past packs with when they were sent and by whom.

**The ZIP:** the quarter as today (summary, manifest, missing list, receipt files, expenses, MGD, claim PDF, mileage, OJ invoices), plus a `Late additions/` folder holding the new files and `CHANGES.csv`, one line per change: date, payment, amount, what the accountant had, what it is now (for example "Receipt added 12 November 2026; was Outstanding").

**What counts as a change** is only what the accountant sees in the summary: status, expense category, the receipt files, and the completed reason. Vendor name tweaks, AI confidence and notes do not count, so the late list stays short. An Amex download that only adds a reference to a held line does not count.

**Rules for edge cases:**
- Outstanding payments stay in the pack, recorded as outstanding; when the receipt arrives later it shows as a late addition. This is exactly the September-to-November case.
- A receipt removed after sending shows as "Receipt removed" in CHANGES.csv.
- Only a full pack (downloaded by someone who can see expenses, MGD and the claim PDF) can be marked sent.
- Marking a pack sent offers to move the lock date to the quarter's last day, so rules and AI stop changing payments the accountant already has. People can still attach late receipts after the lock.
- Past packs are not re-downloadable as identical ZIPs (the files may since have changed); the pack record and its list of payments stay viewable.
- Changes to expenses, mileage and MGD in a sent quarter: see the open questions.
- The download becomes a POST (it now writes a record), and the record is written from the same data read that builds the ZIP.

**Starting point:** a one-off baseline for quarters already given to the accountant, dated from each real export, not from today, so receipts added since are not silently treated as already sent. Proposed: everything up to 30 June 2026 (the lock date, returns submitted) counts as sent; Q3 2026 counts as sent on 3 November 2026, the date of its export, so the one Q3 payment given a receipt since then, and the three Q3 payments still outstanding, appear in the first late-additions list.

## 7. Rules tab

`/receipts/rules`, its own tab.

- **Suggestions** at the top: the system's proposed rules, each with "would change N payments", Approve or Dismiss.
- **Rules table:** name, what it matches, what it does (vendor, category, status), matches in the last 90 days, last match, priority, reviewed, on or off. Counts come from re-checking each rule against the payments, the way "Rule health" already does, run on page load rather than behind a button (the stored "rule applied" link cannot be trusted for this). Nothing stored nightly.
- **Quick filters:** Unreviewed, Overlapping, Never matched, Not matched in 12 months. The last two are the clean-up list.
- **Edit in a side drawer**, with a live count and a sample of the payments it would match as you type, replacing the separate Preview button.
- **What rules did on import** is shown in the upload summary (section 4) with a link to the payments. An undo for import-time rule changes needs new work (today only manual rule runs can be undone); it is in release 5.
- Lock date, test a description, recent runs, rule health and AI spend all live on this tab.
- Phones can view rules and switch them on or off; full editing stays on larger screens.

## 8. Subpages, one style

**Tabs:** Transactions, Rules, Vendors, Reports, Bulk classify.
- **Reports** holds Monthly, Bank balance and Business health behind a switch at the top.
- **Expense Gaps** is retired (it becomes the "Needs expense type" filter). Its old address redirects.
- **Vendors** and **Manage vendors** keep their content.

**Shared rules for every receipts page:** the same header and tab row; one stat strip component (single line, never a 3, 4 or 5 grid); the shared data table everywhere, switching to cards at the same width; colours from design tokens only (the vendor heat shading included); chart heights from shared classes.

## 9. Releases

Each release ships and is checked on its own.

| Release | Contents | Database change |
|---|---|---|
| R1 | Main page layout, stat strip, alerts bar, filter toolbar, row actions, "Statement upload" naming, Rules moved to its tab as it is today | None |
| R2 | Accountant packs: pack and snapshot tables, dialog, late additions, CHANGES.csv, baseline, lock-date offer | Two new tables |
| R3 | Multi-file statement upload with detection, the pre-import check and the after-import summary; Amex card check | Card list in receipts settings |
| R4 | Bank balance join as a hard gate, with super-admin override | Override reason on the import record |
| R5 | Rules tab rebuilt: table, counts, filters, edit drawer, import-time undo | Possibly a run record for import-time rule changes |
| R6 | Subpages aligned, Reports grouping, Expense Gaps retired | None |

Packs come second because they are the hardest of Peter's asks and depend on nothing else. Every release that adds an action or table also updates the agent connector (MCP) and runs the anon-surface check.

## 10. Not doing

- Drag a receipt onto a row (nice, not needed).
- A table of accounts and an account column on 8,566 lines (one bank account, two cards; settings is enough unless Peter has a second bank account).
- Nightly stored rule statistics.
- Re-downloading an identical old pack.
