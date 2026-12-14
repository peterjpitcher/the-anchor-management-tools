# Documentation Index

Use this index to find the canonical documentation for The Anchor Management Tools. Each guide is actively maintained and reflects the current state of the codebase.

## Core Reference
- **[Development Standards](./standards/README.md)** – **START HERE.** The single source of truth for UI, DB, and Code standards.
- [Architecture](./ARCHITECTURE.md) – overall system design, data flow, and technology stack.
- [Features](./FEATURES.md) – functional overview of every major module.
- [Security](./SECURITY.md) – RBAC, auth hardening, compliance, and operational safeguards.

## Plans & Proposals
- [Hiring workflow requirements](./plans/hiring-workflow.md) – jobs, candidates, and hiring workflow requirements with discovery notes.
- [OJ Projects PRD](./plans/oj-projects.md) – client projects, time/mileage tracking, and automated monthly invoicing.

## Audits & Reports
- [Full application review blueprint](./audits/full-application-review-blueprint.md) – exhaustive review checklist and historical review evidence.
- [Agent handoff 2026-02-14](./reports/agent-handoff-2026-02-14.md) – historical hardening review handoff.
- [Table bookings phase 1 discovery](./reports/table-bookings-phase1-discovery.md) – table-bookings discovery report.
- [Main menu items](./reports/main-menu-items.md) – generated active menu item copy.

## Playbooks
Playbooks live in Peter's second brain, in the `Playbooks` folder of the vault (moved 14 December 2026). Find one with `brain.py find --as claude playbook <words>`, then `brain.py show`. The files below are pointers only.
- [Event to-dos](./playbooks/event-to-dos.md): "Event to-dos playbook (The Anchor)" in the brain.
- [Menu item changes](./playbooks/menu-item-changes.md): "Menu item changes playbook (The Anchor)" in the brain.

## Development Workflow
- [Contributing](./CONTRIBUTING.md) – project structure, coding standards, branch strategy, and PR expectations.
- [Testing](./TESTING.md) – current automated test status, manual smoke checks, and how to add new coverage.

## Operations & Support
- [Friday manager report](./manager-weekly-report.md): the weekly insights email, its schedule, the cutover from the old report, the preview and preflight scripts, and delivery recovery.
- [Deployment](./DEPLOYMENT.md) – environment configuration, release workflow, and monitoring checklist.
- [Troubleshooting](./TROUBLESHOOTING.md) – quick diagnostics for auth, database, SMS, and build issues.
- **Setup guides** (`/setup/`):
  - [GitHub secrets](./setup/GITHUB_SECRETS_SETUP.md)
- **Operational guides** (`/guides/`):
  - [Monitoring setup](./guides/monitoring-setup.md)
- [Rate limiting](./guides/rate-limiting-implementation.md)

## API Documentation
- [API overview](./guides/api/API_README.md) – authentication, rate limits, and key endpoints.
- [OpenAPI specification](./guides/api/openapi.yaml) – import into Swagger/Postman for detailed schemas.
