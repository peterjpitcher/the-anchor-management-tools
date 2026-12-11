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

- [ ] Kinds `staff_handbook` and `alcohol_sales_authorisation`: types, kinds, completion hooks, guard tests, MCP manifest.
- [ ] One migration: add both kinds to `signing_documents_kind_check`; add `employee_health_records.work_safety_notes text`.
- [ ] Generators in the staff agreement look; text held verbatim in code.
- [ ] Send actions and buttons on the employee Signing tab; DPS-only send rule.
- [ ] Issue the handbook to new starters with the staff agreement.
- [ ] Cron on 1 January: every active employee with an email, once per employee per London year, batched, kill switches respected, visible alert on failure.
- [ ] Retire the draft `staff-handbook` template.
- [ ] Health form trimmed (employee page and onboarding), new column, older answers shown read-only.
- [ ] Gates: lint, tsc, typecheck:tests, npm test, test:utc, build.

## Results

(filled in as the work lands)
