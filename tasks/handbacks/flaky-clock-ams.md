# flaky-clock-ams

Branch: fix/flaky-clock (from integration/remaining-build). Local only, not pushed or merged.

## Cause
Four tests read the real clock while their fixtures use a Christmas food-choice deadline of Saturday 5 December 2026, 12:00 London. From noon that day the deadline had passed, so the page and email switched from "now choose everyone's food" to "your table is confirmed".

## Fix (test files only, no assertion changed)
- src/lib/table-bookings/deposit-confirmed-email-first.test.ts (3 tests): the top-level beforeEach now pins Date (vi.useFakeTimers({ toFake: ['Date'] }), setSystemTime 2026-11-20T12:00Z, before the deadline); a top-level afterEach restores real timers. The existing "after the deadline" tests still set their own time.
- tests/components/guest-routes/tablePaymentSuccess.test.tsx (1 test): beforeEach pins the same time; afterEach restores. The "deadline already passed" test sets its deadline as Date.now() minus one minute, so it now reads the pinned clock and still means "passed".

## Other tests that read the real clock against fixed dates
Static grep found about 40 test files with a 2026 to 2029 date literal and a bare new Date()/Date.now() and no fake timers. Rather than judge each by eye, the whole suite was run with the process clock shifted forward (a Date preload, as faketime is not installed) to 2026-12-20 and 2027-01-04 (30 days ahead). Both runs: 1910 files, 21640 tests passed, 2 skipped. So no other test fails within the next 30 days; none were changed. Not proven beyond 4 January 2027.

## Proof
- Affected 2 files, real clock (after the deadline): 37 passed. Shifted to 2026-11-20 and 2026-12-20: 37 passed each.
- npm run lint: clean. npx tsc --noEmit: exit 0. npm run typecheck:tests: no errors.
- npm test (Europe/London): 1910 files, 21640 passed, 2 skipped.
- npm run test:utc: 1910 files, 21640 passed, 2 skipped.
- Tests ran with placeholder env only; no hosted database, migration or connector used.

## Not fixed
Nothing outstanding. Limit: the pre-fix code was not re-run at a shifted date (stashing is blocked in this environment); the failure was seen at the real clock before the fix.
