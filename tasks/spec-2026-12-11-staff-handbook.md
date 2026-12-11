# Staff handbook, privacy notice and alcohol sales authorisation (11 December 2026)

Approved by Peter on 11 December 2026 ("1. yes", with answers 2 to 14). Follows the December 2026 staff agreement (PR 467) and keyholder agreement (PR 469).

## Decisions

- One staff document, "Staff handbook and privacy notice": the handbook (non-contractual) then the privacy notice, in the same look as the staff agreement and keyholder agreement. The worker confirms it online (acknowledge mode, no company signature).
- New starters get it with their staff agreement. Every active member of staff gets it again on 1 January each year ("We'll send them on January 1st every year").
- Alcohol sales authorisation: one per worker. The worker signs and the Designated Premises Supervisor, Billy Summers, countersigns. The app records the sender as the company signatory, so only the DPS's own login may send it (Peter's login and the MCP server are refused).
- The draft `staff-handbook` signing template (migration 20261013080952) is retired, so only one handbook exists.
- Health form cut down to allergies plus one question, "Anything we should know to keep you safe at work, or any adjustments you need". Older answers are kept, not deleted, and stay visible to managers.
- Weights and measures and no passing off: a practical training item with manager sign-off, created in the app after release. It is not assigned to anyone (standing rule: assign nothing).
- Facts: DPS Billy Summers; 25ml spirit measures; fire assembly point is the bus stop outside the front of the pub; warnings live 6 months (written) and 12 months (final); CCTV about 2 weeks; suspension unpaid; pension provider not named; no ICO number yet (Jordan to-do).

## Build

- [x] Kinds `staff_handbook` and `alcohol_sales_authorisation`: types, kinds, completion hooks, guard tests, MCP manifest.
- [x] One migration: add both kinds to `signing_documents_kind_check`; add `employee_health_records.work_safety_notes text`.
- [x] Generators in the staff agreement look; text held verbatim in code.
- [x] Send actions and buttons on the employee Signing tab; DPS-only send rule.
- [x] Issue the handbook to new starters with the staff agreement.
- [x] Cron on 1 January: every active employee with an email, once per employee per London year, batched, kill switches respected, visible alert on failure.
- [x] Retire the draft `staff-handbook` template.
- [x] Health form trimmed (employee page and onboarding), new column, older answers shown read-only.
- [x] Gates: lint, tsc, typecheck:tests, npm test, test:utc, build.

## Results

Built on branch feat/staff-handbook-and-authorisation (not pushed, migration not applied).

- Kinds `staff_handbook` (acknowledge, worker only) and `alcohol_sales_authorisation` (sign, worker plus the DPS as sender). Text held verbatim in `src/lib/signing/documents/staff-handbook-text.ts` and `alcohol-sales-authorisation-text.ts`; parsed by `staff-text-parser.ts` and packed onto sheets by measurement (`staff-document-layout.ts`). Sample PDFs: handbook 9 pages, authorisation 2 pages.
- DPS rule in `src/lib/signing/dps.ts`; `sendAlcoholSalesAuthorisation` refuses any other login with the agreed message.
- New starters: `sendEmploymentAgreement` (the only place the staff agreement is sent) now also issues the handbook afterwards, skipped if one is waiting or was created this London year. A failure comes back as `handbookWarning`.
- Cron `/api/cron/staff-handbook-annual` (`0 9 1 1 *`), gated on the London date, `?force=1` after auth, batched, alert through `reportCronFailure` and `withCronRun`.
- Draft `staff-handbook` template retired in code (`retired.ts`) only; no migration touches the template row.
- Health: five screens and three write paths now use the three current answers only; older answers are shown read-only to managers.
- Migration `20261211160029_staff_handbook_and_alcohol_authorisation.sql`: checked twice over on a throwaway local Postgres, not on production.

- Gates on the final tree: lint 0, tsc 0, typecheck:tests 0, build 0, npm test 2027 files / 23413 passed, test:utc the same, test:pg exit 0 (2650 PASS lines). assert-anon-surface skipped (reads production; no table, view or function added).
