# CLAUDE.md, Anchor Management Tools

Project-specific guidance only. Workspace-wide standards (TypeScript, Tailwind, Supabase client patterns, git, testing, quality gates, task tracking) live in `/Users/peterpitcher/Cursor/CLAUDE.md` and `/Users/peterpitcher/Cursor/.claude/rules/`; read those first, they are not repeated here. `AGENTS.md` is a symlink to this file so Codex and Cursor read the same rules. Talk to the user in plain, simple British English and keep replies short.

Reference material (route map, public path list, API surface, cron inventory, env var inventory, RBAC lists, dependency inventory, naming conventions, architecture layers) lives in `docs/agent-reference.md`. The wider docs index is `docs/README.md`.

## What this is

The live staff and admin app for The Anchor (Stanwell Moor) and Orange Jelly at `https://management.orangejelly.co.uk`. Its Supabase database is the sole source of truth for bookings, customers, employees, rota, payroll, invoices, receipts and messaging. Real customers, real SMS, real money: every send, cron and migration touches production. The public website (`/Users/peterpitcher/Cursor/OJ-The-Anchor.pub`) has no database of its own and reads this app's API with an API key.

## Stack: deviations from the workspace default

- Next.js 15 App Router, React 19, TypeScript strict, Tailwind CSS v4 (CSS-first `@theme` in `src/app/globals.css`, no `tailwind.config`), Supabase, Vercel.
- **Vitest**, not Jest (`vitest.config.ts`, jsdom; the zone comes from `TEST_TZ`: `npm test` runs Europe/London, `npm run test:utc` runs UTC). Tests live mostly in the root `tests/` tree, which mirrors `src/`, plus some co-located `__tests__/` folders and `*.test.ts` files.
- Node 20 LTS (`.nvmrc`); `engines` is `>=20 <23`. Run `nvm use` first.
- UI comes from the design-system barrel `@/ds` (`src/ds/`: primitives, composites, shell, icons, tokens, and `compat/` wrappers for legacy components). Navigation is `NAV_GROUPS` in `src/ds/shell/SidebarNav.tsx`.
- Toasts are `react-hot-toast`, not Sonner. Validation is Zod. There is no React Hook Form.
- No `fromDb<T>()` helper: map `snake_case` to `camelCase` by hand in each query transform.
- ESLint flat config: `no-console` is an error (`warn` and `error` allowed); `no-unused-vars`, `no-explicit-any` and `exhaustive-deps` are off, which is not licence to use `any`. `npm run lint` runs with `--max-warnings=0`.

## Commands

```bash
npm run dev             # local server on :3000
npm run lint            # eslint src --max-warnings=0
npx tsc --noEmit        # app code only (tsconfig.json excludes tests/ and *.test.ts); no npm script
npm run typecheck:tests # tests/ plus co-located src/**/*.test.ts (tsconfig.tests.json); CI runs both
npm test                # vitest run (coverage floors: lines 42, branches 34, functions 52)
npm run test:utc        # the same suite under UTC; keep both green
npm run test:coverage
npm run test:pg         # every scripts/testing/*-postgres.py harness on a throwaway local Postgres (PG_BIN, default Homebrew); CI runs it on 15
npm run knip            # unused files and exports
npm run build          # needs a bigger heap and an uncached run: read docs/claude/build-and-deploy.md first
npx supabase db push    # read Database and migrations below first
npx tsx scripts/security/assert-anon-surface.ts   # after any migration adding a table, view or SECURITY DEFINER routine
```

Operational scripts in `scripts/` are dry-run by default; a mutation only happens when the matching `RUN_<NAME>_MUTATION=true` flag is set (helpers in `src/lib/script-mutation-safety.ts` and the `src/lib/*-safety.ts` files). Keep that pattern for any new script.

## Where things live

- `src/app/(authenticated)/` holds the staff pages; the layout calls `supabase.auth.getUser()` and `src/middleware.ts` guards everything outside its `PUBLIC_PATH_PREFIXES` list. Other groups: `(staff-portal)/portal`, `(timeclock)` (public kiosk), `(employee-onboarding)`, `(event-kiosk)`, `(feedback)`, `(dev)/guest-preview`.
- `src/services/`: class-based domain services. `src/lib/`: cross-cutting utilities and integration wrappers (`sms/`, `email/`, `payments/`, `table-bookings/`, `private-bookings/`, `invoices/`, `rota/`, `google-calendar*.ts`, `openai*`).
- `src/app/api/`: webhooks (`webhooks/paypal/*`, `webhooks/twilio`, `webhooks/resend`, `stripe/webhook`), crons (`cron/*`, `jobs/process`), the API the website consumes (`external/*`, `table-bookings`, `event-bookings`, `business-hours`, `menu` and others) and the endpoints behind the public token-gated pages.

## Safety rules

- Drafting and reviewing a migration are separate from applying it. Apply production migrations through the `prod-migrate` skill as part of a change Peter has approved; the approval must include the migration packet.
- **Test against reality.** Do not assume code is correct because it exists; trace the actual logic, and check Supabase logs, Vercel deployment logs and the browser console before diagnosing.
- **`tasks/lessons.md`** holds corrections from the last month or so. Read it at session start; a lesson that has held for a month moves into this file or `docs/standards/` and leaves it.
- Verify the day of the week programmatically before any message that names one; 32 SMS went out on 20 April 2026 saying Thursday for a Friday.
- **Dead duplicate `*Client.tsx` files.** Several sections have a stale copy. Before fixing or testing a component, confirm which file the route's `page.tsx` actually imports; fixes and tests have repeatedly landed on the dead copy.

### Messaging kill switches

SMS safety (`src/lib/sms/`): idempotency claims, global and per-recipient hourly and daily limits, and quiet hours 21:00 to 09:00 London. Kill switches are read at send time and are off unless set to `true`:

- `SUSPEND_ALL_SMS` stops every SMS and WhatsApp message. Email still sends.
- `SUSPEND_EVENT_SMS` stops SMS carrying an event, event booking or table booking id, or a key starting `event_` (plus `table_review_followup`). Private booking SMS and email still send.
- `SUSPEND_ALL_EMAIL` (`src/lib/email/suspension.ts`) stops every email through `sendEmail`: guest, staff, invoices, cron alerts and marketing. It returns `code: 'email_suspended'`. `notifyCustomer` then falls back to SMS, where the hourly limits throttle the surge; the marketing cron holds its queue rather than failing recipients; every other sender sees an ordinary failed send.
- `SUSPEND_ALL_COMMS` stops all three: SMS, WhatsApp and email.

Never bypass these to get a message out. Treat every local run as production-capable: those flags are the only guard between a script and a customer's phone or inbox.

### Agent access (MCP)

**Owner rule: if anything is updated, the MCP server is updated as well.** In the same change:

Never point `MCP_ACTING_USER_ID` at anyone but Peter, and never let the `*` wildcard grant `mcp:full`.

## Domains

`management.orangejelly.co.uk` (the app); `l.the-anchor.pub` and `the-anchor.pub/l/:code` (short links, served by `/api/redirect`); `vip-club.uk` (legacy short-link domain being retired, shows the `/legacy-link` interstitial). Rewrites live in `vercel.json`.

## Read when

Path-scoped rules in `.claude/rules/` load automatically when you work on matching files; they are listed so a human knows they exist.

- `docs/claude/systems-map.md`: read before building anything that stores, edits or reports on data the website or the till also touches, or adding or removing a route, key scope or shared table
- `docs/claude/build-and-deploy.md`: read before running a build ahead of a deploy, or before saying something is live
- `docs/claude/copy-and-domain-rules.md`: read before writing customer-facing copy, renaming a menu, dish or event, or touching private booking contracts, OJ Projects or mileage
- `docs/claude/integrations.md`: read before touching any external service (Twilio, Graph, Resend, PayPal, Stripe, Google, OpenAI, Turnstile, Upstash)
- `docs/claude/gotchas.md`: read before writing a rota or no-show query, serialising provider errors, or reviewing a spec
- `.claude/rules/deposits-and-bookings.md`: group deposits, refunds, Christmas bookings, booking RPC wrappers (table-bookings, bookings code)
- `.claude/rules/signing.md`: the shared signing feature (`src/lib/signing/`, signing actions)
- `.claude/rules/messaging-email-sms.md`: email transport, email fault texts, invoice sender identity, SMS safety (`src/lib/email/`, `src/lib/sms/`)
- `.claude/rules/paypal-payments.md`: the single PayPal webhook and dispatch (`src/lib/paypal*`, webhooks, Stripe)
- `.claude/rules/mcp.md`: keeping the MCP server in step when actions, routes or tables change
- `.claude/rules/database.md`: migrations, anon grants, SECURITY DEFINER, generated types, audit logs (`supabase/`)
- `.claude/rules/server-and-api.md`: server actions, supabase clients, permissions, API auth, public pages, CSP, `next.config.mjs`
- `.claude/rules/ui-styling.md`: design tokens, logos, DS component swaps (`src/ds/`, `src/components/`)
- `.claude/rules/tests.md`: test timezones, component test races, deleting a module (`tests/`)
- `.claude/rules/scheduled-jobs-and-env.md`: crons, the job queue, environment variables (`vercel.json`, `src/app/api/cron/`)
- `.claude/rules/receipts.md`: any `/receipts` work
- `docs/agent-reference.md` and `docs/README.md`: route map, public paths, cron inventory, env inventory, RBAC lists, naming conventions
