# Discovery: app weight and build time (12 December 2026)

Read-only discovery. Nothing in the app was changed. Code references are to `origin/main` at `b297d3fcf` (Sentry, PR 477). Sentry config and the `fix/sentry-sourcemaps-oom` branch were left alone.

## Decision

Peter, 12 December 2026: recommendation 1 approved; recommendations 2, 3 and 4 approved as one change; no bigger Vercel build machine for now.

## Answer in brief

- The Vercel build is not running away: the median went from 5.8 to 6.4 minutes over five weeks. What has grown fast is the app itself: 1,235 source files in June, 3,066 now; 311 routes in June, 555 now.
- Memory is the real risk. The two peaks are the compile (webpack) and the type-check, one after the other. The 12 December kill was in the compile, pushed over by Sentry source maps (the other session's fix covers that). The type-check is the bigger peak in a normal build: about 6.3 GB in one process on this Mac.
- 85% of the type-check's type definitions come from one package, `googleapis`, of which the app uses only Google Calendar.
- There is almost no dead code to trim. Knip finds one unused file in `src/` and no unused dependencies.
- The longest wait is not Vercel: GitHub CI takes 41 to 55 minutes, and 31 to 42 of those are the two test runs.

## Measurements

### Vercel build time (production, 143 deployments, 10 November to 12 December)

Times are from build start to ready, so they include deploying.

| Week | Builds | Median | Range |
|---|---|---|---|
| w46 (mid Nov) | 42 | 5.8 min | 5.3 to 8.5 |
| w47 | 30 | 5.8 min | 5.5 to 8.5 |
| w48 | 25 | 6.2 min | 5.8 to 9.4 |
| w49 (this week) | 27 | 6.4 min | 5.9 to 9.4 |

Vercel keeps no older production history for this project, so the trend before 10 November is from the code instead:

| Date | Routes (page + route files) | Source files in `src/` | Dependencies |
|---|---|---|---|
| 12 Jun 2026 | 311 | 1,235 | 53 |
| 12 Sep 2026 | 426 | 1,963 | 45 |
| 12 Nov 2026 | 476 | 2,745 | 44 |
| 12 Dec 2026 | 555 | 3,066 | 48 |

Where the time goes in a normal build (`6xjj82clr`, PR 476, 11 December, about 7 minutes):

| Step | Time |
|---|---|
| Clone | 2 s |
| npm install (no cache that time) | 40 s; about 4 s when the cache is restored |
| Compile (webpack) | 119 s |
| Lint and type-check inside `next build` | 116 s |
| Collect page data | 26 s |
| Static pages (159) | 10 s |
| Build traces and finalising | 40 s |
| Create serverless functions | 13 s |
| Deploy outputs | 28 s |
| Save and upload build cache (489 MB) | 24 s |

The 8 to 9 minute builds are not cache misses. Six slow logs checked (`kjfuv592v`, `26i67rn3o`, `9dk16hzba`, `pcoix1fy5`, `n2vs5ipsq`, `6aoprts9b`) all restored the cache; their compile took 2.6 to 3.2 minutes instead of about 2.0. Several were merged minutes apart from another build, so they may have run on a busier machine; that is likely, not proven.

The build cache barely helps the compile: `next.config.mjs:197` sets `config.cache = false` for every production build (added because builds once emitted stale chunk paths). The 489 MB cache mostly saves the 40 s install.

### Build memory

Local build on this Mac, origin/main, no Sentry token (so no source maps and no upload), heap ceiling forced to 8 GB as the build guide says. These figures are indicative only: a high heap ceiling lets Node collect garbage late, the Mac has 14 cores against Vercel's 4, and other sessions were running tests at the same time, so the timings here are noise.

- Compile phase: about 3.7 GB peak.
- Type-check phase: about 6.4 GB peak, almost all in one process (6.3 GB).
- Standalone `tsc --noEmit`: 5.8 GB used, 7,566 files, 3.82 million lines of type definitions plus 771,000 lines of our own TypeScript.

What drives the type-check:

| Package | Lines of type definitions | Files |
|---|---|---|
| `googleapis` | 3,243,763 (85%) | 903 |
| `twilio` | 179,745 | 685 |
| `typescript` (lib) | 64,497 | 83 |
| `@types/node` | 49,932 | 63 |
| everything else | under 30,000 each | |

`googleapis` is imported whole (`import { google } from 'googleapis'`) in six files plus one dynamic import (`src/lib/google-calendar-birthdays.ts:24`), and the only API used is `google.calendar` (10 uses) with `google.auth`. Trial in a scratch copy: swapping it for the calendar-only package `@googleapis/calendar` plus `google-auth-library` gave no type errors and cut `tsc` from 5.8 GB to 4.6 GB, and type definitions from 3.82 million lines to 0.58 million.

Server bundles are already handled: the heavy server libraries (`googleapis`, `exceljs`, `pdfkit`, `puppeteer`, `pdf-lib`, `officeparser` and others) are listed in `serverExternalPackages` (`next.config.mjs:168`), so webpack does not bundle them. `webpackMemoryOptimizations` and the build worker are already on (`next.config.mjs:162`, added 13 September).

### Client bundles (what staff download)

- Public pages load 180 kB of JavaScript (gzipped). Signed-in staff pages mostly load 446 to 614 kB.
- The charting library (`recharts`, about 163 kB gzipped) loads on 229 of 625 page entries, including the error and unauthorised pages, although only 17 files draw a chart. Cause: charts are exported from the design-system barrel (`src/ds/composites/index.ts:19` and `:33`, re-exported by `src/ds/index.ts:14`), and 650 files import from `@/ds`. Checked on `src/app/unauthorized/page.tsx`: it imports only `Button`, `LinkButton` and `PageLoading` from `@/ds`, yet gets the chart chunk.
- Sentry's browser code is now the largest chunk every page loads (about 116 kB gzipped). Not touched here; noted for the Sentry session.

### Dead weight

- Knip with only the app's real entry points (routes, layouts, middleware; tests and scripts not counted as users): 1 unused file, `src/scripts/import-missed-messages.ts` (200 lines), and no unused dependencies.
- Normal knip: 258 unused exports and 167 unused exported types. Tidy-up value only; no build saving worth measuring.
- Duplicate `*Client.tsx` files: none dead. `DashboardClient.tsx` (2) and `InsightsClient.tsx` (3) share names but each is used by its own page.
- `puppeteer` (full package, `package.json:59`) downloads a desktop Chrome on every install, but production uses `@sparticuz/chromium` (`src/lib/pdf-generator.ts:17` and `:18`). Likely adds to install time and the 489 MB cache; not measured on Vercel.

### Turbopack trial

`next build --turbopack` (Next 15.5) failed after 38 seconds with 144 errors, mostly about values and types exported from `'use server'` files (for example `EventMarketingLink` in `src/app/actions/event-marketing-links.ts` and several in `src/app/actions/receipts.ts`). It also peaked at about 7.5 GB before failing, and it ignores the custom webpack settings (`next.config.mjs:197` and `:200`). Not a quick win.

### GitHub CI (for context)

Required checks on `main` (with admins included): `build-and-lint`, `database-contract`, `postgres-harnesses`, `counterpart-check`. CI medians: 40.5 min (October), 41.3 min (November), 43.9 min (December). Latest push to main, step by step: install 1.3 min, lint 0.7, type-check 1.6, test type-check 2.0, tests 22.7, tests under UTC 18.9, build 7.8.

## Recommendations, ranked

| # | Change | Saves | Which peak it lowers | Risk | Effort |
|---|---|---|---|---|---|
| 1 | Turn off lint and type-check inside `next build` (`typescript.ignoreBuildErrors` and `eslint.ignoreDuringBuilds` in `next.config.mjs`). CI already runs both (`.github/workflows/ci.yml:26`, `:29`) and `build-and-lint` is required before anything reaches `main`. | About 2 min per Vercel build (116 s measured); about 1 to 2 min off the CI build step too. | Removes the type-check peak (about 6.3 GB locally) from Vercel entirely. | Low. One gap: `main` does not require branches to be up to date, so two PRs that each pass could combine into a type error; Vercel would deploy it and CI on `main` would then go red. Turning on "require up to date" closes that. Local `npm run build` would also stop catching type errors, so the habit becomes `npx tsc --noEmit` plus the build. | Small: 2 lines plus a guide update. |
| 2 | Replace `googleapis` with `@googleapis/calendar` (7 import sites, all calendar). | 1.2 GB off the type-check (5.8 to 4.6 GB); 195 MB off install; smaller calendar functions. | Type-check in CI and locally. On Vercel only if #1 is not done. | Low to medium: auth classes come from `google-auth-library` instead; the calendar code paths need a test run against a real calendar. | Small to medium. |
| 3 | Take charts off the `@/ds` barrel: import `@/ds/composites/Chart` directly in the 17 chart files, or load the chart with `next/dynamic`. | About 163 kB gzipped off most of those 229 page entries, which never draw a chart; faster first load on phones. Small build effect. | Client side, not build memory. | Low: a guard test can stop charts returning to the barrel. | Small. |
| 4 | Swap `puppeteer` for `puppeteer-core` in dependencies (keep full `puppeteer` as a dev dependency for local PDF work). | Stops a Chrome download on each install; smaller build cache. Size of saving not measured. | Neither (install only). | Low to medium: local PDF generation must still find a browser; check the two browser test scripts. | Small. |
| 5 | Re-enable the webpack build cache on Vercel (remove `config.cache = false` at `next.config.mjs:197`). | Probably 1 min or more off compile on most builds. | Neither directly. | Medium: it was turned off because of stale chunk paths; needs a few preview builds and a watch on errors after release. | Small change, careful rollout. |
| 6 | Speed up CI tests (shard the two runs across parallel jobs, or run the UTC suite only on tests that touch dates). | Could take CI from about 44 min to about 20 min. Public repo, so CI minutes are free. | Neither. | Low to medium. | Medium. Separate piece of work. |
| 7 | Turbopack builds. | Unknown until it builds. | Unknown; peaked higher in the trial. | High: 144 errors to fix first, custom webpack settings to port, runtime untested. | Large. Not now. |
| 8 | Bigger build machine on Vercel (Enhanced Builds). | Headroom, not speed. | Both. | None technically. | Costs money: Peter's decision. |
| 9 | Dead code removal. | Nothing measurable: one unused file. | Neither. | Low. | Small; only as tidy-up. |

Expected combined effect of 1, 2 and 3: Vercel builds about 4 to 4.5 minutes instead of 6 to 7, the biggest memory peak gone from Vercel, and lighter staff pages. Estimates, not measured on Vercel.

## What was not done

- No Vercel memory profile: Vercel does not expose per-phase memory, so the memory figures are from this Mac.
- No bundle analyser: sizes come from the build's own route table and `.next` output.
- Type-check timings with and without `googleapis` are not given because other sessions were loading the Mac.
