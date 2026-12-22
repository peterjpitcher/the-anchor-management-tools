# LA18: review fixes on the cash-up take-over, till sales, vouchers and report emails (A0 to A7)

Branch integration/remaining-build (AMS only, no till part). Nothing pushed, nothing merged to main, nothing applied to any hosted database, no live call, no email or text sent.

Release order of the migrations, all unapplied: `20261207100000`, `20261207100100`, `20261207100200`, `20261207100300`, `20261207100400`, `20261207100500`, `20261207100600`. `100400` is no longer separate: it ships with this release. The first five were changed in place; `100500` and `100600` are new.

## Built

- **A0.** `origin/main` merged in (group deposit `57536090e` and the migration rename `8c4310a9e`). No conflict, no package change. Main brings `20261206194203_group_deposit_threshold_7.sql`, already applied in production. The six release files were renamed after it (see Follow-ups).
- **A1, the float after a take-over.** `20261207100300` (in place) adds `cashup_sessions.till_count_includes_float` (null on every day not taken over, set on every day taken over, held by the take-over check). `till_cashup_take_over` sets it true, because the till's denominations are the whole drawer. A new function, `till_cashup_save_taken_over`, is now the hand save of a day taken over. It locks the row and works out the cash figure itself: the count less the row's float when the count includes it, or the count as it is when the manager says it is cash only. It refuses a count below the float, ignores the cash figure the screen sends, and stores the choice in the same transaction. It is service role only. `CashingUpService.upsertSession` sends a day taken over to it through the admin client, and every other day goes to `upsert_cashup_session_atomic` as before. The daily screen (`DailyClient.tsx`) drops its old guess, which compared stored figures and took the float off again on every save. It now shows a tick box, "My count includes the till float of £X", with a plain line under it: "Your count includes the till float of £X. The float is taken off to give the cash figure." or "Your count is cash only. Nothing is taken off." The DTO carries `cashCountIncludesFloat`.
- **A2, negative sales from the till.** `20261207100400` (in place) drops `cashup_sales_breakdowns_amount_check`, then raises if any check on `amount` that holds it at zero or more is still there, whatever its name. The `min(0)` on `sales_breakdowns[].amount_pence` in `src/lib/till/cashup.ts` is removed in the same change, so a negative category is accepted and written as pounds.
- **A3, a staff session overwriting a till-sent row.** New `20261207100500` recreates `upsert_cashup_session_atomic` from its latest definition (`20260725030000`) with one addition. An existing row with `source = 'oj_epos'` and no `till_taken_over_at` raises `CASHUP_TILL_SENT`, unless the transaction-local marker `app.till_cashup_write` names that row. `till_upsert_cashup_session` (`20261207100200`, in place) sets the marker to the row id for its one call and clears it straight after. A take-over makes the row `manual`, so the hand save after a take-over is unchanged. `SECURITY DEFINER`, `search_path = public`, the revoke from `PUBLIC, anon` and the grant to `authenticated, service_role` are restated. A diff of the old and new bodies shows only the added lines.
- **A4, the take-over audit.** `till_cashup_take_over` (`20261207100300`, in place) writes the `audit_logs` row itself, in the same transaction. It takes a fifth argument, `p_audit jsonb`, which carries `user_email`, `ip_address`, `user_agent` and `additional_info` (the agent or till marker, merged in). It records the same action, reason, previous status, voided flag and till reference as before, plus `user_id`, which the old row lacked. An address that is not an IP is stored as null. A failed audit insert fails the whole take-over. The old four-argument form is dropped if present. The action (`takeOverTillCashup`) no longer writes its own row and no longer has the "taken over but not audited" answer. `AuditService.requestContext()` gives it the same request details AuditService adds.
- **A5, the voucher migration re-run.** In `20261207100000` (in place), every check is now `drop constraint if exists` followed by `add`. The backfill `update` is gone: the column is added with its random default, so every existing voucher gets its own code without an update, and no `updated_at` moves.
- **A6, report email double send.** `src/app/api/till/report-emails/send/route.ts` now sends with `requireLog: true`. Three cases answer 409 `REPORT_EMAIL_UNCERTAIN` ("It may have been sent. Check the inbox before sending again."), never a plain failure the till retries: `sendEmail` throwing, a provider message id with no log row, and a success with no log row.
- **A7.** `src/lib/vouchers/qr-switch.ts` reads `VOUCHER_QR_ENABLED` through `src/lib/env.ts`, where the variable is now in the schema. With no voucher QR, the card foot in `src/lib/voucher-card-template.ts` is again the markup on main, without the `det-row` wrapper. In `tasks/handbacks/A13.md` the mailbox address is replaced by "the manager's mailbox (given by Peter at go-live)".

## Follow-ups (lead's second round, 7 December 2026)

- **Migration rename.** The six files were `20261205100000` to `20261205100500`, older than `20261206194203_group_deposit_threshold_7.sql` from main, which production already has. They are now `20261207100000` to `20261207100500`, same suffixes, same order, by `git mv`. Every current reference moved with them: the four Postgres harnesses, the comments in `src/lib/till/cashup.ts`, `src/types/vouchers.ts` and the migrations themselves, and this handback. The historical handbacks (`A06-3-dec.md`, `A14.md`, `A16.md`, `LA14.md`) keep their old text and gain a closing line naming the new names. A grep for `20261205100` now finds only those four handbacks. The MCP manifest and `database.generated.ts` named no migration file, so neither changed. New guard `tests/migrations/tillReleaseMigrationOrder.test.ts` holds the order: each release file sorts after `20261206194203`, the six keep their order, and no `20261205100` file is left. Red against the old names (3 failed, `LA18c-red-order.log`), green after.
- **Negative sales on a hand save of a day taken over.** `normaliseSalesBreakdowns` in `src/services/cashing-up.service.ts` takes `allowNegative`, set only when the save is to an existing row that has `till_taken_over_at`. Such a day was sent by the till, which may send a negative category; refusing it left the day unsaveable. Staff-entered days and new days still refuse negatives. Three tests in `cashingUpTillSent.test.ts`: accepted on a day taken over (the RPC gets `other: -17`), refused on a staff-entered day, refused on a new day. Red: 1 failed, "Sales split values must be valid positive numbers" (`LA18b-red-negative.log`).
- The Systems map change is the lead's, at apply time. The Graph `uncertain` flag was fixed in the third round (below).

## Review gaps (lead's third round, 7 December 2026)

The database changes are in a new `20261207100600_cashup_till_sent_table_guards.sql`, not folded into `100500`: `100500` replaces one function, while this adds triggers on four tables, and mixing the two would muddle both. `100200` and `100300` were changed in place so their functions set the marker the triggers look for. New harness `scripts/testing/cashup-till-sent-guard-postgres.py` builds the tables with their row level security policies and runs the attacks as the `authenticated` role, as PostgREST would.

- **1. Direct table writes past the till-sent guard.**
  - Red (`LA18d-red-pg-guards.log`, run with `100600` empty): "a direct update setting source to manual is refused: expected an error containing 'CASHUP_TILL_COLUMNS', got success", as `authenticated`.
  - Fix, `cashup_sessions_till_guard` (BEFORE INSERT OR UPDATE on `cashup_sessions`):
    - Nobody creates a day that is not plain `manual`.
    - Nobody changes `source` or any till column on any row: the till reference, close number, closed by, float, service charge, the four take-over columns, the snapshot and `till_count_includes_float`.
    - On a day the till sent and nobody has taken over, only the workflow columns may change: status, approver, the three void fields and `updated_*`. So submit, approve, lock, unlock and void still work. Figures, notes, date and site do not change.
    - Refusals: `CASHUP_TILL_COLUMNS` and `CASHUP_TILL_SENT`.
  - Fix, `cashup_child_till_guard` (BEFORE INSERT, UPDATE or DELETE on the payment, cash count and sales tables):
    - No row of such a day is added, changed or removed, and none is moved onto or off one.
    - A row whose day is already gone, the cascade when a day is deleted, passes.
  - The only way through is the transaction-local marker `app.till_cashup_write` naming the row. Each of these functions sets it for its own write and clears it straight after:
    - `till_upsert_cashup_session`: now from the moment a new day has an id until the till marking is done, where before it covered only the replace call;
    - `till_cashup_take_over`, for its one update;
    - `till_cashup_save_taken_over`, for the float choice update.
  - The trigger functions are SECURITY DEFINER with `search_path = public`, so row level security cannot hide the day they look up. EXECUTE is revoked from PUBLIC, anon and authenticated.
  - Proven in the harness:
    - Attacks, all refused with nothing changed:
      - source set to `manual`;
      - `till_float_amount` and `till_reference` changed;
      - totals, notes and date changed;
      - insert, update and delete on each child table;
      - a staff row moved onto a till-sent day;
      - `source = 'oj_epos'` or a till column set on a staff day;
      - a new day created as the till's;
      - `till_count_includes_float` or `source` changed on a day taken over;
      - a marker naming another row.
    - Legitimate paths:
      - the till's first send and its re-send;
      - submit, approve, lock, unlock and void of a till-sent day, as `authenticated`;
      - the take-over;
      - the save after it, with the float choice both ways;
      - a staff day created, edited directly, its child rows written directly, saved by hand and deleted with its child rows;
      - a till-sent day deleted by the service;
      - no marker left set after the till write, the take-over or the save, checked inside the same transaction.
- **2. Negative sales were refused only in app code.**
  - Fix: `cashup_sales_negative_guard`, a constraint trigger deferred to commit on `cashup_sales_breakdowns`. It refuses a negative amount (`CASHUP_SALES_NEGATIVE`) unless the day was sent by the till or taken over from it.
  - It is checked at commit because the till's first send writes the sales rows while the day still reads `manual`, and only marks it `oj_epos` after. A check at insert would refuse the till's own send of a day of net refunds.
  - Proven both ways in the same harness.
    - Allowed:
      - a negative on the till's first send and on its re-send;
      - a negative on the save after a take-over;
      - a direct negative on a day taken over.
    - Refused:
      - a new staff day with a negative, through the hand save;
      - an existing staff day through the hand save;
      - a direct update;
      - a direct insert.
  - Red (`LA18d-red-pg-negative.log`): a scratch copy of the harness ran against a scratch `100600` with only the negative constraint trigger taken out. Every item 1 case passed (55 PASS lines), then it stopped at "a new staff day with a negative category is refused: expected an error containing 'CASHUP_SALES_NEGATIVE', got success". The scratch files are in the scratchpad `LA18d-red-negative/`; nothing in the tree changed for it.
- **3. Report email double send on Microsoft Graph.**
  - Red (`LA18d-red-email.log`): 5 failed in `tests/lib/emailSendUncertainOutcome.test.ts`. Each expected `uncertain: true` and got none:
    - Graph accepted with no id, then the sent log failed;
    - Resend accepted, then the sent log failed;
    - a Graph timeout whose failure log also failed;
    - a Resend thrown network error whose failure log also failed;
    - a Resend dropped connection whose failure log also failed.
  - Fix in `src/lib/email/emailService.ts`, for both providers:
    - When the provider accepted the email and the log write then fails, `sendEmail` now returns `uncertain: true`.
    - A failure log that cannot be written no longer drops an `uncertain` the send already had. That covers the outer catch of both providers and the Resend error branch.
    - Definite refusals and a Graph sign-in failure stay definite, also when the failure log fails (two new tests).
  - The routes:
    - The report route already answers 409 `REPORT_EMAIL_UNCERTAIN` on `uncertain`. A new route test pins the Graph shape (no message id); it passed before the fix, so the red is the five library tests.
    - The supplier route already branches on `uncertain` but answers its own 502 `SENT_NOT_LOGGED` with `uncertain: true`, not 409. That is its existing contract with the till, so it was left as it is, with a new test for the Graph shape. The lead decides whether it should become 409.
  - The invoice and other email suites were rerun with the change and pass. A send whose log fails after the provider took it is now parked as "may have been sent" rather than counted as a failure to retry.
- Existing harness assertions changed, not weakened:
  - The four `cashup_sessions_till_takeover_check` cases in the take-over harness now first prove the trigger refuses an unmarked write. They then run with the marker set, so the check is still proved as the second line for the marked functions.
  - The two `cashup_sessions_till_fields_check` and `cashup_sessions_source_check` inserts in the till-upsert harness:
    - now first prove the trigger refuses them;
    - then run with the trigger switched off inside one rolled-back transaction, so the checks are still proved.
  - Both harnesses now load `100600`. `tillReleaseMigrationOrder.test.ts` now holds seven files.

## Failing before the fix

Logs are in the scratchpad `logs/LA18-red-*.log`. Each red run was taken before any fix.

- Postgres (`LA18-red-pg-*.log`):
  - A4, takeover harness: "the take-over wrote one audit row": expected the row, got `''`.
  - A3, till-upsert harness: "a direct write to a till-sent row is refused": expected `CASHUP_TILL_SENT`, got success.
  - A2, new `cashup-sales-negative` harness: "a check under another name makes the migration raise": got success.
  - A1, server calculation (`LA18-red-pg-A1-server.log`): a scratch copy of the take-over harness ran against the old `100300` (from `291a9873e`), with the audit case left out because it would have stopped the run first. The old hand save stored the screen's cash figure as sent. The run stopped at case 11 with `column "till_count_includes_float" does not exist`: there was no stored float choice and no server calculation. In the main red run the take-over harness stopped at A4 before reaching the A1 cases, and the service test failed on import rather than on an assertion, so this scratch run is the A1 database red.
  - A5, voucher harness:
    - "the migration leaves every voucher updated_at as it was": the md5 of the stamps changed.
    - A scratch copy without that assertion stopped on the second run: `constraint "vouchers_qr_code_shape" for relation "vouchers" already exists`.
- Vitest (`LA18-red-vitest.log`): 16 failed, 188 passed, and `cashingUpTillSent.test.ts` failed to load (the new save messages did not exist).
  - A1: the four float tests in `DailyCashupClient.test.tsx`.
  - A2: the negative sales tests in `cashup.test.ts` and `route.test.ts`.
  - A4: the two take-over action tests.
  - A6: four report route tests:
    - a throw answered 500, not 409;
    - no `requireLog`;
    - two "sent but not logged" cases answered 200 or 502.
  - A7: three switch tests (it read `process.env`) and the card foot test (the wrapper div).

After the fixes, all four harnesses print ALL PASS (`LA18-green-pg-*.log`), and the targeted Vitest files pass 249 of 249 (`LA18-green-vitest.log`).

Existing tests changed, not weakened:

- `takeOverTillCashup.test.ts`:
  - The audit assertions moved into the take-over harness (case 10: who, what, why, voided, status, request details, and rollback on a failed insert).
  - "records that a voided day was voided" is now harness case 10.
  - The "taken over but not audited" test became "a failed audit insert fails the whole take-over", because that answer no longer exists.
- `cashingUpTillSent.test.ts`: the take-over call now carries `p_audit`.
- `DailyCashupClient.test.tsx`: the taken-over fixture gains `till_count_includes_float: true`.
- `tillReportEmailRoute.test.ts`: "answers 500 INTERNAL_ERROR when sendEmail throws" now expects 409 `REPORT_EMAIL_UNCERTAIN`. The 500 was the bug.
- `cashup.test.ts` and `route.test.ts`: the negative sales case now expects acceptance. A fractional amount is still refused.
- `till-upsert-cashup-session-postgres.py`:
  - The "negative refused by the check" case is now "negative stored".
  - Both cash-up harnesses now load the whole release in order, so they test what ships.
- `qr-switch.test.ts`, `voucherExtras.test.ts` and `marketingCampaignsCronLifecycle.test.ts` set the switch through the env module or a mock of the switch instead of `process.env`. The env module is parsed once at load.

## Gate

Run serially in the worktree after the third round. Logs are in the scratchpad `logs/LA18d-<command>.log` (earlier rounds: `LA18-` and `LA18c-`).

| Step | Result |
|---|---|
| `npm run lint` | exit 0, rerun on the final tree |
| `npx tsc --noEmit` | exit 0. It ran out of memory at the default heap, so it ran with `NODE_OPTIONS=--max-old-space-size=8192`, as the build does |
| `npm run typecheck:tests` | exit 0 |
| `npm test` (Europe/London) | exit 0: 2010 files, 23080 passed, 2 skipped |
| `npm run test:utc` | exit 0: 2010 files, 23080 passed, 2 skipped |
| `npm run test:pg` | exit 0: all 79 harnesses, the new `cashup-sales-negative` and `cashup-till-sent-guard` included |
| `npm run build` | exit 0. Run uncached (`.next` and `*.tsbuildinfo` removed first), with `NODE_OPTIONS=--max-old-space-size=8192` |

How the build was run:

- The worktree has no `.env.local`. The first build stopped at "Collecting page data" because `src/lib/env.ts` deliberately fails without its five required values. It failed on several unrelated routes, the BOH table booking SMS and deposit link routes among them.
- The failure is not from this change: the report-email route already had `import '@/lib/env'` before any LA18 edit.
- The passing build was given harmless local placeholders, with no real key and no hosted address:
  - `NEXT_PUBLIC_SUPABASE_URL=http://localhost:54321`
  - `NEXT_PUBLIC_APP_URL=http://localhost:3000`
  - `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` and `CRON_SECRET` set to `build-placeholder` text

## How a till-sent day cannot be overwritten, and a take-over cannot go unaudited

- Overwriting a till-sent day:
  - The service still refuses it ("refuses a till-sent row and never calls the RPC").
  - The database now refuses it too, for any caller ("a direct write to a till-sent row is refused", in both cash-up harnesses).
  - The till's own replace still works ("the till's own replace of a till-sent row still works").
  - The marker is not left set after the call ("no till marker is left set after the call").
- A take-over and its audit row commit together or not at all ("a failing audit insert fails the take-over" and "leaves the day as the till sent it").
- A repeat hand save gives the same cash figure ("the same save again gives the same cash figure").

## Assumptions

- **A1, which way to fix the float.** The review's own case is a manager who enters £500 meaning cash only. That must save £500. A flag that is always true would still save £400, only with a label, so the manager can untick it. It defaults to true at the take-over, because the till's denominations include the float.
- **A1, a row taken over before this release.** Such a row has the flag null. It cannot exist, because `100300` is unapplied, but the screen and service would read it as true.
- **A1, the import.** The cash-up import (`src/app/actions/cashing-up-import.ts`, line 174) calls `upsertSession` with no `existingId`, so it only creates new days and can never reach a day taken over. Only the daily screen's two save actions can.
- **A1, the save function.** It is service role only, called with the admin client after the action's own permission checks, as the take-over is. Granting it to `authenticated` would have widened the surface the review complained of in A3.
- **A3.** The task's literal rule ("refuse when `source = 'oj_epos'` unless taken over") would also have refused the till's own replace, because `till_upsert_cashup_session` calls this function. The transaction-local marker keeps that path open and nothing else.
- **A3, what the harness cannot prove.** It cannot prove that a staff session has no way to set `app.till_cashup_write`. PostgREST runs no raw SQL and exposes no `set_config`, and each RPC is its own transaction, so the marker cannot carry over. This is reasoning, not a test.
- **A3, the copied body.** The function body was copied from `20260725030000`, not from `pg_get_functiondef` on production. Compare the two at apply time.
- **A4, the address and browser.** The `p_audit` details come from `AuditService.requestContext()`, the same rules AuditService uses. Its "Unknown" address is stored as null. Whether AuditService's own insert of "Unknown" into the `inet` column fails was not tested.
- **A6, the uncertain answer.** It reuses the route's existing answer for an uncertain send (409 `REPORT_EMAIL_UNCERTAIN`), not the supplier route's 502 `SENT_NOT_LOGGED`, so the till's handling of this route is unchanged.
- **A7.** `VOUCHER_QR_ENABLED` is now read when the app starts, so a change takes effect with the next deployment, which is true of any Vercel variable anyway.

## Runbook

- `docs/agent-reference.md` already lists `VOUCHER_QR_ENABLED`, so it did not change.
- `.env.example` did not change.
- The MCP manifest was regenerated (`npm run mcp:manifest`). It picks up the new DTO field and the new column.
- `src/types/database.generated.ts` was edited by hand for `till_count_includes_float`, `till_cashup_save_taken_over` and `p_audit`. Regenerate it from production after the apply.
- `tasks/handbacks/LA14.md` and `A16.md` now carry the release order, and with `A06-3-dec.md` and `A14.md` the new names.
- `npx tsx scripts/security/assert-anon-surface.ts` was not run because it reads the hosted database. It is owed after the apply, because `100300` adds a SECURITY DEFINER function.
- The Systems map (`/Users/peterpitcher/Cursor/theAnchor/systems/Systems map.md`, section 3.1, the "Cash-up record of each day" row) was not changed, because this task was limited to the worktree. Its last sentence, "A day with more refunds than sales cannot be stored yet by the AMS table that holds sales amounts.", becomes untrue once `100400` is applied. The lead will change it at apply time.

## Still differs from the current spec

Nothing known.

## For Peter to see locally

Cashing Up, Daily, on a day taken over from the till. Under the cash denominations there is now a tick box, "My count includes the till float of £100.00", with a line under it saying whether the float is taken off. Untick it when the count is cash only. Proven by component tests only; not opened in a browser.

## Blocked or left

- **Supplier route status.** On an uncertain send it answers 502 `SENT_NOT_LOGGED` with `uncertain: true`, not the report route's 409. Left as its existing contract with the till; the lead decides.
- **Deleting a session directly.** No migration creates a DELETE (or ALL) policy on `cashup_sessions`, and row level security stays on (`20251123120000_squashed.sql` line 15604; a search of every migration for `create policy ... on cashup_sessions ... for delete|all` found none). So a signed-in user cannot delete a session directly, and `100600` adds no delete guard on it. The service role can, and the child guard lets that cascade through. Not checked against production: compare `pg_policies` for `cashup_sessions` at apply time.
- **The triggers bind every caller, the service role and SQL run by hand included.** A future data fix on a till-sent day must go through the till's write or the take-over, or set `app.till_cashup_write` to the row's id in its own transaction, and say so in what Peter approves.
- **`npx tsx scripts/security/assert-anon-surface.ts`** is owed after the apply: `100600` adds three SECURITY DEFINER trigger functions (EXECUTE revoked from anon and authenticated).
