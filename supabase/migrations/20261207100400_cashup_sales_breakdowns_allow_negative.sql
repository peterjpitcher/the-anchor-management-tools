-- A day with more refunds than sales has a negative sales figure. The check from
-- 20260701000007_greene_king_pnl_benchmark.sql (amount >= 0) makes that write fail whole, so the
-- till's cash-up for such a day could never be stored. This release ships it with the till route's
-- min(0) on sales_breakdowns.amount_pence removed (src/lib/till/cashup.ts), in the order
-- 20261207100000, 100100, 100200, 100300, 100400, 100500, 100600 (LA18).
--
-- The live constraint is cashup_sales_breakdowns_amount_check, CHECK (amount >= 0) (checked by the
-- lead against production). A drop by a wrong name would be silent, so after the drop the migration
-- raises if any check on the amount column that holds it at zero or more is still there.
-- Tested by scripts/testing/cashup-sales-negative-postgres.py.

alter table public.cashup_sales_breakdowns
  drop constraint if exists cashup_sales_breakdowns_amount_check;

do $$
declare
  v_left text;
begin
  select string_agg(c.conname || ': ' || pg_get_constraintdef(c.oid), '; ' order by c.conname)
    into v_left
    from pg_constraint c
   where c.conrelid = 'public.cashup_sales_breakdowns'::regclass
     and c.contype = 'c'
     and pg_get_constraintdef(c.oid) ~* 'amount\s*\)*\s*>=\s*\(*\s*0';

  if v_left is not null then
    raise exception 'cashup_sales_breakdowns still holds amount at zero or more after the drop: %', v_left;
  end if;
end;
$$;
