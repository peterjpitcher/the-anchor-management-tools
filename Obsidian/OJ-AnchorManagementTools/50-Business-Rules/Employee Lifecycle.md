---
title: Employee Lifecycle
aliases:
  - employee status
  - onboarding process
  - offboarding process
tags:
  - type/reference
  - section/business-rules
  - status/active
created: 2026-03-14
updated: 2026-12-19
---

← [[Business Rules MOC]]

# Employee Lifecycle

Employees at The Anchor progress through four statuses from hire to departure. This note covers what each status means, the steps involved at each transition, and the compliance requirements that must be met.

## Status Overview

| Status | Meaning | Typical Triggers |
|---|---|---|
| `Onboarding` | Invited, filling in their own profile | Add employee → Invite them to fill in their details |
| `Active` | Currently employed | They finish onboarding, or a manager enters their details directly (Add employee → Enter details myself) |
| `Started Separation` (shown as "On Notice") | Leaving, last working day set | Begin Separation on the profile |
| `Former` | No longer employed | Mark as Former from the last working day (done automatically the day after) |

## Lifecycle Diagram

```
Onboarding → Active → Started Separation → Former
```

## Onboarding Process

There are two ways in, both from **Add employee** on the roster:

- **Invite them to fill in their details**: the record is created as `Onboarding` and they get an email link (it expires after 7 days; the roster and profile show when it was sent and when it expires, and Resend Invite sends a fresh one). They become `Active` when they submit their profile.
- **Enter details myself**: the manager fills in the [[Employees]] New Employee page (details, emergency contacts, bank, health, right to work, office checklist) and the record is created as `Active` in one save.

The employment agreement is sent from the Signing tab and ticked on the checklist when signed. An `Onboarding` record whose invite was never taken up can be deleted.

> [!NOTE] Sensitive Data Permissions
> Financial details and health records are stored in separate sub-tables with stricter RBAC than the main employee profile. Not all staff roles can view or edit these fields — see the [[Employee Model]] for the table structure.

## Right-to-Work Expiry

The `expiry_date` on `employee_right_to_work` is actively tracked by the system:

- Staff with expiry dates approaching are flagged in the [[Employees]] UI
- An expired right-to-work is a legal compliance issue — the system displays a prominent warning
- The document must be re-verified and the record updated before expiry

> [!WARNING] Right-to-Work Compliance
> Employing someone whose right-to-work has expired is a criminal offence. The expiry flag must not be dismissed or ignored. Escalate to management immediately.

## Separation Process

When an employee leaves The Anchor:

1. **Begin Separation** on the profile: sets status to `Started Separation` and records the last working day, and decides what happens to shifts after it
2. Process any final payroll via the [[Rota]] payroll module
3. Complete offboarding tasks (return of keys, equipment, etc.)
4. **Mark as Former** from the last working day (the nightly job does it the day after if nobody has); this removes their login and permissions

## Data Retention

> [!WARNING] Worked records are never deleted
> Anyone who has worked here is kept permanently for legal and tax compliance. Their record is marked `Former` and becomes **read-only** in the UI (no Edit, no section edits; notes can still be added). Only an `Onboarding` record, an invite that was never taken up, can be deleted.

This applies to all sub-tables: financial details, health records, right-to-work records, attachments, and notes are all retained alongside the main employee record.

## Related

- [[Business Rules MOC]]
- [[Employee Model]]
- [[Employees]]
- [[Rota]]
