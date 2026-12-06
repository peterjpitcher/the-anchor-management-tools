-- NOT APPLIED. Files only (LA14). Apply only when Peter approves, together with removing the
-- min(0) on sales_breakdowns.amount_pence in src/lib/till/cashup.ts.
--
-- A day with more refunds than sales has a negative sales figure. The check from
-- 20260701000007_greene_king_pnl_benchmark.sql (amount >= 0) makes that write fail whole.
-- Until this is applied the till route refuses a negative sales amount with a 422.
ALTER TABLE public.cashup_sales_breakdowns
  DROP CONSTRAINT IF EXISTS cashup_sales_breakdowns_amount_check;
