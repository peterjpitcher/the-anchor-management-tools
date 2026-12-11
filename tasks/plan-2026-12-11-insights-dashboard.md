# Plan: cashing-up Insights as a business dashboard (11 December 2026)

Page: `/cashing-up/insights` (`src/app/(authenticated)/cashing-up/insights/`), data from `CashingUpService.getInsightsData` (`src/services/cashing-up.service.ts`) via `getInsightsDataAction` (`src/app/actions/cashing-up.ts`).

## What Peter asked for
1. A bar chart comparing each year's total takings.
2. A switch to split those bars into food and drink.
3. MGD (machine) numbers shown against it.
4. Generally make the page a proper "how is the business doing" dashboard.

## Live data (checked 11 December 2026, production)
- Takings (`cashup_sessions.total_counted_amount`, gross, non-voided): every day from 1 Jan 2019 to 10 Dec 2026. Yearly: 2019 221k, 2020 127k, 2021 130k, 2022 221k, 2023 266k, 2024 257k, 2025 241k, 2026 (to 10 Dec) 284k.
- Food/drink/other split, gross (`cashup_sales_breakdowns`): only from 25 Sep 2020. Gross split totals match takings closely (2023: 265.3k split vs 265.5k takings). 2026 food is 57k vs 22k in 2025.
- Till net-of-VAT import (`pnl_sales_imports`, `till_csv`, `Net sales`): also from Sep 2020, about 83% of gross. The current Sales Mix card mixes this net figure with gross breakdowns on days without an import, so it is on a mixed basis. The year chart will use the gross breakdowns only, so the split adds up to takings.
- MGD (`mgd_collections`): collections from Mar 2019. Net take per year: 2019 3.2k (from March), 2020 8.3k, 2021 4.7k, 2022 14.9k, 2023 16.2k, 2024 15.6k, 2025 15.7k, 2026 5.4k (11 collections). Columns: net_take, mgd_amount (duty), vat_on_supplier. Permission is `mgd` view, separate from `cashing_up` view.
- One site only.

## Design
A new "Year on year" section at the top of the page, unaffected by the period picker (which stays for the detail charts below it).

- Bar chart, one bar group per year 2019 to current year.
- Toggle "Total / Food and drink": Total shows one takings bar per year; Food and drink stacks drinks, food, other. Years without a split (2019 and before 25 Sep 2020) show an "unsplit" segment for the remainder so the bar height still equals takings, with a note.
- Toggle "Full year / Same dates each year": the second compares 1 January to today's date in every year, so the current part year is compared fairly. Default: same dates (because the current year is partial). Full-year mode marks the current year as "to date".
- MGD: a second bar beside the takings bar per year (machine net take), own colour, shown only when the user has `mgd` view. Tooltip shows net take and duty. Same date window as the takings.
- KPI tiles above the chart for the selected window: takings this year vs last year (amount and % change), food share of sales vs last year, average daily takings vs last year, MGD net take vs last year.
- A small table under the chart: year, takings, change on previous year, drinks, food, MGD net take. Numbers people can read without hovering.

Rest of the page (period picker driven) stays: monthly trend, sales mix, day of week, payment mix. Light fixes only: monthly trend gets the previous year line the type already allows (`previousYearTakings`) if cheap; stat row kept.

## Build
1. Service: `CashingUpService.getYearlyComparison(supabase, siteId, { sameDatesAs?: 'MM-DD' })` returning per year: takings, drinks, food, other, unsplit, dayCount. Aggregation in SQL would be best: two `rpc`-free reads paged with `fetchAllRows` (about 2,900 sessions and 6,000 breakdown rows) is fine for now. Dates via London date helpers, not `getFullYear()` on server time.
2. MGD yearly: new read in `src/app/actions/mgd.ts` (`getMgdYearly({ sameDatesAs })`), behind `mgd` view, returning net take and duty per year.
3. Action `getYearOnYearAction(mode)` in `cashing-up.ts`: calls both, MGD only if permitted, returns `{ years, mgdVisible }`.
4. UI: `YearOnYearCard` component under `insights/_components/`, using `ComboChart` with `stackId`, `SegmentedControl`/toggle from `@/ds`, tokens only.
5. Tests: service aggregation (same-dates window including 29 Feb, partial split year), action permission (no MGD when no `mgd` view), component render for both toggles. Run under London and UTC.
6. MCP manifest regenerate (new actions). Lint, typecheck, tests, build. PR, preview check, merge, verify live.

No migrations, no data changes, no sends.

## Changes after Fable's review (11 December 2026)
- Default view: full years (current year marked "to date"), toggle for same dates each year. Like-for-like figures go in the KPI tiles.
- Windows end at the last cashed-up date, not today. "Today" is the London date from `getTodayIsoDate` (`src/lib/dateUtils.ts`), compared as MM-DD strings.
- One action returns both modes; the toggle is client-side.
- MGD: machine net take as a line on a right axis, duty in the tooltip only (duty is net take x 20%). Hidden, server-side, without `mgd` view. Caveat: dated by collection, not by play.
- "Unsplit" only for days with no breakdown rows; small split differences go in the tooltip.
- Drop the previous-year line item (nothing computes it).
- Year chart labelled "inc. VAT". The Sales Mix card moves to the same gross basis (it currently mixes net till imports with gross breakdowns), so food share agrees across the page.
- Regenerate the MCP manifest by hand.

## Data checks done after review
- 2026 food growth is steady month by month (2.1k in Jan to 6-8k a month from Aug), not a one-off recategorisation.
- 2026 MGD collections are roughly monthly and complete; the take per collection is lower than 2025, so the drop looks real.
