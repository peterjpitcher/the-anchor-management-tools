# People: employees, recruitment, rota, time, pay, training, checklists and maintenance

Rebuild specification chapter. Decision prefix: PR.
Source: review 05 (people and operations), the worker agreement (`src/lib/worker-agreement-template.ts`) and the current code. Paths in this chapter are old paths under `src/` unless stated.

## 1. Purpose and who uses it

This module holds everyone who works, or wants to work, at The Anchor, from first application to after they leave. It plans their shifts, records their time, works out their pay once, and keeps their training, daily checklists and the building's maintenance list.

| Who | What they do here |
| --- | --- |
| Owners (Peter and Billy) | Everything, with no limits |
| Managers | Run the rota, leave, clock checks, hiring, training, checklists and maintenance |
| Staff | See and answer shifts, ask for holiday, clock in and out, sign documents, train, do checklists, report faults |
| New starters | Complete onboarding from an emailed link |
| Applicants (public) | Apply, and book, move or cancel an interview or trial |
| Accountant | Receives the pay run by email |
| Till | Clocks staff in and out, looks up staff, sets a first PIN |

Manager and staff permissions in this chapter are defaults until the owners set them.

## 2. What it must still do

- Apply for a job or join the talent pool; screen, shortlist, interview, trial, offer, hire and erase candidates.
- Read CVs and suggest a screening score with AI, with a person making every decision.
- Invite and onboard a new starter, with agreement and document signing.
- Keep employee records: contacts, bank and National Insurance details, health answers, notes, attachments, right to work, pay settings, rate overrides, birthdays and export.
- Plan the rota: week grid, templates, publish, open shifts, accept and decline, swaps, working time warnings, wage cost against sales target, rota PDF, hours report and calendar feed.
- Request, book, approve and report leave.
- Clock in and out at the kiosk and the till; let managers add, correct and check sessions.
- Run monthly payroll and send it to the accountant.
- Staff portal: shifts, pay estimate, holiday, documents, training and calendar feed.
- Training courses, checks, assignments, the training matrix and reminders.
- Daily checklists with temperature readings, spot checks, to-dos, insights and scores.
- Maintenance items, areas, notes, photos and costs.
- Its figures for the weekly manager report, which Money and finance schedules and sends (FN-71).

## 3. What the rebuild changes

| Problem in the current app (review 05) | How the new build removes it |
| --- | --- |
| Hourly rate worked out four ways (section 3.1) | One pay engine; every screen, export and Finance reads its output |
| Three shift to clock matching rules (3.2) | One matching function used when clocking, in payroll and in the portal |
| Two acceptance rules, policy text twice (3.3, 3.10) | One rule, applied only when a shift is offered, with one text |
| Two "sick" actions; sick and "Couldn't Work" one status (3.4, 4.20) | One absence record, separate from the shift and from cancellation |
| Two ways to become Former (3.5) | One leaver command |
| Two right to work records (3.6) | One record on the person, started while they are a candidate |
| Two calendar feeds (3.7) | One feed |
| Open shift approval and its emailed link (3.8) | One command; the link opens a confirm page |
| Three ways to create leave with different checks (3.9) | One leave command with one set of checks |
| Holiday pay shown but left out of payroll output (4.1, 4.2) | The pay engine calculates it once and every surface includes it |
| Pay run approval and the sent record (4.3, 4.4) | An unsent run goes back to open on any input change; a sent run can never change |
| Allowance does not match the contract (4.5) | Holiday method recorded per person, with accrued hours for rolled-up staff |
| Contract promises not enforced (4.6 to 4.9) | Offer windows, holiday notice, swaps and past dates are coded rules |
| Proving who is clocking (4.10) | Each person sets their own PIN, with a lockout (PR-48, PR-49) |
| Who did each checklist task (4.11) | PIN or personal login proves who did it |
| Rehiring and becoming Active (4.12, 4.13) | Rehire is a command; only onboarding completion makes someone Active |
| Settings, mailboxes and names (4.14, 4.17, 4.18) | One settings store with a permission on each setting |
| Public forms (4.15) | Public forms refuse when a check cannot run, with plain messages |
| How permission is set (4.16) | Permission is fixed on the command |
| Business day edges differ (4.19) | One trading day (FN-63) used by clock, rota and checklists |
| Old fallbacks, wrong comments, dead code (4.21, 4.22, section 5) | New codebase; none is carried over |
| No way to reopen a candidate; old applications never scored (4.23) | Reopen with reason; unscored applications stay due |
| Reliability score may blame staff for manager changes (4.24) | Facts record who caused each event |

**Holiday pay today, checked in the code (includes pull request 519).**

- Included in: the portal "Holiday Pay Earned" line on worked time (`app/(staff-portal)/portal/shifts/page.tsx:535`); rota wage cost and the dashboard (`lib/rota/summary.ts:343`); payroll screen cycle cards (`app/(authenticated)/rota/payroll/payrollCycleStats.ts:12`, `:47`, `:96`, shown at `PayrollClient.tsx:677` and `PayrollSummaryBar.tsx:62`).
- Not included in: payroll row and per person totals, and so the approved snapshot (`app/actions/payroll.ts:484`, `:820`); the accountant's Excel (`lib/rota/excel-export.ts:88`, `:132`); the accountant's email (`lib/rota/email-templates.ts:515`, `:543`); the £833 alert (`app/actions/payroll.ts:1016`).
- The agreement says rolled-up holiday pay is 12.07% of total pay for work done in the period, paid on top and shown separately on the payslip (worker agreement, clauses 7.2 and 8.2). The code does not show whether the accountant adds it. Rules PR-9 and PR-10 cover this.

## 4. Decided rules

### Pay and pay runs

- **PR-1** Staff with no guaranteed hours are on rolled-up holiday pay of 12.07% of all pay for work done in the period, including premiums, paid on top of base pay and shown separately, as worker agreement clause 8.2 says (needs the accountant).
- **PR-2** Each person has a recorded holiday method, either clause 8.2 rolled up (the default, which every agreement generated today ticks) or clause 8.3 paid when taken (needs the accountant).
- **PR-3** Holiday pay is rounded once per person per pay run, to the nearest penny with half a penny rounded up, never shift by shift (needs the accountant).
- **PR-4** Paid time is held to the rota start, end and paid length unless there is no rota shift or a manager agrees the extra time, (already decided by Peter, 19 December 2026).
- **PR-5** Because the agreement promises pay for all time worked, a pay run cannot be approved until every session trimmed by more than one minute is marked either "pay it" or "not work time" with a reason (needs the accountant).
- **PR-6** The hourly rate is the latest personal override dated on or before the shift, otherwise the age band rate for the person's age on the shift date, and salaried people have none (needs the accountant).
- **PR-7** A rate below the statutory minimum held on the rules screen for that age is refused, and a birthday moves the person to the new band from that day (needs the accountant).
- **PR-8** A premium uses a set rate override (no more than £100 an hour, the limit in `app/actions/timeclock.ts`) or else base rate times the multiplier, and applies only to paid time inside its window (needs the accountant).
- **PR-9** The accountant's email and spreadsheet show pay for work, holiday pay and the total in separate columns, with holiday pay labelled "already calculated, do not add again" (needs the accountant).
- **PR-10** The first pay run from the new system cannot be sent until an owner has recorded on screen that the accountant confirmed they will not add holiday pay a second time (needs the accountant).
- **PR-11** Staff, manager, wage cost and Finance figures all include holiday pay for rolled-up staff and are labelled as doing so (needs the accountant).
- **PR-12** A pay period runs from the 25th to the 24th, pay day is the last weekday of the month or the banking day before a bank holiday, and periods are created three months ahead (needs the accountant).
- **PR-13** December's period closes early on a date an owner sets and staff are told in advance, later hours fall in January's pay, and moving a period end moves the next start unless that run is sent (needs the accountant).
- **PR-14** A pay run cannot be approved before its period has ended, or while anyone is still clocked in, any clock-in is unchecked, or a past rota shift has neither a clock-in nor a note (needs the accountant).
- **PR-15** Before a run is sent, any change to a shift, session, rate, premium, note or absence inside it returns it to open automatically (needs the accountant).
- **PR-16** A sent run is frozen for ever, and a later correction becomes a visible adjustment line in the next run, with a reason and a link to the original (needs the accountant).
- **PR-17** Removing a line from a pay run records an exclusion with a reason and never cancels or deletes the shift or session behind it (needs the accountant).
- **PR-18** Salaried people are left out of hourly pay figures, and leavers with a last day in the period are listed for a P45 (needs the accountant).
- **PR-19** The high earnings warning stays, is set on the rules screen starting at £833 a month (from `app/actions/payroll.ts`), and counts holiday pay (needs the accountant).
- **PR-20** A planned hours and worked hours difference over half an hour is flagged for a manager and does not block approval (needs the accountant).
- **PR-21** A confirmed shift that we cancel or end early is paid only for time actually worked or required at the workplace, unless the law gives more (needs the accountant).
- **PR-22** Required training, meetings, opening, locking up, call-outs and handovers are paid working time, recorded as a shift or session even when outside the rota (needs the accountant).
- **PR-23** Unpaid breaks are taken off paid time, and an interrupted break recorded by the person is added back after a manager checks it (needs the accountant).

### Holiday and leave

- **PR-24** The leave year is 1 January to 31 December (needs the accountant).
- **PR-25** For rolled-up staff, each sent run adds leave hours equal to hours worked times 12.07%, rounded to the nearest whole hour with half rounded up, shown as a balance with no money attached and no cap on asking for time off (needs the accountant).
- **PR-26** For clause 8.3 staff, the allowance is 5.6 times their normal working week, no more than 28 days, pro rata for part of a year, and going over it warns the approver (needs the accountant).
- **PR-27** A rolled-up leaver is owed no further holiday money and owes none, and a clause 8.3 leaver's untaken balance is listed for the accountant to pay (needs the accountant).
- **PR-28** Days of sickness or statutory leave for rolled-up staff are listed on the pay run so the accountant can keep paying holiday pay on the statutory average (needs the accountant).
- **PR-29** There are two leave types by default, holiday and unavailable, and neither adds pay for rolled-up staff (needs the accountant).
- **PR-30** Notice of twice the length of the holiday plus one day is checked, and shorter notice warns both sides but does not block (recommended default).
- **PR-31** The request screen warns about rota clashes, balance and notice, and approval is refused while a confirmed shift still clashes (recommended default).
- **PR-32** Staff cannot request past dates, and a manager can record or edit past leave only with a reason (recommended default).
- **PR-33** Holiday cannot run past a person's last working day (recommended default).
- **PR-34** Onboarding time off covers the next 12 months, up to 60 days a block, 10 blocks and 200 days, from `lib/leave/onboarding-time-off.ts`, and goes through the same leave command (recommended default).

### Rota and acceptance

- **PR-35** The aim is to publish at least 14 days ahead, and a shift offered that far ahead can be declined until 14 days before it starts, after which it counts as accepted (recommended default).
- **PR-36** A shift first offered less than 14 days ahead can be declined for 48 hours, or until it starts if sooner, after which it counts as accepted (recommended default).
- **PR-37** A manager edit never accepts a shift on someone's behalf (recommended default).
- **PR-38** A material change to the date, time, place, duties or pay of a confirmed shift needs the person to agree, and until they do the original shift stands, as agreement clause 5 says (needs the accountant).
- **PR-39** Declining an offered shift in time never counts against a person, and the reason asked for is only used for planning (recommended default).
- **PR-40** An accepted shift cannot be declined, and the person uses "offer my shift" or tells the duty manager (recommended default).
- **PR-41** "Offer my shift" names a colleague or opens it to all, the original person stays responsible until a manager approves, and approval checks training, right to work, clashes, age limits and working time (recommended default).
- **PR-42** Open shift approval needs the same checks, whichever screen or link it comes from (recommended default).
- **PR-43** Working time breaches for under 18s block publishing and swaps (more than 8 hours a day or 40 a week, under 12 hours' rest, no 30 minute break after 4.5 hours, under 48 hours' weekly rest, or work between midnight and 4am), and only an owner may override the night exceptions the agreement allows, with a reason (recommended default).
- **PR-44** Working time breaches for adults warn only (11 hours' rest, 20 minute break after 6 hours, 48 hour average week) (recommended default).
- **PR-45** Drafts are invisible to staff until published, and staff always see the last published version (recommended default).
- **PR-46** An absence does not delete the shift, it marks who could not work it and why, and opens a replacement shift in the same department (recommended default).
- **PR-47** A shift cancelled by the business is marked cancelled and is never recorded as sickness (recommended default).

### Time clock and kiosk

- **PR-48** Each person sets their own four digit PIN, used at the kiosk, till and shared screens (recommended default).
- **PR-49** After the number of wrong PINs set on the rules screen, that person's PIN is locked everywhere the app checks it for the time set there, a manager can unlock it, managers are told, and neither setting can be blank or switched off (recommended default).
- **PR-50** The public kiosk also limits attempts from one device or address, and lists only the names of current staff (recommended default).
- **PR-51** A signed-in manager or the registered manager iPad can clock someone without their PIN, and the session records who did it (recommended default).
- **PR-52** Clock, rota and checklists use the trading day defined in FN-63, so a clock-in before its 05:00 start belongs to the day before (recommended default).
- **PR-53** A clock-in links to the person's nearest rota shift starting within two hours either way, inclusive, never a declined or cancelled one, and otherwise is marked unscheduled (recommended default).
- **PR-54** At the end of the trading day (FN-63) an open session is closed at the rota end, or at the end of the day if unscheduled, and marked unchecked for a manager (needs the accountant).
- **PR-55** Manual, automatically closed, corrected, offline till and unscheduled sessions all start unchecked (recommended default).
- **PR-56** Someone leaving may still clock out, and may clock in up to and including their last working day (recommended default).

### Employees, right to work and leaving

- **PR-57** Only completing onboarding makes a person Active, including when a manager records paper onboarding step by step (recommended default).
- **PR-58** Invite links last 7 days with reminders on day 3 and day 6, passwords are 12 to 72 bytes, and signing links last 30 days with reminders on day 3 and day 7 (recommended default).
- **PR-59** A new starter signs the agreement and handbook, those 18 or over are also offered the working time opt-out and alcohol authorisation, under 18s give guardian details, and refusing the opt-out blocks nothing (recommended default).
- **PR-60** Missing or expired right to work blocks rostering and clock-in for new starters from 13 December 2026, or for everyone once an owner switches that on, with warnings at 60, 30, 7 and 0 days before expiry (recommended default).
- **PR-61** Time actually worked by a blocked person can still be added by an owner and paid (needs the accountant).
- **PR-62** One leaver command refuses only while the person is clocked in or has a shift needing cover, and puts everything else right itself and records it (already decided by Peter, 3 November 2026).
- **PR-63** A former employee is rehired on the same record, as a new employment spell with fresh onboarding, right to work check and agreement, and earlier continuous employment recorded (recommended default).
- **PR-64** An employee record is never deleted once the person has started; a record still onboarding with no time, pay, signed document or training history, which never took effect, may be removed by the audited command `people.removeUnstarted` (DB-9) (recommended default).

### Recruitment

- **PR-65** A rejected, withdrawn or duplicate application can be reopened with a reason, while a hired one cannot (recommended default).
- **PR-66** Applying needs privacy consent, a passed bot check and a rate limit, and if the bot check cannot run the form refuses and shows another way to get in touch (recommended default).
- **PR-67** Interview and trial slots start on quarter hours and last one hour, a candidate may move once, staff may move any number of times, and booking links last 14 days (recommended default).
- **PR-68** AI scoring is advice only, every unscored application stays in the queue until scored or marked failed, and AI never changes a candidate's state to rejected, offered or hired (recommended default).
- **PR-69** Applicant details and files are removed 12 months after the latest application, as the website privacy notice states, after an owner has approved one preview of the first run (recommended default).
- **PR-70** Erasing a candidate on request is owner only and removes their details and files while keeping anonymous counts (recommended default).
- **PR-71** Hiring checks all people, including former staff, and offers rehire instead of failing (recommended default).

### Training, checklists, maintenance and general

- **PR-72** A training check passes with no critical question wrong and no more wrong answers than allowed, four questions with one wrong by default, three failed tries lock a section, and the starter, prerequisite, redo and return windows are 14 days (recommended default).
- **PR-73** Completing, skipping or undoing a checklist task needs a personal login or the person's PIN, and undo is allowed for 15 minutes but never for an out of range reading (recommended default).
- **PR-74** Checklist scores give 10 on time and 5 late, are hidden under 30 tasks, and show green from 9.6 and amber from 7.6, all editable on the rules screen (recommended default).
- **PR-75** Reliability facts are kept and shown with who caused them, and the single combined score is switched off until an owner turns it on and says what it is for (recommended default).
- **PR-76** Any current staff member can report a fault with a photo, managers progress it, and only owners see costs (recommended default).
- **PR-77** A maintenance item can move between any open states, done and cancelled can be reopened with a reason, and it is overdue when open past its target date (recommended default).
- **PR-78** Every named contact and device account is a setting, and this module defines no alert mailbox of its own: it uses the addresses on the one alerts screen (PL-13) (recommended default).
- **PR-79** A scheduled job puts right whatever it safely can, records it, and refuses only what needs a person (already decided by Peter, 3 November 2026).
- **PR-80** Checklist history is kept for 24 months and holiday and holiday pay records for six years, while other employee, health and time record periods are set on the rules screen and nothing is removed until set; a clock-in or time record entered in error is voided with a reason and stays in the history, and is never removed (recommended default).

## 5. States and life cycle

### Employment

| State | Moves to | Notes |
| --- | --- | --- |
| Onboarding | Active, or removed if it never took effect (PR-64) | Cannot be rostered past right to work rules |
| Active | Leaving | Through the leaver command only |
| Leaving | Active (leaver cancelled), Former | Last working day set; nightly job finishes it |
| Former | Onboarding (rehire) | Login, roles, till access and templates removed |

Each period of work is one employment spell. The person record stays for life.

### Candidate application

States: new, AI screened, shortlisted, interview invited, interview scheduled, interviewed, trial offered, trial scheduled, trial completed, offered, hired, on hold, talent pool, rejected, withdrawn, declined duplicate.

The allowed moves are those in `services/recruitment.ts` today, plus reopen from rejected, withdrawn or declined duplicate to the state held before (PR-65). The list of moves exists once, in the database, and the screen reads it.

Appointment: scheduled, completed, no show, cancelled, rescheduled. Slot: open, booked, cancelled. Posting: draft, open, closed, archived.

### Shift

A shift has a plan state and an offer state.

- Plan state: draft, published, cancelled.
- Offer state: open (no one assigned), offered, accepted, auto accepted, declined, change proposed, swap requested.
- "Worked", "late" and "no show" are read from sessions and absences, never stored on the shift.
- Change proposed returns to accepted on the old or new terms. Silence keeps the old terms.
- Declined creates an open shift. Swap requested returns to accepted if refused.

### Leave

Requested, then approved or declined. Requested or approved can be cancelled. Editing approved dates returns it to requested unless a manager makes the edit. Sickness is an absence, not a leave request.

### Time session

Open, closed (unchecked), checked, voided (entered in error, with a reason; kept in the history). A correction after checking returns it to unchecked unless a manager makes and checks it in one step.

### Pay run

| State | Moves to | Rule |
| --- | --- | --- |
| Open | Approved | PR-14 |
| Approved | Open | Any input change (PR-15) |
| Approved | Sending | Send command |
| Sending | Sent, or back to Approved | Failure shows an error and alerts; nothing is marked sent |
| Sent | none | Frozen (PR-16) |

The database refuses any update or delete of a sent run or its lines. The exact file and email sent are stored with it.

## 6. Data

Money is whole pence, times carry a time zone, states are fixed lists. Every table also has created and updated stamps. Changes are recorded in the shared audit log.

| New table | Purpose | Key columns | Folds in |
| --- | --- | --- | --- |
| `people` | One row per person, for life | name, date of birth, email, phone, login id, state | `employees` identity fields |
| `employment_spells` | Each period of work | person, start, end, continuous from, leaver reason | start and end dates, separation fields |
| `person_contacts` | Emergency and guardian contacts | person, type, name, phone | `employee_emergency_contacts`, guardian details |
| `person_financial` | Bank and National Insurance, tightly restricted | person, encrypted fields | `employee_financial_details` |
| `person_health` | Health answers, tightly restricted | person, answers, older answers (read only) | `employee_health_records` |
| `person_notes`, `person_files` | Notes and attachments | person, text or storage path | `employee_notes`, `employee_attachments` |
| `right_to_work_checks` | One history for candidate and employee | person or candidate, method, checked, expires, evidence | `employee_right_to_work`, candidate status, notices |
| `onboarding_invites` | Invite and progress | person, token hash, expires, step answers | invite tokens, onboarding responses, onboarding checklist |
| `clock_pins` | PIN and lockout | person, hash, wrong count, locked until | `employees.timeclock_pin_hash`, `till_staff_access` |
| `departments`, `department_budgets` | Teams and budgets | name, year, pence | same names |
| `pay_profiles` | How each person is paid | person, pay type, holiday method, from date | `employee_pay_settings` |
| `pay_rates` | Personal and age band rates | person or band, pence, from date | rate overrides, age bands, band rates |
| `shift_templates` | Repeating shifts | department, day, times, person | `rota_shift_templates` |
| `shifts` | The working plan | date, times, break, department, person, premium, plan state, offer state | `rota_weeks`, `rota_shifts` |
| `shift_versions` | What was published and offered | shift, version, snapshot, published at, respond by | `rota_published_shifts`, `rota_email_log` offer data |
| `shift_requests` | Open shift, swap and response history | shift, person, kind, decision, reason | open shift requests, shift rejections |
| `absences` | Could not work, by date | person, shift, reason, recorded by | `sick` rows |
| `leave_requests` | Holiday and unavailable | person, type, dates, state, leave year | `leave_requests`, `leave_days` (now worked out), `leave_types` |
| `leave_balance_entries` | Accrued and taken hours or days | person, pay run or request, amount | new |
| `time_sessions` | Clock records | person, in, out, business date, shift, source, checked, pay decision, premium | `timeclock_sessions`, reconciliation notes |
| `pay_periods` | Period dates | month, start, end, pay day | `payroll_periods` |
| `pay_runs` | One per period | state, approved, sent, file, email message id | `payroll_month_approvals`, payroll send log |
| `pay_lines` | Frozen lines and adjustments | run, person, date, hours, rate, pence, holiday pence, kind, source ids | snapshot rows |
| `reliability_events` | Facts only | person, kind, caused by, shift or leave | `employee_reliability_events` |
| `job_postings`, `candidates`, `applications`, `application_events` | Recruitment core | as today | `recruitment_*` of the same meaning |
| `interview_slots`, `appointments`, `scorecards`, `candidate_notes`, `ai_runs` | Interviews and screening | as today | matching `recruitment_*` |
| `courses`, `course_versions`, `training_assignments`, `training_attempts`, `training_events` | Training | as today | `training_*`; profiles fold into `people` |
| `checklists`, `task_templates`, `task_instances`, `spot_checks`, `checklist_todos`, `generation_runs` | Checklists | as today, completed by person and proof | `checklist_*`; settings move to the settings store |
| `maintenance_areas`, `maintenance_items`, `maintenance_updates`, `maintenance_photos` | Maintenance | area, state, priority, responsibility, target date, costs | notes and item history become updates |

Held elsewhere: signing documents (shared signing service), message templates and send history (Messaging, taking `recruitment_email_templates`, `recruitment_communications`, `checklist_email_outbox`, `leave_reminder_log`, `training_reminders`, `rota_email_log`), job runs (scheduler), settings (settings store), files (`files`), signed links (`guest_links`).

## 7. Commands and screens

Owners may run everything. "Manager" and "Staff" are defaults. "Public" needs a valid link or PIN where shown.

| Command | Default |
| --- | --- |
| `recruitment.apply`, `recruitment.bookAppointment`, `recruitment.moveAppointment`, `recruitment.cancelAppointment` | Public |
| `recruitment.savePosting`, `recruitment.addCandidate`, `recruitment.moveApplication`, `recruitment.reopen`, `recruitment.saveSlots`, `recruitment.scorecard`, `recruitment.scoreWithAi`, `recruitment.sendMessage` | Manager |
| `recruitment.hire` | Manager |
| `recruitment.erase` | Owner |
| `people.invite`, `people.resendInvite`, `people.updateRecord`, `people.addNote`, `people.addFile`, `people.recordRightToWork` | Manager |
| `people.completeOnboarding` | Public (invite link) or Manager |
| `people.viewFinancialOrHealth`, `people.export`, `people.removeUnstarted`, `people.setPayProfile`, `people.setRate` | Owner |
| `people.startLeaving`, `people.cancelLeaving`, `people.rehire` | Owner |
| `people.updateOwnDetails`, `people.setOwnPin` | Staff |
| `people.unlockPin`, `people.resetPin` | Manager |
| `rota.saveShift`, `rota.moveShift`, `rota.cancelShift`, `rota.saveTemplate`, `rota.applyTemplate`, `rota.publishWeek`, `rota.recordAbsence`, `rota.decideRequest` | Manager |
| `rota.overrideYoungWorkerLimit` | Owner |
| `rota.respondToShift`, `rota.requestOpenShift`, `rota.offerMyShift` | Staff (own) |
| `leave.request`, `leave.cancelOwn` | Staff (own) |
| `leave.record`, `leave.approve`, `leave.decline`, `leave.editDates`, `leave.cancel` | Manager |
| `time.clockIn`, `time.clockOut` | Staff (PIN), till key |
| `time.addSession`, `time.correctSession`, `time.checkSession`, `time.voidSession` | Manager |
| `time.payOutsideRota` | Owner |
| `payroll.approve`, `payroll.send`, `payroll.addAdjustment`, `payroll.excludeLine`, `payroll.setPeriodDates`, `payroll.recordAccountantConfirmation` | Owner |
| `training.saveCourse`, `training.assign`, `training.waive`, `training.unlock` | Manager |
| `training.answer`, `training.confirm` | Staff (own) |
| `checklists.complete`, `checklists.skip`, `checklists.undo` | Staff (PIN or login) |
| `checklists.saveSetup`, `checklists.recordSpotCheck`, `checklists.saveTodo` | Manager |
| `maintenance.report`, `maintenance.addPhoto` | Staff |
| `maintenance.update`, `maintenance.move`, `maintenance.saveArea` | Manager |
| `maintenance.setCost`, `maintenance.viewCosts` | Owner |

A time session is never deleted: one entered in error is voided with a reason and stays in the history. A session inside a sent run cannot be voided and is corrected by an adjustment.

### Screens

- **Staff list and person page**: tabs for details, employment, right to work, pay, documents, training, notes and history. Birthdays and training matrix.
- **Rota**: week grid, templates, publish preview, requests and swaps queue, dashboard with wage cost (holiday pay included), hours report and PDF.
- **Leave**: calendar, approvals and balances.
- **Time clock**: today, unchecked sessions and history.
- **Payroll**: one run per month with blockers listed and linked, lines, holiday pay, adjustments, preview of exactly what the accountant gets, send history.
- **Recruitment**: separate pages for postings, pipeline, candidate, slots and settings, replacing the single large dashboard.
- **Training**: courses, assignments, progress.
- **Checklists**: today, manage, to-dos, spot checks, insights.
- **Maintenance**: list, item, areas.
- **Staff portal**: shifts with respond-by dates, open shifts and offers, pay estimate split into pay and holiday pay, holiday with balance, documents, training, report a fault, calendar feed.
- **Kiosk** (public): pick a name, enter PIN, clock in or out; shows lockout plainly; says so if it cannot save and tells the person to see the manager.
- **Public recruitment pages**: apply (called by the website through the versioned API) and the private booking link page.
- **Onboarding pages**: the emailed link, step by step, saving as it goes.

## 8. Messages and scheduled jobs

All messages are declared here and sent by the Messaging module. A failed send is visible on the record that asked for it.

| Message | To |
| --- | --- |
| Invite, invite reminders, onboarding complete | New starter, managers |
| Annual handbook (signing requests and reminders belong to the signing service, PH) | Staff |
| Rota published, weekly rota, offers, changes, respond-by reminders | Staff |
| Unfilled and declined shifts, swap requests | Managers |
| Leave submitted and decided | Staff, managers |
| Clock exceptions and PIN lockout | Managers |
| Pay run (spreadsheet and summary), high earnings warning | Accountant (copy to sender), owners and manager mailbox |
| Right to work list and expiry warnings, birthdays | Managers |
| Application received, invitation, booking, reminder, change, outcome | Candidate |
| Training assigned and reminders | Staff, managers |
| Checklist exceptions | Managers |

Times are UK clock times. Every run is recorded and watched by the shared scheduler.

| Job | When | Does |
| --- | --- | --- |
| Invite reminders | Daily 09:00 | PR-58 (signing reminders are run by the signing service, PH) |
| Leavers | Daily 06:00 | Finishes due leavers (PR-62) |
| Pay periods | Daily 06:15 | Creates periods ahead |
| Trading day close | Daily at the trading day start (FN-63) | Closes open sessions (PR-54) |
| Shift acceptance | Every 15 minutes | Applies respond-by times, sends warnings |
| Unfilled shifts | Daily 08:00 | Alerts |
| Weekly rota | Sunday 21:00 | Emails staff |
| Right to work, documents, training, birthdays | Daily 09:00 | Warnings and reminders |
| Recruitment reminders, calendar retry, AI queue | Hourly, every 30 minutes, every 30 minutes | As named |
| Retention | Nightly | PR-69 and PR-80 |
| Checklist generation | At the trading day start (FN-63) | Creates the day's tasks; safe to repeat |
| Photo clean-up | Nightly | Removes failed uploads |

## 9. Links to other modules

- **Messaging**: all email, SMS and WhatsApp.
- **Signing (private hire chapter, built in wave 0)**: worker agreement, handbook, opt-out, alcohol authorisation, keyholder agreement. This module holds only the link and the outcome.
- **Settings store**: rates of minimum wage, contacts, lockout, thresholds, retention, scoring and holiday method wording. Alert addresses and phone numbers are on the one alerts screen (PL-13).
- **Scheduler**: the jobs above.
- **Till**: versioned API for staff list, PIN hashes, first PIN, clock in and out, who is in. A repeated clock request with the same key does nothing twice. Offline clock-ins arrive later, unchecked, with the time they really happened. The till applies the same lockout offline and reports failed tries.
- **Finance**: reads wage cost, including holiday pay, and pay run totals from the pay engine. It never recalculates.
- **Sales targets**: the rota dashboard reads targets and takings from their owning module. From wave 1 until wave 2 the old rota screens get them from the new app through an interim read-only feed, refreshed at least hourly (SW-21).
- **Events and bookings**: the rota and checklists read opening hours and events; they hold no copy of their own. Until wave 3 they come from the old app through an interim read-only feed, refreshed at least hourly (SW-21).
- **Website**: job list and application through the API.
- **Google Calendar, calendar feed, OpenAI, Turnstile**: integrations behind the module's commands.
- **Access**: state changes add or remove roles and logins through the access module.

## 10. Moving the history across

All history moves. Each table gets a row count and, for hours and money, a total check that must match before switch-over.

### Mapping and dirty data

- `Onboarding`, `Active`, `Started Separation`, `Former` map to the four employment states, with one spell built from each person's dates. Missing dates are listed for an owner to fill.
- Published and live shifts that differ: the published copy becomes what staff saw, the live copy becomes an unpublished draft.
- Zero length `sick` rows become absences. Their department, always `bar` today, is marked unknown.
- `pending`, `accepted`, `rejected`, `auto_accepted` map to offered, accepted, declined and auto accepted. No response is re-timed on import.
- All three spellings of each payroll flag map to one value.
- Each old approval with a sent stamp becomes a sent run, copied exactly from its snapshot and never recalculated. Holiday pay is left blank where the old run did not hold it.
- A month whose approval was deleted after sending is rebuilt from the send log, marked "sent, figures not held". No figures are invented.
- Approvals not yet sent are not moved; that run starts open.
- Leave rows are rebuilt from requests; day rows that disagree are listed for review. Opening accrued hours balances are worked out from the year's sessions and marked as opening figures (needs the accountant, see PR-25).
- Older health answers are kept read only. Candidate right to work statuses with no evidence become notes, not checks.
- Candidates already anonymised stay anonymised.
- Duplicate people by email or phone are listed and merged by an owner before import.
- Files are copied and checked by checksum. Signed documents are never regenerated.

### Retention

Recruitment: 12 months from the latest application (PR-69). Holiday pay records: six years. Checklists: 24 months. Health and other employee records: the period on the rules screen, with nothing removed until it is set. Nothing is removed during the move itself.

### Switch-over

- This is wave 2 (overview section 9): people, rota, leave, clock, payroll, training, recruitment, checklists and maintenance all switch on one quiet weekday morning at the start of a pay period (SW-15), with the till's clock-in and staff look-up calls and the public recruitment pages (SW-17).
- The switch comes after the previous run is sent, never in December (SW-16). Sign-in accounts and roles already moved in wave 0.
- The last pay run before wave 2 is produced and sent by the old app. The new app works out the same period in shadow from copied data, and the two are compared like for like, person by person: pay for hours worked must agree to the penny, and holiday pay and any other deliberate change in the calculation are listed separately and approved by an owner and the accountant (overview SW-22). Wave 2 goes ahead only when both are done. The first pay run after the switch is produced by the new app alone (SW-22).
- The whole open period moves, every session from its start date, and is paid only from the new system. The old app becomes read only for these modules.
- Nobody should be clocked in at the moment of switch; any open session moves as open.
- The till's saved offline clock-ins are sent and counted before and after.
- Logins moved in wave 0 with the same ids and passwords (SW-8). PIN hashes move as they are. Anyone without one sets it before switch day.
- Invite, booking, signing and calendar feed links already sent keep working.
- Google Calendar event ids move, so no duplicate events appear.
- Leavers, pending leave, shift offers, swap and open shift requests move in their current state with their original deadlines.

## 11. Retired

- The four rate calculations, three shift matching rules and two sets of acceptance logic.
- `markShiftSick`, `markEmployeeCouldntWork` and the "revoke access" route to Former.
- `rota_published_shifts`, `leave_days`, `payroll_month_approvals`, `reconciliation_notes`, `employee_onboarding_checklist`.
- The candidate right to work status.
- The second calendar feed.
- The old emailed approval link.
- The old permission and settings code.
- Flags `RECRUITMENT_RETENTION_APPLY` and `RECRUITMENT_RETENTION_MONTHS`, and mailbox variables `MANAGER_EMAIL`, `CHECKLIST_MANAGER_EMAIL` and `ROTA_MANAGER_EMAIL`.
- Typed-in mailboxes, device accounts, personal names, the £833 figure and the right to work start mailbox.
- `lib/hiring/`, `lib/checklists/spot-draw.ts` and the missing-column fallbacks.
- The single recruitment dashboard and the single rota actions file.

## 12. Acceptance checks

### Pay

1. For the same person and period, the portal, payroll screen, spreadsheet, email, wage dashboard and Finance show the same pay, holiday pay and total.
2. A rolled-up person with £100.00 of work pay shows £12.07 holiday pay and £112.07 total.
3. A clause 8.3 person has no holiday pay added.
4. A rate override dated after a shift does not change that shift.
5. A session trimmed by more than one minute blocks approval until it has a decision.
6. Approval is refused for an open session, an unchecked clock-in, an unexplained missed shift, or a period not yet ended.
7. Changing a shift, rate or session after approval and before sending returns the run to open.
8. After a run is sent, a clock correction, rate change, shift deletion or direct database update leaves every line and the stored file unchanged, and the correction appears as an adjustment in the next run.
9. A failed send leaves the run approved, shows an error and raises an alert.
10. Pressing send twice sends one email.
11. The first run cannot be sent without the recorded accountant confirmation.
12. A rolled-up person working 100 hours in a period gains 12 leave hours.

### Kiosk and clock

13. After the set number of wrong PINs, the right PIN is refused at the kiosk and the app until the lock ends or a manager unlocks it, and managers are told.
14. The kiosk cannot be opened to the public while either lockout setting is blank.
15. Each person sets their own PIN (PR-48), and a wrong PIN is refused at the kiosk, the till and the app.
16. A clock-in at 00:30 belongs to the previous trading day and links to a late shift within two hours.
17. A till clock-in saved while the app was down arrives once, with its real time, unchecked.
18. Clock and pay tests pass across both clock changes, under UK time and UTC.

### Rota, leave, people

19. Editing a confirmed shift leaves the old terms in place until the person agrees.
20. A shift offered three days ahead shows a 48 hour respond-by time and is not accepted before it.
21. Publishing a rota that breaks an under 18 limit is refused.
22. Opening an emailed approval link changes nothing until the button is pressed.
23. A leaver with future leave and pending requests is completed by the nightly job; one still clocked in is refused and reported.
24. Rehiring a former person keeps their history and requires a new right to work check and agreement.
25. A blocked right to work stops rostering and clock-in.
26. A staff login cannot read another person's pay, bank, health or settings.

### Recruitment, checklists, maintenance

27. With the bot check unavailable, the public form shows an error and saves nothing, and an alert is raised.
28. A failure saving an application shows the applicant an error and another way to get in touch.
29. A rejected application reopened with a reason returns to its earlier state.
30. The retention preview lists what would be removed and removes nothing until approved.
31. A checklist task cannot be completed in another person's name without their PIN.
32. A staff member can report a fault and cannot see its cost.
33. Running any scheduled job twice creates no duplicate task, message or record.
