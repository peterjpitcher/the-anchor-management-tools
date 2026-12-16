-- A19: vouchers made on demand and printed on the till's receipt printer (spec
-- OJ-EPOS tasks/build-specs/L26-A19-voucher-slips.md sections 5, 9 and 10; Peter, 15 December 2026).
--
-- One transaction. Nothing is dropped and no existing function is replaced. Schema changes are additive;
-- the data changes are the slip lines, the guarded wording in step 1b and the guarded till rules in step 1c.
-- * voucher_types.slip_text: the short line printed under the prize, filled for the 11 types.
-- * voucher_types.entitlement_html: four item vouchers say they always take the cheapest (guarded); the free
--   drink names bottled beer, cider and ale and singles from the optics, alcohol-free included, with a bottled
--   mixer or a draught soft drink, and a spirit and its mixer as one drink.
-- * voucher_types till rules (guarded): the free drink covers bottled beer, cider, ale and alcohol-free bottles,
--   singles from the optics only (and the two alcohol-free singles), and draught softs by the glass but no splash
--   or cordial on its own; its free mixer also comes with a drink rung from the 0% menu; both roast
--   vouchers are no longer held to Sundays at the till. Their words still say Sunday roast service.
-- * voucher_batches.slip: a batch made on demand for receipt-printer vouchers (never digital).
-- * vouchers.create_key and approved_by_*: one voucher per key, and who approved it, for the
--   daily limit of 20 per approver per London day, at the till and in AMS together.
-- * terms_versions v2.1: v2.0 with clauses 16 and 17 (positions 15 and 16) reworded. New A4
--   batches take it because batch generation picks the newest by effective_from, created_at.
-- * voucher_print_requests: AMS asking the till to print (waiting, taken, printed, not_printed).
-- * voucher_create_issued: makes one issued voucher in one step, service_role only.
--
-- Safe to run twice: columns and indexes are added if missing, checks are dropped and added again,
-- slip_text is filled only where it is still null (a later edit in AMS is never overwritten), steps 1b
-- and 1c change a type's words or rules only while they are exactly as read live on 15 December 2026, the
-- terms row is inserted only if absent, and the function is created or replaced with its grants.

begin;

-- 1. The short line on each voucher type (140 characters at most, plain text).
alter table public.voucher_types
  add column if not exists slip_text text;

alter table public.voucher_types drop constraint if exists voucher_types_slip_text_length;
alter table public.voucher_types add constraint voucher_types_slip_text_length
  check (slip_text is null or length(btrim(slip_text)) between 1 and 140);

update public.voucher_types t
   set slip_text = v.line
  from (values
    ('free-drink', 'Always the cheapest drink on the bill: draught pint, bottled beer, cider or ale, glass of house wine, optics single with mixer, soft drink.'),
    ('house-wine', 'One 750ml bottle of house red, white or rosé still wine, always the cheapest on the bill. Not sparkling or premium wine.'),
    ('food-10', '£10 towards food from our menu. Not for drinks.'),
    ('drinks-10', '£10 towards drinks. Not for food.'),
    ('food-drink-25', '£25 towards food and drink.'),
    ('roast-two', 'Two Sunday roasts, always the two cheapest on the bill, kids roasts too. Not starters, desserts, drinks, sides, upgrades or special menus.'),
    ('quiz-four', 'Entry for up to four to one standard public Quiz Night, held on or before the use by date. Not food or drink.'),
    ('bingo-four', 'Entry for up to four to one standard public Music Bingo, held on or before the use by date. Not food or drink.'),
    ('roast-20-six', '20% off up to six Sunday roasts on one bill, always the cheapest. Roasts only. Not on the Christmas menu or special occasion menus.'),
    ('return-10', '10% off food for your booked table, in one visit. Not drinks, the Christmas menu or special occasion menus.'),
    ('return-25', '25% off food for your booked table, in one visit. Not drinks, the Christmas menu or special occasion menus.')
  ) as v(id, line)
 where t.id = v.id
   and t.slip_text is null;

-- 1b. What each item voucher gives, on the terms page: it always takes the cheapest (Peter, 15 December
--     2026: "It's always the cheapest item"; the roasts: "make sure that it's clear that the cheapest roasts
--     are the ones that they get free"), and the free drink covers bottled beer, cider and ale and a single
--     from the optics ("the drink on us voucher is only from our optics range"; "it includes bottled beer
--     and/or lager, bottled cider, and bottled ale"). The roast vouchers keep their live words on when they
--     are valid: "We shouldn't say 'on any day' on the voucher because that sets the expectation that they
--     can order a roast any day" (Peter, 15 December 2026); the till simply does not refuse another day.
--     Each type is changed only while its words are exactly as read live on 15 December 2026, so an edit
--     made in AMS since is never overwritten; a type that does not match is left and named.
do $$
declare
  v_row record;
begin
  for v_row in
    select * from (values
      ('free-drink', $w$<p>This voucher may be exchanged for one of the following:</p><ul><li>One pint of any available draught product</li><li>One standard glass of house wine</li><li>One single standard spirit with a standard mixer</li><li>One regular soft drink</li></ul><p>Doubles, cocktails, premium spirits, bottles of wine, pitchers, sharers and packaged drinks are excluded unless expressly approved by a manager.</p>$w$, $w$<p>This voucher may be exchanged for one of the following:</p><ul><li>One pint of any available draught product</li><li>One bottle of beer, lager, cider or ale, alcohol-free included</li><li>One standard glass of house wine</li><li>One single measure of a spirit from our optics, alcohol-free included, with a standard mixer (a bottled mixer or a draught soft drink)</li><li>One regular soft drink</li></ul><p>Where more than one of these is on the bill, the cheapest is the one that is free. A spirit and its mixer count as one drink.</p><p>Doubles, cocktails, premium spirits, bottles of wine, pitchers, sharers and other packaged drinks are excluded unless expressly approved by a manager.</p>$w$),
      ('house-wine', $w$<p>This voucher may be exchanged for one 750ml bottle of available house red, white or rosé still wine. It does not include sparkling wine, Champagne or premium bottled wine.</p><p>Alcohol may only be supplied to someone aged 18 or over, and valid photographic identification may be required.</p>$w$, $w$<p>This voucher may be exchanged for one 750ml bottle of available house red, white or rosé still wine. It does not include sparkling wine, Champagne or premium bottled wine.</p><p>Where more than one bottle of house wine is on the bill, the cheapest is the one that is free.</p><p>Alcohol may only be supplied to someone aged 18 or over, and valid photographic identification may be required.</p>$w$),
      ('roast-two', $w$<p>This voucher may be exchanged for two standard Sunday roasts from the available Sunday menu.</p><p>It excludes starters, desserts, drinks, additional sides, upgrades and supplements. It is valid during advertised Sunday roast service and is not valid against special menus, private events or separately ticketed occasions unless expressly stated.</p><p>Availability is not guaranteed without an advance booking.</p>$w$, $w$<p>This voucher may be exchanged for two standard Sunday roasts from the available Sunday menu. Where more than two roasts are on the bill, the two cheapest roasts are the ones that are free, and a children’s roast counts as a roast.</p><p>It excludes starters, desserts, drinks, additional sides, upgrades and supplements. It is valid during advertised Sunday roast service and is not valid against special menus, private events or separately ticketed occasions unless expressly stated.</p><p>Availability is not guaranteed without an advance booking.</p>$w$),
      ('roast-20-six', $w$<p>This voucher provides 20% off Sunday roasts ordered from The Anchor’s available Sunday roast menu, for up to six roasts in one transaction.</p><p>The discount applies to the roasts themselves only. All other food and all drinks are excluded, including starters, desserts, additional sides, upgrades and supplements. A seventh roast and beyond is charged in full.</p><p>It is valid on an ordinary Sunday during advertised Sunday roast service. It is not valid against the Christmas menu or any special occasion menu, such as Mother’s Day, Father’s Day or Easter.</p><p>Advance booking is required and availability is not guaranteed. The voucher may be used once only and must be redeemed in a single transaction.</p>$w$, $w$<p>This voucher provides 20% off Sunday roasts ordered from The Anchor’s available Sunday roast menu, for up to six roasts in one transaction. Where more than six roasts are on the bill, the discount applies to the six cheapest, and a children’s roast counts as a roast.</p><p>The discount applies to the roasts themselves only. All other food and all drinks are excluded, including starters, desserts, additional sides, upgrades and supplements. A seventh roast and beyond is charged in full.</p><p>It is valid on an ordinary Sunday during advertised Sunday roast service. It is not valid against the Christmas menu or any special occasion menu, such as Mother’s Day, Father’s Day or Easter.</p><p>Advance booking is required and availability is not guaranteed. The voucher may be used once only and must be redeemed in a single transaction.</p>$w$)
    ) as v(id, was, now_reads)
  loop
    update public.voucher_types
       set entitlement_html = v_row.now_reads
     where id = v_row.id
       and entitlement_html = v_row.was;
    if not found and not exists (
      select 1 from public.voucher_types where id = v_row.id and entitlement_html = v_row.now_reads
    ) then
      raise notice 'voucher type % has other words than expected; its entitlement was left as it is', v_row.id;
    end if;
  end loop;
end;
$$;

-- 1c. The till rules Peter approved on 15 December 2026. Guarded like 1b: a type changes only while its rules
--     and their words are exactly as read live on 15 December 2026; one that does not match is left and named.
--     The new till_rules_text is what AMS itself writes for these rules (rulesInWords in
--     src/lib/vouchers/till-rules.ts, with the till's product and category names). The rule words are shown to
--     staff only: no type prints them (till_rules_printed is false for all four).
--   * The free drink: bottled beer ("1 yes"), bottled cider and ale and the two alcohol-free bottles ("it
--     includes bottled beer and/or lager, bottled cider, and bottled ale"); spirits only the nine singles from
--     the optics ("the drink on us voucher is only from our optics range": the till's Optics group as it was
--     before 29 November 2026, Peter: "1 yes") and the two alcohol-free singles, Gordon's 0% and Captain Morgan
--     Spiced Gold 0% ("add the gordons 0% and captain morgans 0% too"), with the six glasses of house wine as
--     before; draught softs by the half and the pint by product in place of the whole group, so a splash or a
--     cordial rung on its own is never the free drink ("1. a"); and Peroni 0% and Old Mout 0% by product as
--     well, so they count when rung from the 0% menu. Its free mixers (till_extra_product_ids: the bottled
--     mixers, draught splashes, cordials and juices the spirits' pop-up offers) are unchanged, and they now also
--     come free with a drink rung from the 0% menu ("The optics come with a mixer (a bottle mixer or a draught
--     soft)") and with a shandy, as with a pint (asked whether a lime cordial comes free with a shandy: "yes,
--     make it free along with the blackcurrant", Peter, 16 December 2026), and with a lemonade, cola or soda
--     by the half or the pint (asked whether a dash comes free with a free draught soft too: "Yes, free too",
--     Peter, 16 December 2026). A cordial comes free only when the drink's own pop-up offers it.
--   * Both roast vouchers: no longer held to Sundays at the till ("As long as it's a Sunday roast, it can be
--     a Sunday roast for two on any day"; "I just want to make sure the system isn't locked down so heavily").
do $$
begin
  update public.voucher_types
     set till_category_codes = '{beer_cider_draught,beer_cider_shandy,beer_cider_bottled_beer,beer_cider_bottled_cider,beer_cider_bottled_ale,beer_cider_low_alcohol,softs_cocktails_soft_drinks,softs_cocktails_mixers}',
         till_product_ids = '{3965f921-dbb8-b4a4-31d9-22f5310e271c,8e4ba55d-dc31-887a-8457-38f2c28d4ec2,0345b792-0379-99ef-9b03-a1319c9207d9,fd64309f-56ee-e882-f188-817668686c82,404613af-69b2-cf78-20e4-d4a2a0cd0058,6e7b4001-b95c-cb51-ba7f-26ce01b21cdb,fe8cb7e1-8077-9a0d-df3f-dea9866f5d26,3cf6d09b-ec35-d68c-fb65-06cc9bcd5baf,9a87f80a-446f-6933-9cf0-27aa2abc37f3,b4888ab3-57bc-daac-5949-27f4bf510b86,b5f7d077-63ae-49e2-3092-f7a41b1cf7e9,4e60b73d-dad1-5a69-978a-a397b7c3aaab,ebe42cd5-7f41-2a2a-5413-284740f70755,b8f257ef-b09b-a5fc-522c-8bbe1fcdb99d,65a85e0d-770a-c82f-33a7-b7601f2a7be3,95d9be10-6348-b0c9-345c-d1820afdb7ec,2ce8827a-24c9-12a6-a5bf-284008deda0d,9f79ab46-0cb9-80c5-7c4e-5adb2b89d90a,00c5143c-f2e3-e78b-c047-0471fb5f0ff5,af00889b-42bd-9cb2-7d75-eb89e2451717,5d34594c-9ebf-4190-8d26-1435afcb5dad,be1bbec5-77a1-ad95-b827-f6229b7e9a5c,058d5ff0-d648-46fc-9b44-5c96c3b7c946,63bf6852-49c8-4a1e-0839-ad89ef006410,f41036f8-9b9e-4586-439f-7651c6d2200c,3d7f4e39-2ae6-0704-6425-b37d73d4a686}'::uuid[],
         till_extra_with_category_codes = '{spirits_gin,spirits_vodka,spirits_rum,spirits_whisky,spirits_brandy,spirits_tequila,beer_cider_draught,beer_cider_shandy,softs_draught,alcohol_free}',
         till_rules_text = $w$Only on: Draught, Shandy, Bottled Beer, Bottled Cider, Bottled Ale, Low Alcohol, Soft Drinks, Bottled Mixers and 26 more items. Any day, any time.$w$
   where id = 'free-drink'
     and till_extra_with_category_codes = '{spirits_gin,spirits_vodka,spirits_rum,spirits_whisky,spirits_brandy,spirits_tequila,beer_cider_draught}'
     and till_category_codes = '{beer_cider_draught,beer_cider_shandy,softs_draught,softs_cocktails_soft_drinks,softs_cocktails_mixers}'
     and cardinality(till_product_ids) = 57
     and till_product_ids @> '{0345b792-0379-99ef-9b03-a1319c9207d9,046934da-e58b-bd8f-30f7-ede3ff25caa2,058d5ff0-d648-46fc-9b44-5c96c3b7c946,12200dcd-7888-54b5-b509-c8ddb32527ca,15967802-cd88-f190-b4e1-2f0d86c7ea1b,16a788c8-cb7a-42b9-a03e-a48d26a641fc,20c6aa5d-cb6b-9737-b7ba-72cee697c46e,251ce531-592e-4f91-5074-2e860057eaf8,25beedb6-3cdf-71aa-a92d-a05d042ba78a,32d2e64e-9c8f-6070-949f-d6abfd4bbeed,331ca262-8125-b48d-ff90-9c5b62c8b5a0,3807f781-5b75-d4d3-6d26-0f4cfdaa1f9f,3865710e-8a8f-e615-8c78-0dd315aaad52,3965f921-dbb8-b4a4-31d9-22f5310e271c,3cf6d09b-ec35-d68c-fb65-06cc9bcd5baf,3f710692-0b3b-1daa-351d-ddfb2c2f0d2f,404613af-69b2-cf78-20e4-d4a2a0cd0058,48467099-b8ca-fe5b-10d9-f1ee12c77bf7,4a110d0e-89ec-4edf-4f3d-195b20c9119d,4e60b73d-dad1-5a69-978a-a397b7c3aaab,55c0b5f0-9692-bed3-cd35-06dbe8b31acf,59388bc9-a870-e05c-a55b-e22c4f1a3183,61b48252-16d9-ed8e-94d1-60054b350dc6,63bf6852-49c8-4a1e-0839-ad89ef006410,65a85e0d-770a-c82f-33a7-b7601f2a7be3,6e7b4001-b95c-cb51-ba7f-26ce01b21cdb,6f94bcee-5d29-5e43-08fb-a9f52b378005,7206b661-df6b-d5c3-6f30-142b928f0ffc,72e3fec3-a66d-e4d4-fd53-abdd050d0c10,7e779801-e953-8d2a-4e9e-3d4ab577ea30,8e4ba55d-dc31-887a-8457-38f2c28d4ec2,927f6458-ad29-2061-7bb1-6ef3569ebbe7,937866de-9161-87da-6bbb-d6a83be64b28,978e48a5-43aa-55e6-7f8f-daa55c98fb05,986f98ad-01e4-735c-ff8e-755bb6c8a7d2,9a87f80a-446f-6933-9cf0-27aa2abc37f3,9c3ae24e-2b44-959d-5a72-8bbe2a060744,9c740ab6-d756-1529-ef30-009a179ebe54,ae7e7277-3014-be8d-93f3-fe682efb09e5,b192d4e6-1619-931f-6d6c-1ccf5c19e146,b2d984c3-0edc-c1ca-ceeb-bab2e8682d32,b4888ab3-57bc-daac-5949-27f4bf510b86,b4d67994-5dc6-ae21-3355-8f0a52ce3c38,b5f7d077-63ae-49e2-3092-f7a41b1cf7e9,b838076d-8412-0b07-52de-da584c1719cb,b8f257ef-b09b-a5fc-522c-8bbe1fcdb99d,bb95fb7f-e3b7-e9c9-1e33-7d5a25eb4610,bf90d375-715b-255a-cbf0-210dcf55a082,cfca7b66-c95b-62f2-9794-0ad18adab847,d4731861-cc3b-3fec-2f8e-5f7181a43a6c,e85a249d-4e1b-df25-b46a-692908ebf31a,ebe42cd5-7f41-2a2a-5413-284740f70755,f15fadd6-4f9e-436b-7c50-1ea00874ad71,f2a074c8-6eb3-085d-1c12-711274262e3a,f9b7d799-86be-7fee-936a-ca8616e93df7,fd64309f-56ee-e882-f188-817668686c82,fe8cb7e1-8077-9a0d-df3f-dea9866f5d26}'::uuid[]
     and till_product_ids <@ '{0345b792-0379-99ef-9b03-a1319c9207d9,046934da-e58b-bd8f-30f7-ede3ff25caa2,058d5ff0-d648-46fc-9b44-5c96c3b7c946,12200dcd-7888-54b5-b509-c8ddb32527ca,15967802-cd88-f190-b4e1-2f0d86c7ea1b,16a788c8-cb7a-42b9-a03e-a48d26a641fc,20c6aa5d-cb6b-9737-b7ba-72cee697c46e,251ce531-592e-4f91-5074-2e860057eaf8,25beedb6-3cdf-71aa-a92d-a05d042ba78a,32d2e64e-9c8f-6070-949f-d6abfd4bbeed,331ca262-8125-b48d-ff90-9c5b62c8b5a0,3807f781-5b75-d4d3-6d26-0f4cfdaa1f9f,3865710e-8a8f-e615-8c78-0dd315aaad52,3965f921-dbb8-b4a4-31d9-22f5310e271c,3cf6d09b-ec35-d68c-fb65-06cc9bcd5baf,3f710692-0b3b-1daa-351d-ddfb2c2f0d2f,404613af-69b2-cf78-20e4-d4a2a0cd0058,48467099-b8ca-fe5b-10d9-f1ee12c77bf7,4a110d0e-89ec-4edf-4f3d-195b20c9119d,4e60b73d-dad1-5a69-978a-a397b7c3aaab,55c0b5f0-9692-bed3-cd35-06dbe8b31acf,59388bc9-a870-e05c-a55b-e22c4f1a3183,61b48252-16d9-ed8e-94d1-60054b350dc6,63bf6852-49c8-4a1e-0839-ad89ef006410,65a85e0d-770a-c82f-33a7-b7601f2a7be3,6e7b4001-b95c-cb51-ba7f-26ce01b21cdb,6f94bcee-5d29-5e43-08fb-a9f52b378005,7206b661-df6b-d5c3-6f30-142b928f0ffc,72e3fec3-a66d-e4d4-fd53-abdd050d0c10,7e779801-e953-8d2a-4e9e-3d4ab577ea30,8e4ba55d-dc31-887a-8457-38f2c28d4ec2,927f6458-ad29-2061-7bb1-6ef3569ebbe7,937866de-9161-87da-6bbb-d6a83be64b28,978e48a5-43aa-55e6-7f8f-daa55c98fb05,986f98ad-01e4-735c-ff8e-755bb6c8a7d2,9a87f80a-446f-6933-9cf0-27aa2abc37f3,9c3ae24e-2b44-959d-5a72-8bbe2a060744,9c740ab6-d756-1529-ef30-009a179ebe54,ae7e7277-3014-be8d-93f3-fe682efb09e5,b192d4e6-1619-931f-6d6c-1ccf5c19e146,b2d984c3-0edc-c1ca-ceeb-bab2e8682d32,b4888ab3-57bc-daac-5949-27f4bf510b86,b4d67994-5dc6-ae21-3355-8f0a52ce3c38,b5f7d077-63ae-49e2-3092-f7a41b1cf7e9,b838076d-8412-0b07-52de-da584c1719cb,b8f257ef-b09b-a5fc-522c-8bbe1fcdb99d,bb95fb7f-e3b7-e9c9-1e33-7d5a25eb4610,bf90d375-715b-255a-cbf0-210dcf55a082,cfca7b66-c95b-62f2-9794-0ad18adab847,d4731861-cc3b-3fec-2f8e-5f7181a43a6c,e85a249d-4e1b-df25-b46a-692908ebf31a,ebe42cd5-7f41-2a2a-5413-284740f70755,f15fadd6-4f9e-436b-7c50-1ea00874ad71,f2a074c8-6eb3-085d-1c12-711274262e3a,f9b7d799-86be-7fee-936a-ca8616e93df7,fd64309f-56ee-e882-f188-817668686c82,fe8cb7e1-8077-9a0d-df3f-dea9866f5d26}'::uuid[]
     and till_rules_text = $w$Only on: Draught, Shandy, Draught Softs, Soft Drinks, Bottled Mixers, Bacardi (Single), Bacardi Carta Negra (Single) and 55 more items. Any day, any time.$w$;
  if not found and not exists (
    select 1 from public.voucher_types
     where id = 'free-drink'
       and till_extra_with_category_codes = '{spirits_gin,spirits_vodka,spirits_rum,spirits_whisky,spirits_brandy,spirits_tequila,beer_cider_draught,beer_cider_shandy,softs_draught,alcohol_free}'
       and till_rules_text = $w$Only on: Draught, Shandy, Bottled Beer, Bottled Cider, Bottled Ale, Low Alcohol, Soft Drinks, Bottled Mixers and 26 more items. Any day, any time.$w$
       and till_category_codes = '{beer_cider_draught,beer_cider_shandy,beer_cider_bottled_beer,beer_cider_bottled_cider,beer_cider_bottled_ale,beer_cider_low_alcohol,softs_cocktails_soft_drinks,softs_cocktails_mixers}'
       and till_product_ids = '{3965f921-dbb8-b4a4-31d9-22f5310e271c,8e4ba55d-dc31-887a-8457-38f2c28d4ec2,0345b792-0379-99ef-9b03-a1319c9207d9,fd64309f-56ee-e882-f188-817668686c82,404613af-69b2-cf78-20e4-d4a2a0cd0058,6e7b4001-b95c-cb51-ba7f-26ce01b21cdb,fe8cb7e1-8077-9a0d-df3f-dea9866f5d26,3cf6d09b-ec35-d68c-fb65-06cc9bcd5baf,9a87f80a-446f-6933-9cf0-27aa2abc37f3,b4888ab3-57bc-daac-5949-27f4bf510b86,b5f7d077-63ae-49e2-3092-f7a41b1cf7e9,4e60b73d-dad1-5a69-978a-a397b7c3aaab,ebe42cd5-7f41-2a2a-5413-284740f70755,b8f257ef-b09b-a5fc-522c-8bbe1fcdb99d,65a85e0d-770a-c82f-33a7-b7601f2a7be3,95d9be10-6348-b0c9-345c-d1820afdb7ec,2ce8827a-24c9-12a6-a5bf-284008deda0d,9f79ab46-0cb9-80c5-7c4e-5adb2b89d90a,00c5143c-f2e3-e78b-c047-0471fb5f0ff5,af00889b-42bd-9cb2-7d75-eb89e2451717,5d34594c-9ebf-4190-8d26-1435afcb5dad,be1bbec5-77a1-ad95-b827-f6229b7e9a5c,058d5ff0-d648-46fc-9b44-5c96c3b7c946,63bf6852-49c8-4a1e-0839-ad89ef006410,f41036f8-9b9e-4586-439f-7651c6d2200c,3d7f4e39-2ae6-0704-6425-b37d73d4a686}'::uuid[]
  ) then
    raise notice 'voucher type free-drink has other till rules than expected; they were left as they are';
  end if;

  update public.voucher_types
     set till_weekdays = '{}',
         till_rules_text = $w$Only on: Roast Beef, Kids Roast Pork, Chicken & Wild Mushroom Pie Roast, Beetroot & Butternut Squash Wellington and 4 more items. Any day, any time.$w$
   where id in ('roast-two', 'roast-20-six')
     and till_weekdays = '{0}'
     and till_rules_text = $w$Only on: Roast Beef, Kids Roast Pork, Chicken & Wild Mushroom Pie Roast, Beetroot & Butternut Squash Wellington and 4 more items. Sunday, any time.$w$;
  if exists (
    select 1 from public.voucher_types where id in ('roast-two', 'roast-20-six') and till_weekdays <> '{}'
  ) then
    raise notice 'a roast voucher type has other till rules than expected; it was left as it is';
  end if;
end;
$$;

-- 2. A batch made on demand for receipt-printer vouchers. Never both slip and digital.
alter table public.voucher_batches
  add column if not exists slip boolean not null default false;

alter table public.voucher_batches drop constraint if exists voucher_batches_slip_not_digital;
alter table public.voucher_batches add constraint voucher_batches_slip_not_digital
  check (not (slip and digital));

-- 3. One voucher per create key, and who approved it. The approver columns carry the daily count:
--    approved_by_employee_id for a till manager, approved_by_user_id for a signed-in AMS user.
alter table public.vouchers
  add column if not exists create_key text,
  add column if not exists approved_by_employee_id uuid references public.employees(employee_id) on delete set null,
  add column if not exists approved_by_user_id uuid,
  add column if not exists approved_by_name text;

create unique index if not exists vouchers_create_key_key
  on public.vouchers (create_key);

create index if not exists idx_vouchers_approver_employee_day
  on public.vouchers (approved_by_employee_id, created_at)
  where approved_by_employee_id is not null;

create index if not exists idx_vouchers_approver_user_day
  on public.vouchers (approved_by_user_id, created_at)
  where approved_by_user_id is not null;

-- 4. Terms v2.1: v2.0 with the clauses at positions 15 and 16 (0-based) reworded, the other 19
--    word for word. Refuses to run if v2.0 is not as expected, rather than reword the wrong clause.
do $$
declare
  v_clauses jsonb;
  v_new jsonb;
begin
  if exists (select 1 from public.terms_versions where version = 'v2.1') then
    return;
  end if;

  select clauses into v_clauses from public.terms_versions where version = 'v2.0';
  if v_clauses is null then
    raise exception 'terms version v2.0 is missing, so v2.1 cannot be built from it';
  end if;
  if jsonb_array_length(v_clauses) <> 21 then
    raise exception 'terms version v2.0 has % clauses, expected 21', jsonb_array_length(v_clauses);
  end if;
  if v_clauses -> 15 ->> 'heading' is distinct from 'Invalid vouchers'
     or v_clauses -> 16 ->> 'heading' is distinct from 'Lost or stolen vouchers' then
    raise exception 'terms version v2.0 clauses 16 and 17 are not "Invalid vouchers" and "Lost or stolen vouchers"';
  end if;

  select jsonb_agg(
           case t.ord - 1
             when 15 then jsonb_build_object(
               'heading', 'Invalid vouchers',
               'body', 'A voucher will not be accepted where it is expired, altered, illegible, copied by anyone other than The Anchor, already redeemed, replaced, cancelled in the voucher system or otherwise cannot be verified.')
             when 16 then jsonb_build_object(
               'heading', 'Lost, damaged or stolen vouchers',
               'body', 'If a voucher is lost, damaged or stolen we can print it again, where we can find it in the voucher system and it has not been redeemed, cancelled or expired. A reprint carries the same voucher number. The voucher can still be redeemed only once, by whoever presents it first.')
             else t.elem
           end
           order by t.ord)
    into v_new
    from jsonb_array_elements(v_clauses) with ordinality as t(elem, ord);

  insert into public.terms_versions (version, effective_from, clauses, published_by)
  values ('v2.1', (now() at time zone 'Europe/London')::date, v_new, 'Peter Pitcher, 15 December 2026');
end;
$$;

-- 5. AMS asking the till to print a voucher. Service role only, like the other voucher tables.
create table if not exists public.voucher_print_requests (
  id            uuid primary key default gen_random_uuid(),
  voucher_id    uuid not null references public.vouchers(id),
  kind          text not null check (kind in ('first', 'reprint')),
  asked_by_user_id uuid,
  asked_by_name text not null,
  asked_at      timestamptz not null default now(),
  state         text not null default 'waiting' check (state in ('waiting', 'taken', 'printed', 'not_printed')),
  taken_at      timestamptz,
  finished_at   timestamptz,
  reason        text check (reason is null or length(reason) <= 200)
);

create index if not exists idx_voucher_print_requests_state_asked
  on public.voucher_print_requests (state, asked_at);
create index if not exists idx_voucher_print_requests_voucher_asked
  on public.voucher_print_requests (voucher_id, asked_at desc);
-- One request at a time per voucher: two staff pressing Print together cannot both queue one. A request
-- the till never answered stays 'waiting' or 'taken' until the app closes it (see requestVoucherPrint).
create unique index if not exists uq_voucher_print_requests_active
  on public.voucher_print_requests (voucher_id)
  where state in ('waiting', 'taken');

alter table public.voucher_print_requests enable row level security;
revoke all on public.voucher_print_requests from public, anon, authenticated;
grant all on public.voucher_print_requests to service_role;

-- 6. voucher_create_issued: one issued voucher in one transaction.
--    Order: key lock and replay, validation, type and customer, approver, approver lock and the
--    daily count, the day's slip batch, the next number, the voucher, its events.
--    Failures answer {success:false, error_code, current_status:null, message}.
create or replace function public.voucher_create_issued(
  p_type_id text,
  p_customer_id uuid,
  p_event_id uuid,
  p_won_at_label text,
  p_expiry_date date,
  p_london_today date,
  p_source text,
  p_actor_employee_id uuid,
  p_actor_user_id uuid,
  p_actor_name text,
  p_approver_employee_id uuid,
  p_approver_user_id uuid,
  p_approver_name text,
  p_create_key text,
  p_daily_limit integer default 20
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_key text := btrim(coalesce(p_create_key, ''));
  v_existing vouchers%rowtype;
  v_voucher vouchers%rowtype;
  v_type voucher_types%rowtype;
  v_label text;
  v_event_name text;
  v_event_date date;
  v_approver employees%rowtype;
  v_approver_name text;
  v_approver_lock text;
  v_approver_emp uuid;
  v_approver_user uuid;
  v_count integer;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_terms text;
  v_batch_id uuid;
  v_month_key text;
  v_seq integer;
  v_number text;
  v_constraint text;
  v_actor_name text := btrim(coalesce(p_actor_name, ''));
begin
  -- a. The key is required. A second request with the same key waits here for the first to finish,
  --    then finds its voucher and answers as a replay (two sessions, one key, one voucher).
  if v_key = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'create_key is required');
  end if;
  perform pg_advisory_xact_lock(hashtext('voucher-create-key:' || v_key));

  select * into v_existing from vouchers where create_key = v_key;
  if found then
    return jsonb_build_object('success', true, 'replay', true, 'voucher', to_jsonb(v_existing));
  end if;

  -- b. Validation.
  if p_source is null or p_source not in ('foh', 'management') then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'source must be foh or management');
  end if;
  if v_actor_name = '' then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'actor_name is required');
  end if;
  if p_london_today is null then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'london_today is required');
  end if;
  if p_expiry_date is null or p_expiry_date < p_london_today or p_expiry_date > p_london_today + 90 then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'The use by date must be from today to 90 days ahead');
  end if;
  if p_daily_limit is null or p_daily_limit < 1 then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'daily_limit must be at least 1');
  end if;

  v_label := nullif(btrim(coalesce(p_won_at_label, '')), '');
  if v_label is null and p_event_id is not null then
    select e.name, e.date into v_event_name, v_event_date from events e where e.id = p_event_id;
    if v_event_name is not null and btrim(v_event_name) <> '' then
      v_label := case
        when v_event_date is null then btrim(v_event_name)
        else btrim(v_event_name) || ', ' || to_char(v_event_date, 'FMDD FMMonth YYYY')
      end;
    end if;
  end if;
  if v_label is null then
    return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
      'message', 'Pick an event or type where the voucher was won');
  end if;

  -- c. Type and customer.
  select * into v_type from voucher_types where id = p_type_id;
  if not found then
    return jsonb_build_object('success', false, 'error_code', 'NOT_FOUND', 'current_status', null,
      'message', 'That voucher type could not be found');
  end if;
  if not v_type.active or v_type.digital_only or v_type.slip_text is null then
    return jsonb_build_object('success', false, 'error_code', 'TYPE_NOT_PRINTABLE', 'current_status', null,
      'message', 'This voucher type cannot be printed on the till yet.');
  end if;
  if p_customer_id is null or not exists (select 1 from customers where id = p_customer_id) then
    return jsonb_build_object('success', false, 'error_code', 'NOT_FOUND', 'current_status', null,
      'message', 'That customer could not be found');
  end if;

  -- d. The approver. From the till: a current employee holding an enabled manager till role. A
  --    current employee is Active, or Started Separation up to and including the last working day
  --    (src/lib/employees/current-staff.ts); no last working day recorded counts as current.
  if p_source = 'foh' then
    select e.* into v_approver
      from employees e
      join till_staff_access a on a.employee_id = e.employee_id
     where e.employee_id = p_approver_employee_id
       and a.is_enabled
       and a.till_role = 'manager'
       and e.status in ('Active', 'Started Separation')
       and not (e.status = 'Started Separation'
                and e.employment_end_date is not null
                and e.employment_end_date < p_london_today);
    if p_approver_employee_id is null or not found then
      return jsonb_build_object('success', false, 'error_code', 'NOT_MANAGER', 'current_status', null,
        'message', 'Only a manager can approve this.');
    end if;
    v_approver_name := coalesce(
      nullif(btrim(coalesce(p_approver_name, '')), ''),
      nullif(btrim(coalesce(v_approver.first_name, '') || ' ' || coalesce(v_approver.last_name, '')), ''),
      'Manager');
  else
    if p_approver_user_id is null then
      return jsonb_build_object('success', false, 'error_code', 'VALIDATION_ERROR', 'current_status', null,
        'message', 'approver_user_id is required');
    end if;
    v_approver_name := coalesce(nullif(btrim(coalesce(p_approver_name, '')), ''), v_actor_name);
  end if;

  -- e. The daily limit: every voucher this person approved on the London day, at the till and in AMS
  --    together (spec decision 2), whatever its status now. A till manager and an AMS user are one
  --    person when employees.auth_user_id links them. The lock is on the person (their AMS user when
  --    they have one), so two sessions for one approver, from either place, count one after the other.
  if p_source = 'foh' then
    v_approver_emp := p_approver_employee_id;
    select e.auth_user_id into v_approver_user from employees e where e.employee_id = p_approver_employee_id;
  else
    v_approver_user := p_approver_user_id;
  end if;
  v_approver_lock := coalesce('u:' || v_approver_user::text, 'e:' || v_approver_emp::text);
  perform pg_advisory_xact_lock(hashtext('voucher-approver:' || v_approver_lock));

  v_day_start := p_london_today::timestamp at time zone 'Europe/London';
  v_day_end := (p_london_today + 1)::timestamp at time zone 'Europe/London';
  select count(*) into v_count from vouchers v
   where v.created_at >= v_day_start and v.created_at < v_day_end
     and ((v_approver_emp is not null and v.approved_by_employee_id = v_approver_emp)
       or (v_approver_user is not null and v.approved_by_user_id = v_approver_user)
       or (v_approver_user is not null and v.approved_by_employee_id in
             (select e.employee_id from employees e where e.auth_user_id = v_approver_user)));
  if v_count >= p_daily_limit then
    return jsonb_build_object('success', false, 'error_code', 'DAILY_LIMIT', 'current_status', null,
      'message', format('That manager has approved %s vouchers today, the most allowed. Ask another manager.', p_daily_limit));
  end if;

  -- f. The day's slip batch for this type: ready, made on the London day, carrying the newest
  --    terms and the live type as it is now. Anything else starts a new one. Two approvers
  --    arriving together are serialised on type and day.
  select version into v_terms from terms_versions order by effective_from desc, created_at desc limit 1;
  if v_terms is null then
    raise exception 'No terms version is seeded; cannot issue vouchers';
  end if;

  perform pg_advisory_xact_lock(hashtext('voucher-slip-batch:' || p_type_id || ':' || p_london_today::text));
  select id into v_batch_id from voucher_batches
   where slip
     and pdf_status = 'ready'
     and (created_at at time zone 'Europe/London')::date = p_london_today
     and terms_version = v_terms
     and type_definitions -> p_type_id = to_jsonb(v_type)
   order by created_at
   limit 1;

  if v_batch_id is null then
    insert into voucher_batches (created_by, created_by_name, note, terms_version, type_definitions,
                                 total_count, pdf_status, slip)
    values (null, 'Receipt printer slips', 'Made on demand and printed on the receipt printer', v_terms,
            jsonb_build_object(p_type_id, to_jsonb(v_type)), 0, 'ready', true)
    returning id into v_batch_id;
  end if;

  -- g and h. The number, the voucher and its events. In their own block so that a lost race on
  --    the key (which the key lock above makes impossible in practice) rolls the number and the
  --    batch count back with the failed insert and answers as a replay.
  begin
    v_month_key := to_char(now() at time zone 'Europe/London', 'YYMM');
    insert into voucher_number_counters (month_key, last_seq)
    values (v_month_key, 1)
    on conflict (month_key) do update set last_seq = voucher_number_counters.last_seq + 1
    returning last_seq into v_seq;
    if v_seq > 9999 then
      raise exception 'Voucher numbers exhausted for month % (maximum 9999)', v_month_key;
    end if;
    v_number := 'AN-' || v_month_key || '-' || lpad(v_seq::text, 4, '0');

    insert into vouchers (voucher_number, type_id, batch_id, status, value_pence, terms_version,
                          issued_at, issued_by, issued_by_name, issued_by_user_id, event_id,
                          won_at_label, expiry_date, customer_id, create_key,
                          approved_by_employee_id, approved_by_user_id, approved_by_name)
    values (v_number, v_type.id, v_batch_id, 'issued', v_type.value_pence, v_terms,
            now(), p_actor_employee_id, v_actor_name, p_actor_user_id, p_event_id,
            v_label, p_expiry_date, p_customer_id, v_key,
            case when p_source = 'foh' then p_approver_employee_id end,
            case when p_source = 'management' then p_approver_user_id end,
            v_approver_name)
    returning * into v_voucher;

    update voucher_batches set total_count = total_count + 1 where id = v_batch_id;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint is distinct from 'vouchers_create_key_key' then
      raise;
    end if;
    select * into v_existing from vouchers where create_key = v_key;
    return jsonb_build_object('success', true, 'replay', true, 'voucher', to_jsonb(v_existing));
  end;

  insert into voucher_events (voucher_id, action, actor_user_id, actor_employee_id, actor_name, source, detail) values
    (v_voucher.id, 'generated', p_actor_user_id, p_actor_employee_id, v_actor_name, p_source,
     jsonb_build_object('batch_id', v_batch_id, 'voucher_number', v_number, 'slip', true,
                        'create_key', v_key)),
    (v_voucher.id, 'issued', p_actor_user_id, p_actor_employee_id, v_actor_name, p_source,
     jsonb_strip_nulls(jsonb_build_object(
       'event_id', p_event_id,
       'won_at_label', v_label,
       'expiry_date', p_expiry_date,
       'customer_id', p_customer_id,
       'create_key', v_key,
       'slip', true,
       'approver_employee_id', case when p_source = 'foh' then p_approver_employee_id end,
       'approver_user_id', case when p_source = 'management' then p_approver_user_id end)));

  perform voucher_reminders_recompute(v_voucher.id);

  return jsonb_build_object('success', true, 'replay', false, 'voucher', to_jsonb(v_voucher));
end;
$function$;

revoke all on function public.voucher_create_issued(text, uuid, uuid, text, date, date, text, uuid, uuid, text, uuid, uuid, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.voucher_create_issued(text, uuid, uuid, text, date, date, text, uuid, uuid, text, uuid, uuid, text, text, integer)
  to service_role;

commit;
