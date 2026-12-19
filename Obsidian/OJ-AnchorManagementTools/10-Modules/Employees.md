---
title: Employees
aliases:
  - Employee Management
  - Staff Records
tags:
  - type/reference
  - module/employees
  - status/active
module: employees
route: /employees
created: 2026-03-14
updated: 2026-12-19
---

← [[Modules MOC]]

# Employees

Full employee lifecycle management for The Anchor. Covers onboarding through separation, personal details, financial records, health information, right-to-work compliance, and document storage.

---

## Routes

| Route | Purpose |
|---|---|
| `/employees` | Roster with status filter and search. **Add employee** asks how: invite them by email (they start as Onboarding) or enter the details yourself (they start as Active). Onboarding rows show when the invite was sent and when it expires, with Resend Invite. |
| `/employees/new` | Enter a new employee's details yourself (always Active). One save creates the employee with contacts, right to work and checklist ticks; leaving with unsaved changes asks first. |
| `/employees/[id]` | Profile. Tabs (Details, Financial, Health, Emergency Contacts, Right to Work, Onboarding Checklist, Signing, Training, Pay, Holidays, Till, Reliability) live on the one page; the open tab is kept in `?tab=`. Notes and Documents sit under the tabs. |
| `/employees/[id]/edit` | Edit personal, financial and health details. Saves return to the matching profile tab. Right to work is edited on the profile's own tab. Not available for Former records. |
| `/employees/birthdays` | Birthdays by month |
| `/employees/reliability` | Reliability leaderboard |
| `/employees/policies` | Policies staff have confirmed |
| `/employees/training` | Staff training and courses |

There are no separate `/financial`, `/health`, `/right-to-work` or `/attachments` routes: those are tabs and cards on the profile.

---

## Permissions

| Permission | Description |
|---|---|
| `employees.view` | View employee profiles and list |
| `employees.create` | Add new employees |
| `employees.edit` | Update employee records |
| `employees.delete` | Remove employee records |
| `employees.export` | Export employee data |

> [!WARNING]
> Financial details (bank account, NI number, payee name) are stored in a **separate restricted table** (`employee_financial_details`). Access requires `employees.edit` at minimum and should be further restricted by role. Never expose these fields in general list views.

---

## Employee Status Lifecycle

```
Onboarding → Active → Started Separation → Former
```

| Status (stored value) | Shown as | Description |
|---|---|---|
| **Onboarding** | Onboarding | Invited by email, has not finished their own profile yet |
| **Active** | Active | Currently employed (also where someone entered by hand starts) |
| **Started Separation** | On Notice | Leaving; last working day recorded |
| **Former** | Former | No longer employed; record kept and **read-only** (notes can still be added) |

> [!NOTE]
> An **Onboarding** record (an invite that was never taken up) can be deleted from its profile. Anyone who has worked here leaves through the separation flow instead and is kept as Former for compliance and audit.

---

## Key Features

### Personal Details
- Full name, date of birth, address
- Contact details (phone, personal email)
- Birthday tracking for team notifications

### Financial Details
- Bank account number and sort code
- National Insurance (NI) number
- Payee name for payroll

### Health Records
- Medical history relevant to work
- Disabilities and adjustments required
- Allergies (including food allergies relevant to the kitchen)

### Emergency Contact
- Next-of-kin name and relationship
- Emergency phone number

### Right to Work
- Document type (visa, passport, BRP, etc.)
- Verification date
- Expiry date with **automated alerts** before lapse

> [!DANGER]
> Right-to-work documents must be re-verified before expiry. The system surfaces alerts, but a manager must act on them. Allowing a right-to-work document to lapse is a legal liability.

### Attachments
- Certificates (food hygiene, first aid, etc.)
- Training completion documents
- Signed employment agreements
- DBS check records

### Internal Notes
- Free-text notes per employee
- Author and timestamp recorded on each note
- Not visible to the employee

### Export
- Export employee data for payroll, HR, or compliance purposes
- Controlled by `employees.export` permission

---

## Database Tables

| Table | Purpose |
|---|---|
| `employees` | Core profile: name, DOB, contact, status |
| `employee_financial_details` | Bank account, NI number, payee name (restricted) |
| `employee_health_record` | Medical history, disabilities, allergies |
| `employee_emergency_contact` | Next-of-kin details |
| `employee_right_to_work` | Document type, verification, expiry |
| `employee_attachment` | File references for uploaded documents |
| `employee_note` | Internal notes with author and timestamp |

---

## Code References

| File | Purpose |
|---|---|
| `src/types/database.ts` | TypeScript type definitions for all employee tables |
| `src/services/employees.ts` | Full lifecycle management service |

---

## Related

- [[Modules MOC]]
- [[Employee Model]]
- [[Employee Lifecycle]]
- [[Rota]]
- [[Payroll]]
