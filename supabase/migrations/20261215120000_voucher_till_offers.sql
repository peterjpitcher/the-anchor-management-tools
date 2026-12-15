-- L15 part C: what a voucher takes off. Until now every voucher type was plain money, so a "free
-- drink" voucher worth 6.00 pounds took 6.00 off a 6.90 pint and left 90p to pay. A type can now
-- carry an offer (free items, or a percentage, each with a limit, and optionally a free mixer with
-- each free item) which the till reads from the live voucher type, so it applies to cards already
-- printed. The type also says whether the card and the email print the till rules in words.
--
-- Additive only, one transaction, no data change and no existing function replaced. Every existing
-- type gets kind null (its value, as printed), no extras and till_rules_printed true, so nothing
-- about a live voucher changes.
--
-- Safe to run twice: columns are added if missing, each check is dropped if it exists and added
-- again. Each branch of the offer check states its nulls outright: a CHECK passes on NULL, so
-- "kind = 'free' and max_items between 1 and 50" alone would accept a free offer with no limit.
-- The kind is compared with IS NOT DISTINCT FROM for the same reason: with a plain = a null kind makes
-- the free and percent branches NULL, and the whole check would pass a null kind left with a limit.

begin;

alter table public.voucher_types
  add column if not exists till_offer_kind text,
  add column if not exists till_offer_percent smallint,
  add column if not exists till_offer_max_items smallint,
  add column if not exists till_extra_with_category_codes text[] not null default '{}',
  add column if not exists till_extra_product_ids uuid[] not null default '{}',
  add column if not exists till_rules_printed boolean not null default true;

-- Kind null means the value as printed: no percentage, no limit, no extras.
-- free: 1 to 50 items, no percentage. percent: 1 to 100, items null (no limit) or 1 to 50, no extras.
alter table public.voucher_types drop constraint if exists voucher_types_till_offer_shape;
alter table public.voucher_types add constraint voucher_types_till_offer_shape check (
  (
    till_offer_kind is null
    and till_offer_percent is null
    and till_offer_max_items is null
    and cardinality(till_extra_with_category_codes) = 0
    and cardinality(till_extra_product_ids) = 0
  )
  or (
    till_offer_kind is not distinct from 'free'
    and till_offer_percent is null
    and till_offer_max_items is not null
    and till_offer_max_items between 1 and 50
  )
  or (
    till_offer_kind is not distinct from 'percent'
    and till_offer_percent is not null
    and till_offer_percent between 1 and 100
    and (till_offer_max_items is null or till_offer_max_items between 1 and 50)
    and cardinality(till_extra_with_category_codes) = 0
    and cardinality(till_extra_product_ids) = 0
  )
);

-- Extras need both lists or neither.
alter table public.voucher_types drop constraint if exists voucher_types_till_extra_pair;
alter table public.voucher_types add constraint voucher_types_till_extra_pair check (
  (cardinality(till_extra_with_category_codes) = 0) = (cardinality(till_extra_product_ids) = 0)
);

commit;
