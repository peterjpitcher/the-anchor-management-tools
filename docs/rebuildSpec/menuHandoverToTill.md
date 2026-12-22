# Menu handover to the till

Rebuild specification chapter. Decision prefix: MN.

Short names: AMS (the management app), Till (`theAnchor/epos`), Web (`theAnchor/theAnchorPub`), Map (`theAnchor/systems/Systems map.md`). Paths are relative to the repository named. Everything below comes from reading code and documents. No database was queried and nothing was run.

## 1. Purpose

The till becomes the single place where menus, dishes, drinks, ingredients, recipes, allergens, prices, stock, suppliers and GP are edited. The management app loses its menu editor. The website keeps one place to read the menu: the management app's public API, which serves a read only copy that the till publishes.

The work is done when:

- every menu fact has one editor, on the till;
- the website, booking pre-orders, private hire and guest pages read the published copy and hold no list of their own;
- no dish loses or gains an allergen by accident on the way across;
- the old menu history is kept.

## 2. What exists today

### 2.1 Management app

- Screens under `src/app/(authenticated)/menu-management` (overview, dishes, recipes, ingredients) and `settings/menu-target`.
- There is no screen to create or edit menus or categories. They are changed by migrations and scripts (`src/services/menu.ts` only reads them).
- Data: `menu_dishes`, `menu_ingredients`, `menu_ingredient_prices`, `menu_recipes`, `menu_menus`, `menu_categories`, their link tables, and the views `menu_dishes_with_costs` and `menu_ingredients_with_prices`.
- Public reads with scope `read:menu`: `GET /api/menu` (codes `website_food`, `kids`, `sunday_lunch`, `christmas`, `hot_drinks`), `/api/menu/specials`, `/api/menu/dietary/{type}`, `/api/menu/sunday-lunch`.
- Other code that reads menu tables:
  - Christmas prices for guests: `src/app/g/[token]/table-manage/food-data.ts:165-245`. It picks weekday or weekend price by the end of the dish's slug.
  - Event booking sheets list Sunday roast mains: `src/app/api/events/[id]/booking-sheets/route.ts:176-200`.
  - Sunday roast list: `src/lib/table-bookings/sunday-preorder.ts`, with a fallback to the old `sunday_lunch_menu_items` table.
  - Old table booking items point at `menu_dishes`: `src/app/(authenticated)/table-bookings/[id]/page.tsx:87-93`.
- A second menu list: `booking_period_menu_items` holds its own name, price and free text allergens for seasonal pre-orders (`supabase/migrations/20260803000100_seasonal_booking_periods.sql:181-208`). Guests and staff read it.
- Private hire: `catering_packages` has its own name, price per head, description and `dietary_notes`. It has no link to any dish (`supabase/migrations/20251123120000_squashed.sql:1906`).
- The agent bridge exposes the menu actions, including creating, editing and deleting dishes (`src/lib/mcp/generated/actions.json`).
- The main faults are recorded in `tasks/rebuildReview/notesMenu.md`: GP includes VAT, units are not converted, any price change clears the allergen check, one halal ingredient makes a dish halal, and saving a dish blanks its picture.

### 2.2 Till: what it already does

| Already on the till | Where |
|---|---|
| Products, prices in pence, VAT rate per product, sizes, choices, kitchen routing, open prices | `supabase/migrations/0020`, `0130`, `0200`, `0272`; `src/lib/commands/catalogue/` |
| Menus, categories and placements (these are till screens) | `0020`; Products screen |
| The 14 allergens, four dietary flags, a checked tick and date per product | `0020`; `src/lib/allergens.ts` |
| Allergens on ingredients, and a suggestion for a dish from its ingredients | `0280`; `src/lib/domain/recipe-cost.ts` |
| Ingredients as stock items, prep recipes, dish lines (included, removable, choice, upgrade) | `0280`, `0380` |
| Cost per sale, GP on the price without VAT, a target per category, price reviews (including scheduled ones) | `0274`, `0420`; `src/lib/domain/recipe-cost.ts` |
| Stock levels, deliveries, stocktakes, suppliers, purchase orders | `0075`, `0195`, `0262`, `0264` |
| Printed allergen sheet for the bar | `src/lib/domain/allergen-sheet.ts` |
| A read only product and category list for AMS voucher rules | `src/app/api/feed/catalogue/route.ts` |

### 2.3 Till: what it would still have to gain

| Missing | Why it matters |
|---|---|
| A publish step, and any notion of the website | Nothing sends menu data to AMS or the website today |
| Website menus, separate from till screen menus | The till's menus decide which screen a button is on, not what guests read |
| Product description, picture, calories, "new" dates, special flag, dated availability | The website shows all of these; `catalogue_products` has none of them |
| Menu and category descriptions for guests | The website section text comes from them |
| Clearing the checked tick when an ingredient, recipe or dish line changes | Today the tick stays unless the product's own allergen list changes (`product-save.ts`, `verifiedAt`; `item-update.ts` and `recipe-save.ts` do not touch products) |
| Bar and "other" ingredients from AMS | The one-off load takes active kitchen ingredients only, and skips any recipe using another kind (`scripts/ams-import/ingredients.ts`) |
| A link from each AMS dish to a till product | The load matches food by exact name only. The till list was first loaded from the old till's export (`docs/runbook-data.md` section 3) |
| A record of ingredient cost over time, and of selling price over time | It holds the last cost, costs on delivery lines, price review lines and the audit log |
| Dietary claims worked out from ingredients | Product flags are typed by hand |

The till is in rehearsal (Map section 2). The Map records a launch date of 1 January 2027 (Map section 7, entry of 15 December 2026). Local checkouts may be behind the latest merged code.

### 2.4 Website

- Reads food, kids and hot drinks through `getMenu` and the roast through `getSundayLunchMenu` (`lib/api/client.ts:987-1001, 1613-1651`), cached for five minutes.
- Holds its drinks list and some prices in a typed file, `content/menu/drinks.json` (Map section 4, row 2).
- Also holds `content/menu/food.json`, which no live page was found to read.
- Filters and rejects dishes by matching their names (`lib/menu-page-data.ts:42-46, 518`). A rename can hide a dish or blank the roast page.
- When a read fails the food pages say the menu is unavailable. The roast and Christmas reads have built-in fallbacks in `lib/api/client.ts`.
- CheersAI also reads menu specials from AMS (`tasks/rebuildReview/review09CrossSystem.md` section 1d).

## 3. Target: who owns what after the handover

| Fact | Edited in | Stored in | Read by |
|---|---|---|---|
| Item name, description, picture, calories, new and special marks | Till | Till; published copy in AMS | Web, CheersAI, AMS |
| Selling price and VAT rate | Till | Till; published price in AMS | Web, AMS, till selling |
| Website menus, sections, order, availability dates | Till | Till; published copy in AMS | Web, AMS |
| Allergens, dietary claims, sign-off | Till | Till; published copy in AMS | Web, guest pages, booking sheets, till selling |
| Ingredients, recipes, dish lines | Till | Till | Till only |
| Costs, suppliers, stock, purchase orders, GP and targets | Till | Till | Till only |
| Seasonal pre-order: which items a period offers, course, order, child option | AMS | AMS, by item id | Guests, staff |
| Catering package: name, price per head, guest numbers, terms, linked items | AMS | AMS, by item id | Private hire, Web |
| What a guest chose, and what they were told it cost | Nobody after the fact | AMS booking record | AMS |
| Kitchen serving hours | AMS | AMS | Web, Till |
| Voice and banned claims | Web `docs/SSOT.md` | Web | AMS publish check |

## 4. Decided rules

### Ownership and switching

- **MN-1** The till takes over menu management and it comes out of the management app completely. (already decided by Peter, 22 December 2026)
- **MN-2** Menus, prices, allergens, drinks, ingredients, suppliers and GP move to the till once it is live, and the management app stays the source until the switch day. (already decided by Peter, 2 December 2026)
- **MN-3** The website reads menus through the management app's public API, never from the till. (already decided by Peter, 22 December 2026)
- **MN-4** The menu data in the management app is a published copy that no screen, action, script or agent can edit. (recommended default)
- **MN-5** On the switch day the old menu screens become read only before the first edit on the till, so there are never two live editors, with the single timed exception in MN-8. (recommended default)
- **MN-6** Peter and Billy are owners with unrestricted access (already decided by Peter, 22 December 2026), which on the till is taken to mean every back office screen. (recommended default)
- **MN-7** All menu history is carried across. (already decided by Peter, 22 December 2026)
- **MN-8** The single timed exception to MN-5: from the day the till goes live, because it must sell at the right price, a price or allergen change made on the till is also entered in the management app the same day and the two lists are compared weekly, and this ends on the switch day when the freeze goes on. (recommended default)
- **MN-9** The switch does not take place in November or December, when Christmas pre-orders are running. (recommended default)
- **MN-10** Kitchen serving hours stay in the management app. (already decided by Peter, 2 December 2026)

### Identity and publishing

- **MN-11** The till product id is the one shared item id, and every old dish id maps to it in a kept table. (recommended default)
- **MN-12** No system matches a menu item by its name or slug. (recommended default)
- **MN-13** The till publishes by itself within one minute of a saved change, including a scheduled price review, and has a "Send again" button. (for the till)
- **MN-14** Each publication is the whole menu, not a list of changes, with a version number that only goes up. (for the till)
- **MN-15** An item appears on the website only when it is placed on a website menu and marked to show. (for the till)
- **MN-16** The website hides an item that has no price, and never shows 0 for a missing price. (recommended default)
- **MN-17** Specials are shown in the order set by a manager, not by profit. (recommended default)
- **MN-18** Menus and categories can be created and edited on screen. (for the till)
- **MN-19** A description that breaks a banned claim in the website's `SSOT.md` is published without that description and reported back to the till. (recommended default)
- **MN-20** When the till or the management app cannot be reached, guests see the last published menu with its date, never an empty menu or a typed stand-in. (recommended default)

### Allergens and dietary claims

- **MN-21** A dish's allergens include every ingredient and recipe on it, including every choice, and inactive ingredients still count. (for the till)
- **MN-22** Paid and free extras show their own allergens beside the extra. (for the till)
- **MN-23** A price change alone does not clear an allergen check. (for the till)
- **MN-24** A change to a dish's lines, a recipe's ingredients or an ingredient's allergens clears the check on every product affected, even when the resulting list looks the same. (for the till)
- **MN-25** A dish whose ingredients carry an allergen that is not ticked on the product cannot be marked checked. (for the till)
- **MN-26** An unchecked dish is shown with its allergens and a "please ask staff" note, and appears on a list of unchecked dishes. (recommended default)
- **MN-27** A dish with no allergen information is never described as free from anything. (recommended default)
- **MN-28** A dish is halal, vegan, vegetarian or gluten free only if every ingredient and every choice is. (for the till)
- **MN-29** Kosher is not offered. (for the till)
- **MN-30** Only the 14 named allergens are accepted, and any other value found in old data is listed for a person to resolve. (for the till)

### Costs and GP

- **MN-31** GP is worked out on the selling price without VAT. (for the till)
- **MN-32** Each item keeps the VAT rate the till already holds for it, an item with no rate cannot be sold or published, and the accountant confirms the list before the switch. (needs the accountant)
- **MN-33** Each category has its own GP target, with a house default for a category without one. (for the till)
- **MN-34** An ingredient's usual waste is filled in on each new recipe line and can be changed. (for the till)
- **MN-35** A recipe line is held in the ingredient's stock unit, and a line that cannot be converted is rejected. (for the till)
- **MN-36** A missing cost shows as not known, never as zero. (for the till)
- **MN-37** Kitchen staff can see allergens but cannot see costs or edit allergens. (for the till)

### Other modules

- **MN-38** Seasonal pre-orders pick items from the published copy and never hold their own name, price or allergen list, while a catering package's name and price belong to private hire and the allergens of any dish in it come from the published copy by item id. (recommended default)
- **MN-39** A pre-order line saves the item id plus a snapshot of name, price and allergens as they were when ordered, and the booking also shows today's allergens with a warning if they have changed since. (recommended default)
- **MN-40** An item used by a live pre-order or package cannot vanish silently: the management app flags it to a manager and stops offering it to new guests. (recommended default)
- **MN-41** Sunday roast pre-ordering does not come back, so the old flag, fallback and second table are retired. (recommended default)
- **MN-42** The AI ingredient import is not rebuilt. (recommended default)
- **MN-43** The old menu editor is kept, frozen, for 14 days after the switch day and is then removed. (recommended default)
- **MN-44** The two old allergen printouts (dishes and ingredients) are replaced by the till's one allergen sheet for dishes and extras. (recommended default)

## 5. The published menu contract

### 5.1 Till to management app

One call: `PUT /api/v1/till/menu`, with a new scope `write:till_menu` held by name. The till queues it in its existing outbox and retries until accepted, as it does for cash-ups.

| Part | Contents |
|---|---|
| Header | schema version, menu version, published time (UTC), who last saved |
| Menus | code, name, sections in order (code, name, description) |
| Items | item id, name, description, picture address, calories, price in pence, VAT rate, on or off sale |
| Sizes | per size: its own item id, label, price |
| Placements | menu code, section code, order, available from and until, special, show on website, price band (`weekday` or `weekend`, for Christmas course prices) |
| Claims | allergens, dietary claims, checked (yes or no), checked time, new from and until |
| Extras | per choice or paid extra: name, price, allergens |

Costs, suppliers, stock, recipes and GP are never published.

The management app must:

1. Check the whole body against the schema and refuse it whole if anything is wrong.
2. Refuse an older or equal version (an equal one with the same content answers as success, so retries are safe).
3. Refuse a publication that removes more than half of the items, and raise an alert. A manager can accept it on the till and send it again.
4. Swap the new version in as one step. A reader never sees half a menu.
5. Keep every accepted version for history.
6. Write a fallback file of the latest version to file storage that the website can read even if the app is down.

Pictures are copied into AMS file storage at publish time, so the website never loads anything from the till.

### 5.2 Management app to website and CheersAI

- The four public reads and the `read:menu` scope stay, under `/api/v1/public/menu` (XS-2), with the same response fields. Prices are whole pence. The website and CheersAI move to the new path and to pence with that change, and the old addresses answer in their old shape for a short overlap (SW-17).
- New fields are added only: `menu_version`, `published_at`, per item `extras`, and `allergen_verified` on every one of the four.
- A new menu code, `drinks`, serves the till's drinks once the website drinks page is ready.
- Availability dates and "new" dates are whole London days, both ends included, on all four.
- Addresses behind a key are never cached publicly.

### 5.3 When something is unreachable

| Failure | What happens |
|---|---|
| Till down, or publish failing | AMS keeps serving the last accepted version with its date. The till back office shows "Website menu not up to date since" and the time |
| Change unsent for 15 minutes | The till raises an alert. An unsent allergen change is named in it, and staff correct the guest information by hand |
| AMS app down | The website keeps the last good copy it holds, and on a fresh deploy reads the fallback file. It shows "Menu last updated" and the date |
| Both the API and the fallback file fail and nothing is held | The page shows the phone number and says to ring for today's menu, and raises an error on our side |

## 6. What other management modules reference and how

| Module | Today | After |
|---|---|---|
| Seasonal pre-order menus | Own name, price, free text allergens | Period, item id, course, order, child option. Name, price and allergens read from the published copy |
| Christmas course prices | `christmas` menu read by dish slug ending | `christmas` menu read by section and price band |
| Pre-order choices already made | Point at the period item | Unchanged link, plus the item id and a snapshot of name, price and allergens as ordered |
| Kitchen sheets and pre-order emails | Period items | Published names and allergens, with the booking's saved name if the item has gone |
| Event booking sheets | Sunday mains from menu tables | `sunday_lunch` mains section of the published copy |
| Old table booking items | `menu_dish_id` | Item id through the map table, keeping the stored price |
| Catering packages | Own `dietary_notes`, no links | Optional list of item ids. Allergens come from the links. A package with no links says "ask us" |
| Guest pages | Free text allergens | Published allergens and the unchecked note |
| Voucher type rules | Till product feed | Unchanged |
| Marketing emails (menu list block) | Typed names and prices | May be filled from the published copy. A sent email is a record and is not changed |

A period that needs a pre-order stays unbookable while it has no live items, as it does today.

## 7. The work, in order

Each step can be released on its own and changes nothing for guests until the switch day, except where stated. Till changes that can be seen are shown to Peter locally before release (the till's `CLAUDE.md`). Update the Map and `Data clusters.md` in each step that adds a route, scope or copy.

### 7.1 Till

| Step | Work |
|---|---|
| T1 | Safety: clear the check on composition or ingredient allergen change (MN-24), block a false check (MN-25), dietary claims worked out (MN-28) |
| T2 | New fields: description, picture, calories, new dates, waste default, old dish id map |
| T3 | Website menus, sections, placements, dated availability, specials order, show on website |
| T4 | Full load from AMS: every ingredient (all departments), recipes, dish lines, history, suppliers. Review list, then load |
| T5 | Cost history and price history |
| T6 | Publisher: outbox message, status line, "Send again", alert. Sends to AMS while the website still reads the old tables; until switch day what it sends is held as a trial copy, used only by the comparison report (overview SW-24) |

### 7.2 Management app

| Step | Work |
|---|---|
| A1 | Published copy tables, `PUT /api/v1/till/menu`, scope, version history, fallback file |
| A2 | A source switch for the four public routes: old tables or published copy. It starts on old tables. In the rebuilt app the published copy is filled from the old app's menu data until switch day, and from the till after it, never both (overview SW-24) |
| A3 | Comparison report: every dish, old against published (name, price, allergens, claims, checked, menus) |
| A4 | Pre-orders, catering packages, booking sheets and guest pages read by item id behind the same switch |
| A5 | A freeze switch that refuses every menu write in screens, actions, API, agent bridge and database. It does not rely on roles, because owners have unrestricted access |
| A6 | After the settling period: remove everything in section 9 |

### 7.3 Website

| Step | Work |
|---|---|
| W1 | Stop matching dishes by name (MN-12). Live for guests at once, so compare the food and roast pages before and after |
| W2 | Keep the last good copy, read the fallback file, show the menu date, remove the typed roast and Christmas fallbacks |
| W3 | Delete `content/menu/food.json` and its audit script use |
| W5 | When the rebuilt app's API is live: read menus from `/api/v1/public/menu`, with prices in whole pence |
| W4 | After the switch: drinks page reads the published `drinks` menu, then `drinks.json` is retired |

### 7.4 Switch day

Before the day: T1 to T6, A1 to A5, W1 and W2 are live, and the checks in section 8 are signed.

If the menu handover has not happened when wave 3 of the rebuild switches, the old app's menu screens stay the one place menus are edited and the published menu copy is refreshed from them at least hourly (overview SW-24), so wave 3 does not wait for the till and price and allergen changes keep reaching guests.

1. Turn on the freeze. The old menu screens are now read only.
2. Take the final export, load the last differences into the till and publish.
3. Run the comparison report. Every difference is either zero or signed off by name.
4. Flip the source switch.
5. Check the live food, roast, kids, hot drinks and Christmas pages, one guest pre-order page and one booking sheet.
6. First edits are now made on the till. Change one price, see it on the website, and change it back.

Going back: if a check fails, flip the source switch to the old tables and lift the freeze. Once an edit has been made on the till, going back also means typing that edit into the old screens. The old editor is removed after the settling period (MN-43).

## 8. Moving the data

| Data | Goes to | Notes |
|---|---|---|
| Dishes | Till products | Matched to existing products by a person. Unmatched dishes are created. Nothing is matched by guesswork |
| Menus, categories, placements | Till website menus | Keeps the same codes, so the website needs no new codes |
| Ingredients | Till stock items | All departments. Supplier, supplier code, allergens, dietary flags |
| Recipes and dish lines | Till recipes and dish lines | Units converted. Cost overrides and unit mismatches listed |
| Price history | Till cost history | Pounds to four places are kept as recorded; the current cost is rounded to whole pence as the till holds it |
| Selling prices | Till product price | The till's current price wins where they differ, after a person sees the list (Map section 7, 15 December 2026) |
| Allergen sign-offs | Till checked tick and date | Carried only where the allergen list and the ingredient lines match exactly. Otherwise unchecked |
| Fields with no home (ABV, storage type, shelf life, brand, notes, targets per dish) | AMS archive | Kept, not shown as the menu |
| Every old menu table as it stood | AMS archive, read only | Satisfies MN-7 |

### Checked by a person before the switch

Allergens are safety critical. A wrong or missing allergen can harm someone.

1. The kitchen checks every food product on the till against the packet or recipe, and ticks it. A carried tick does not replace this for any dish that changed.
2. A second person compares, for every dish, the allergen list in AMS, the list on the till product and the list worked out from till ingredients.
3. Any allergen present before and absent after stops the switch until it is explained and signed by Peter or Billy.
4. Drinks allergens are approved by Peter before they are loaded (Map section 4, row 1).
5. Paid and free extras are checked the same way as dishes.
6. Dietary claims are checked dish by dish, including any typed by hand with no ingredients behind them.
7. Every dish is matched to a product, or listed as withdrawn on purpose.
8. Christmas course prices, weekday and weekend, are compared line by line, and each pre-order item and catering package is linked.

## 9. Retired from the management app

| Kind | Retired |
|---|---|
| Screens | `/menu-management` (overview, dishes, recipes, ingredients), `/settings/menu-target`, the sidebar entry and count, the menu designer export, the two allergen PDFs |
| Routes | `/api/menu-management/*`, `/api/menu/ai-parse`, the editable source behind the public menu reads |
| Code | `src/services/menu.ts`, `menu-settings.ts`, `src/app/actions/menu-management.ts`, `menu-settings.ts`, `ai-menu-parsing.ts`, `src/lib/menu/`, `src/lib/table-bookings/sunday-preorder.ts`, menu scripts under `scripts/menu`, `scripts/database` and `scripts/one-off` |
| Tables (not rebuilt as editable, history archived) | `menu_dishes`, `menu_dish_ingredients`, `menu_dish_recipes`, `menu_dish_menu_assignments`, `menu_ingredients`, `menu_ingredient_prices`, `menu_recipes`, `menu_recipe_ingredients`, `menu_menus`, `menu_categories`, `menu_category_menus`, `sunday_lunch_menu_items`, `menu_items`, `menu_sections`, the two menu views and their functions, `booking_period_menu_items` own name, price and allergen columns |
| Permissions | `menu_management` view and manage |
| Scopes | `write:menu`. `read:menu` stays, because the menu reads and the voucher terms page use it |
| Agent bridge actions | All `menu-management.*`, `menu-settings.*` and `ai-menu-parsing.*`. Agents may read the published menu and cannot change it |
| Settings | `menu_target_gp_pct` |

## 10. Risks and acceptance checks

### 10.1 Risks

| Risk | Guard |
|---|---|
| An allergen is lost in the move | Section 8 comparison, MN-24, MN-25, switch blocked on any loss |
| A published copy goes stale after an allergen change | Status line, 15 minute alert, menu date shown |
| The one-off load drops bar or other ingredients used in food (for example in a sauce or batter) | T4 loads every department |
| A bad publication empties the website | Whole body validation, half-removed guard, previous version kept |
| Owners can still write to the old menu after the freeze | Freeze is a switch in code and database, not a permission |
| A renamed dish breaks a page | MN-12 and W1 |
| Till and website menus get mixed up, so a till button change alters the website | Website menus are separate from till screen menus |
| Sizes show as duplicate dishes on the website | Sizes publish grouped under one item |
| CheersAI loses specials | Same fields are kept, and CheersAI moves to `/api/v1/public/menu` and pence before the old addresses stop |

### 10.2 Acceptance checks

1. For every dish: allergens before the move equal allergens after it, or the difference is on the signed list with a reason. The report shows the number of dishes compared and it equals the number of live dishes.
2. For every dish: no allergen on any ingredient line is missing from the published item.
3. For every dish: price, name, menus, section and dietary claims match, or are signed.
4. Changing an ingredient's allergens on the till unchecks every dish using it, directly or through a recipe, and the website shows the note.
5. Changing only a price leaves the check in place.
6. A dish with one halal ingredient and one that is not is not shown as halal. One non-vegan choice stops "vegan".
7. A saved price change appears on the website within ten minutes.
8. With the till stopped, the website shows the last menu and its date.
9. With the AMS app stopped, the website still shows the last menu and its date, including after a fresh website deploy.
10. A publication with a bad field, an older version or most items removed is refused, and the live menu is unchanged.
11. After the freeze, an owner cannot change a menu fact through any screen, action, route, agent or script in the management app.
12. A guest pre-order and a catering package show the till's allergens after the till changes them.
13. No response from the four public addresses contains a cost, supplier or GP figure.
14. An item with no price does not appear, and no item shows a price of 0.
15. The till still sells and prints allergen information when AMS is unreachable.
16. Every old dish id resolves through the map table to a till item or to "withdrawn".
17. Each publish, pre-order and guest page read has a test that makes a dependency fail and checks that the failure is visible.
18. Date tests for availability and "new" badges pass under Europe/London and UTC.
