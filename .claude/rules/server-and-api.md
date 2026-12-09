---
paths:
  - "src/app/actions/**"
  - "src/app/api/**"
  - "src/middleware.ts"
  - "src/services/**"
  - "src/lib/supabase/**"
  - "src/lib/api/**"
  - "src/lib/turnstile.ts"
  - "src/types/rbac.ts"
  - "src/contexts/**"
  - "src/lib/dateUtils.ts"
  - "src/lib/phone/**"
  - "next.config.mjs"
  - "public/**"
---

# Server actions, API routes and public pages

- `src/app/actions/`: one `'use server'` file per domain. Validate with Zod, `checkUserPermission()`, call services, `logAuditEvent()` (`src/app/actions/audit.ts`), `revalidatePath()`. Return `{ success?, error?, data? }`; permission failures throw `Insufficient permissions` or `Unauthorized`, validation failures return `{ error }`.
- Supabase clients: `src/lib/supabase/server.ts` `createClient()` (cookie session, respects RLS) and `src/lib/supabase/admin.ts` `createAdminClient()` (service role). The admin client belongs in server actions, route handlers, crons and services only. The ESLint `no-restricted-imports` guard still names `@/lib/supabase-singleton`, a module that no longer exists, so nothing enforces this today; police it by hand.
- Permissions: `checkUserPermission(module, action, userId?)` in `src/app/actions/rbac.ts`. Module and action names are typed in `src/types/rbac.ts`; roles (`super_admin`, `manager`, `staff`) are database rows. `PermissionContext` (`src/contexts/`) seeds client components; hiding a control in the UI never replaces the server-side check.
- Dates: `src/lib/dateUtils.ts` (London hardcoded). Phones: `formatPhoneForStorage()` and `generatePhoneVariants()` in `src/lib/utils.ts`, delegating to `src/lib/phone/`.
- `/api` is public at the middleware level, so every route handler does its own auth: session, API key (`src/lib/api/auth.ts`, hashed keys in `api_keys` with per-key rate limits), cron bearer, webhook signature, or a signed token. Public endpoints must write with the admin client: the private-booking enquiry endpoint went dead when a route kept using the session client after anon EXECUTE was revoked (commits `80257c0f`, `df47a5ca`).
- Public pages are the `PUBLIC_PATH_PREFIXES` list in `src/middleware.ts` (`/table-booking`, `/parking/guest`, `/timeclock`, `/invoice-portal`, `/recruitment/book`, `/sign`, `/g`, `/r`, `/m`, `/legacy-link` and others). Scope a new public page to its own prefix so the staff pages beside it stay protected.
- Turnstile verification is skipped when `TURNSTILE_SECRET_KEY` is unset outside production and refused in production (BK-129). Never add a Turnstile check to a route the website calls with its API key: the website has already spent the token, and our secret cannot validate its widget. Our own outages must never be reported to the customer as a failed bot check (commit `78553a9d`).
- The CSP in `next.config.mjs` allows only PayPal and Supabase as third parties; a new external script or connection needs a CSP change or it is blocked silently.
- **Production webpack cache is disabled** in `next.config.mjs` because builds intermittently emitted server chunks with stale paths. Do not re-enable it for speed.
- **Assets read from `public/` at runtime** need an `outputFileTracingIncludes` entry in `next.config.mjs` (the recruitment PDFs do this for the logo) or the serverless bundle ships without them.
