# L15 part C: voucher free items and limits (build spec, 15 December 2026)

Peter approved the table of what each voucher covers on 15 December 2026 ("Yes, all as listed"), including: house wine is the I Heart range; a standard spirit is a single gin, vodka, rum, whisky, brandy or tequila at 4.00 pounds or less; a manager's PIN may allow something outside the rules; camera scanning on the Vouchers tab. Visible till changes are seen by Peter locally before any push.

Worktrees: till `/Users/peterpitcher/Cursor/OJ-EPOS-voucher-rules` (`feat/voucher-free-items`), management app (AMS) `/Users/peterpitcher/Cursor/OJ-AMS-voucher-rules` (`feat/voucher-till-free-items`).

## The contract (AMS sends, the till reads)

Every till voucher item (both lookups, number and QR) gains one new top-level field, `offer`, read from the LIVE voucher type, never the batch snapshot, so it applies to cards already printed. `null` or missing: the voucher behaves exactly as today.

```ts
offer: null | {
  kind: 'free' | 'percent'
  /** percent only, whole number 1 to 100; null for free */
  percent: number | null
  /** the most units it covers, 1 to 50; required for free, optional (null: no limit) for percent */
  maxItems: number | null
  /** free only: one extra unit (a mixer) of productIds comes free with each free unit whose category is in withCategoryCodes */
  extra: null | { withCategoryCodes: string[]; productIds: string[] }
}
```

`rules`, `valuePence` and `percentOff` are unchanged. When `offer` is there it decides the worth and `valuePence` / `percentOff` are ignored for the discount.

## AMS

- Migration, additive only, one transaction, safe to run twice, on `voucher_types`: `till_offer_kind text` (null, 'free', 'percent'), `till_offer_percent smallint`, `till_offer_max_items smallint`, `till_extra_with_category_codes text[] not null default '{}'`, `till_extra_product_ids uuid[] not null default '{}'`, `till_rules_printed boolean not null default true`. Checks matching the contract.
- `till_rules_printed` false: the card and the email do not print the rules words (the card's own entitlement already says it). The till and the types page still get the words.
- The Till rules form and `updateVoucherTypeTillRules` set all of it, validated, against the till's product list, audited.

## Till

- Migration `0520`, additive: `order_discounts.eligible_line_units integer[]`, null for every discount as today; when set, the same length as `eligible_line_ids`, each 1 or more: the most units of that line the discount covers.
- A free voucher is stored as 100 percent, limited to its lines, with the units per line. A percentage voucher with a limit is stored as its percent with the units per line. Recalculation turns units into the existing `lineLimits` (units still live, at most the cap, times the unit price), so voids always come out right. The browser's optimistic total does the same.
- **Extras are child lines.** A mixer or a dash added from the pop-up is its own line with `parentLineId` set and the PARENT's category code (`src/lib/commands/order/add-extra.ts`), so a lime dash on a pint reads as draught. With an offer, a line that has a `parentLineId` is never picked as a free or limited unit.
- Which units: eligible main lines only. The line staff chose first, then the dearest unit price first (then the lower line number), until `maxItems`. No choice is needed to go ahead; staff may tap another line to change it.
- The extra: for each free unit whose category is in `withCategoryCodes`, the dearest unit, not already used, of a child line of that same line whose product is in `extra.productIds`; failing that, of a main line whose product is in `extra.productIds` and which is not itself being given free. The extra is added on top of `maxItems`. The line is shown as covered, not greyed.
- Manager PIN: a line refused by the list, the day or the time can be allowed by a manager present, following the existing authoriser pattern. The allowance is for the one chosen line, and must be carried from `voucher.begin` through to `voucher.settle`, which plans again from the lines. It never overrides: nothing left to pay, a promotion, a discount card, a part-paid order, or a voucher that is used or expired. Audited with the authoriser.
- Vouchers tab: "Scan with the camera" using the existing `VoucherScanner`, looked up by a Server Action (the QR text never goes in a URL or a log).

## Added after review

- The till's migration `0520` was not in what Peter approved in words. It is named to him at the local look, and is not applied to the hosted till before his yes.
- Release order: till first (an older management app sends no `offer`, and the schema strips fields it does not know), then the management app, then the settings on the voucher types.
- One JSON fixture of the management app's lookup answer, with an `offer`, is in both repositories' tests under the same file name, `voucher-offer-answer.json`, byte for byte the same.
- The bill, receipt and reports must read sensibly for a voucher stored as 100 percent of some units: "Voucher AN-...", never "100% off".
- Category codes are used where a whole category qualifies. Product lists (spirits at 4.00 pounds or less, the I Heart wines, roasts, mixers) go stale when products or prices change: the runbook says to look at them again.
