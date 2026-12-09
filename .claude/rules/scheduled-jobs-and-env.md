---
paths:
  - "vercel.json"
  - "src/app/api/cron/**"
  - "src/app/api/jobs/**"
  - "src/lib/cron-auth.ts"
  - "src/lib/cron/**"
  - "src/lib/background-jobs.ts"
  - "src/lib/env.ts"
  - ".env.example"
---

# Scheduled jobs and environment variables

`vercel.json` is the source of truth for crons; do not trust any list in docs. Every cron route authenticates through `src/lib/cron-auth.ts` (`Authorization: Bearer CRON_SECRET`; `CRON_SECRET` is mandatory in production). Deferred work goes through the job queue (`src/lib/background-jobs.ts`, drained by `/api/jobs/process`). Writes made by webhooks and crons are attributed to `SYSTEM_USER_ID` (nil UUID by default). Cron failures email `CRON_ALERT_EMAIL` when it is set.

`.env.example` documents 98 names, grouped and commented; read it before adding anything. Required at boot (`src/lib/env.ts`): `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_APP_URL`, `CRON_SECRET`. Everything else is optional at boot but required for its feature. About 50 further names are read in code but missing from `.env.example` (token secrets, WhatsApp, per-feature OpenAI models, script limits); the list is in `docs/agent-reference.md`. Token secrets fall back to other secrets when unset (`PRIVATE_BOOKING_TOKEN_SECRET` to `CRON_SECRET`; `CALENDAR_TOKEN_SECRET` and `OPEN_SHIFT_REQUEST_TOKEN_SECRET` to the service role key), so rotating those invalidates issued tokens.
