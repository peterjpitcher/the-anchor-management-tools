# Automated new starter documents, birthdays, pay letters and right to work (12 December 2026)

Peter's decisions, 12 December 2026. Goal: nothing staff must sign or be told depends on someone remembering.

## Decisions

1. When a new starter finishes onboarding, the app sends, with no one pressing a button:
   - the worker agreement, signed for the business by Peter Pitcher;
   - the staff handbook and privacy notice;
   - if 18 or over: the 48-hour week opt-out (a free choice, they may say no);
   - if 18 or over: the alcohol sales authorisation, in Billy Summers's name (DPS). Billy has given a standing authorisation, so no per-person approval or email to Billy. The manual send stays DPS-login only.
2. If the agreement cannot be built (a missing field, or an under-18 with no parent or guardian details), email manager@the-anchor.pub saying exactly what to fill in, and send automatically once it is fixed (daily retry, no repeat email more than once a day).
3. Keyholder agreement: manual only. Remove the automatic send when someone is ticked as a keyholder.
4. Wage deduction consent stays manual (the worker agreement already holds the deductions clause).
5. Turning 18 (London date): send the alcohol sales authorisation and the 48-hour opt-out, and a written pay change notice if their rate changes with the age band.
6. Pay change notice: sent automatically whenever a new rate for someone is entered and takes effect (personal rate change or a new age-band rate). If the yearly minimum wage date (1 April) is near and no new band rates effective that date have been entered, email manager@the-anchor.pub to remind Peter (from 1 March, weekly, until entered).
7. Unsigned documents: when any staff document expires unsigned, email manager@the-anchor.pub. A daily email lists every outstanding staff document (only sent when there is at least one).
8. Right to work: block adding someone to the rota and clocking in until a right to work check is recorded, for people who finish onboarding after release. Existing staff without a check (6 of 12 active on 12 December 2026) are not blocked; they appear on a daily to-fix email to manager@the-anchor.pub until recorded, and there is a switch to enforce the block for everyone. Warn manager@the-anchor.pub 60 days, 30 days and 7 days before a time-limited right to work expires.
9. Payroll, pensions, P45 and starter checklist: handled by the accountant. Not built.
10. Training: three online courses (allergens, fire safety, Challenge 25) written to UK law, assigned to Peter and Billy only for review. Not given to anyone else until Peter says.

## Build

- [x] A: onboarding completion sends (agreement as Peter, handbook, opt-out 18+, alcohol 18+ as Billy); missing-details email and daily retry; keyholder auto-send removed.
- [x] A: unsigned expiry email and daily outstanding list to manager@the-anchor.pub.
- [x] C: 18th birthday job; pay change notice; April rates reminder.
- [ ] B: right to work gate (rota and clock-in, new starters, switch for everyone), daily to-fix email, expiry warnings.
- [ ] D: three courses written, uploaded, assigned to Peter and Billy only.
- [ ] Gates, migrations applied, released, verified.

## Results (builder, 12 December 2026, local only, nothing pushed or applied)

Built on `feat/automated-onboarding`: new starter documents on onboarding completion (`new-starter.ts`), one daily cron `/api/cron/staff-documents-daily` (09:45 UTC) for the retry, 18th birthdays, pay change notices, the April rates reminder and the outstanding list, the expiry email to manager@, the `pay_change_notice` kind, and the keyholder auto-send removed.

Facts for release:
- Migration `20261212120000_signing_pay_change_notice_kind.sql` (kind check only, no new table). Apply before the code.
- Set `NEW_STARTER_AUTOMATION_FROM` (`new-starter.ts`), `PAY_NOTICES_FROM` (`pay-change.ts`) and the `monitoredFrom` for the cron (`monitored-jobs.ts`) to the release date.
- "Pending" is derived: finished onboarding on or after the cut-off and no non-voided document of that kind. A declined or expired document is not re-sent.
- Peter and Billy are found at run time by sign-in email in `profiles`. If either is not found exactly once, that document is skipped and manager@ is told.
- Under 18: onboarding now asks for a parent or guardian's full name and email (required when under 18 on the London date, in the wizard and the final submit), stored in `employees.guardian_name` and `guardian_email` (migration `20261212170000_employee_guardian_details.sql`). The managers' employee page shows and edits them. The agreement is then sent automatically with the guardian as a signer; the daily retry picks up an existing under 18 once a manager fills them in. The opt-out and alcohol authorisation are never sent under 18.
- Peter and Billy are found by their sign-in email in the auth service, not `profiles.email` (Billy's profile email is empty).
- The 48-hour opt-out template being off or unfinished is "pending": retried every daily run, listed in one daily manager@ email, never a per-person problem. People who turned 18 since the automation date are retried daily too.
- The pay clause in the worker agreement says "We will confirm changes in writing"; the notice does that and changes nothing else.
- Not built: decisions 8 to 10 (rota, clock-in, right to work), wage deduction consent (stays manual).
