# A06 rework after the 3 December specs (management app)

Branch `fix/A06-3-dec`, cut from the local `integration/remaining-build` (head d0c406b9a). Not pushed. Nothing applied to any database.

## Built

The only change in the 3 December spec for A06 is the migration timestamps. The two never-applied files were renamed (git mv, content unchanged):

- `20261203130000_cashup_sessions_till_columns.sql` -> `20261205100100_cashup_sessions_till_columns.sql`
- `20261203130100_till_upsert_cashup_session.sql` -> `20261205100200_till_upsert_cashup_session.sql`

`scripts/testing/till-upsert-cashup-session-postgres.py` now points at the new names. No other file named the old ones (checked with git grep), apart from the earlier handback `tasks/handbacks/A06.md`, left as the record of the first build.

## Gate

Node 20, placeholder environment. Logs in `/private/tmp/claude-501/s/450363160625/scratchpad/logs/A06-3-dec-*.log`. Results are in the table at the end of this file.

## Assumptions

- **Timestamps differ from the spec's new names.** The spec names `20261204110000` and `20261204110100` but says each must be newer than every migration on the base branch, otherwise use the next free timestamps after the newest, keep their order, and say so in the handback (spec Migration row). The newest on the base is `20261205100000_voucher_till_qr.sql` (A15), so the files take `20261205100100` and `20261205100200`. A16 and A17 must take timestamps after `20261205100200`.
- All assumptions of `tasks/handbacks/A06.md` stand unchanged (the content is untouched).

## Runbook

Not applicable (the runbook belongs to the till). The Anchor systems map is unchanged: no route or ownership change.

## For Peter to see locally

Nothing new; the rename changes no behaviour.

## Blocked or left

The lead's steps in `A06.md` stand. The migrations apply in order after `20261205100000`.

## Still differs from the current spec

Only the two migration file names, deliberately, as explained in Assumptions (the spec's own rule when its timestamp is not newer than the base).

## Gate results

| Command | Result |
|---|---|
| `python3 scripts/testing/till-upsert-cashup-session-postgres.py` (the A06 harness, applies both renamed files) | exit 0, ALL PASS |
| `npm run lint` | exit 0 |
| `npx tsc --noEmit` | exit 0 |
| `npm run typecheck:tests` | exit 0 |
| `npm test` | exit 1: 2 files failed, 4 tests failed, 21601 passed, 2 skipped |
| `npm run test:utc` | exit 1: the same 4 tests, 21601 passed |
| `npm run build` (uncached, exit code captured before any pipe) | exit 0 |

The 4 failures are outside A06 and this change touches no file they read (the diff is two renames, one harness path edit and this handback):

- `src/lib/table-bookings/deposit-confirmed-email-first.test.ts` (3 tests) and `tests/components/guest-routes/tablePaymentSuccess.test.tsx` (1 test), all about the Christmas deposit email and page leading with "now choose everyone's food" and its "Sat 5 Dec" noon deadline.
- Cause, from the log: the code gave the "your table is confirmed" wording instead of the food-first wording. The tests are tied to the real clock, which is 5 December 2026 (the deadline day) on this machine, so the deadline has passed. I have not proved this by faking the clock, so treat it as the likely cause. These tests belong to another block; for the orchestrator to fix or confirm. Not rerun, not weakened, not skipped.


Renamed by LA18 on 7 December 2026: the till release migrations now sort after `20261206194203` and are `20261207100000_voucher_till_qr.sql`, `20261207100100_cashup_sessions_till_columns.sql`, `20261207100200_till_upsert_cashup_session.sql`, `20261207100300_till_cashup_takeover.sql`, `20261207100400_cashup_sales_breakdowns_allow_negative.sql` and `20261207100500_cashup_upsert_refuses_till_sent.sql`, in that order. The `20261205100*` names above are historical.
