-- Receipts finance review (December 2026).
--
-- 1. Monthly insights counted Amex spend twice. Amex purchases are held line by line from the
--    Amex statement; paying the card off then shows again as a "PAYMENT RECEIVED" / "CREDIT FOR"
--    line on the Amex statement (money in) and as a payment out to American Express on the bank
--    statement. get_receipt_monthly_summary, get_receipt_monthly_category_breakdown and
--    get_receipt_monthly_income_breakdown summed every row. They now leave out both sides of
--    each settlement, using the same rule as src/lib/receipts/card-settlement.ts (keep the two
--    in step): every Amex payment line, and each bank payment naming American Express that an
--    unused Amex payment line of exactly the same amount matches between 3 days before and
--    10 days after it (closest first). A bank payment to Amex with no matching Amex line stays in.
--
-- 2. save_pl_values: the P&L targets and manual actuals screen saved with an upsert and then
--    separate deletes, so a failure part-way left half a save. One function now does both in one
--    transaction and returns the old and new value of each changed row for the audit log.
--
-- Bodies are derived from the latest definitions: get_receipt_monthly_summary and
-- get_receipt_monthly_income_breakdown from 20260701000010_receipts_v2_foundations.sql (SECURITY
-- DEFINER, search_path pinned to public, pg_catalog by 20260527062350), and
-- get_receipt_monthly_category_breakdown from the squashed baseline (security invoker,
-- search_path pinned by 20260527062350). Grants restated as in 20260711000000 and
-- 20261001190000: service_role only.

-- ---------------------------------------------------------------------------
-- The ids of every receipt_transactions row that is one side of paying off the Amex card.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_receipt_card_settlement_ids()
RETURNS TABLE (transaction_id UUID)
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_bank RECORD;
  v_match UUID;
  v_used UUID[] := ARRAY[]::UUID[];
BEGIN
  -- Every Amex payment line.
  RETURN QUERY
    SELECT rt.id
    FROM public.receipt_transactions rt
    WHERE rt.source_type::text = 'amex'
      AND (
        UPPER(BTRIM(COALESCE(rt.details, ''))) LIKE 'PAYMENT RECEIVED%'
        OR UPPER(BTRIM(COALESCE(rt.details, ''))) LIKE 'CREDIT FOR%'
      );

  -- Each bank payment to Amex that an unused Amex payment line of the same amount matches.
  FOR v_bank IN
    SELECT rt.id, rt.transaction_date, ROUND(rt.amount_out * 100) AS pence
    FROM public.receipt_transactions rt
    WHERE COALESCE(rt.source_type::text, 'bank') = 'bank'
      AND rt.transaction_date IS NOT NULL
      AND COALESCE(rt.amount_out, 0) > 0
      AND COALESCE(rt.details, '') ~* '(AMERICAN\s*EXP|\mAMEX\M)'
    ORDER BY rt.transaction_date, rt.id
  LOOP
    SELECT a.id
    INTO v_match
    FROM public.receipt_transactions a
    WHERE a.source_type::text = 'amex'
      AND (
        UPPER(BTRIM(COALESCE(a.details, ''))) LIKE 'PAYMENT RECEIVED%'
        OR UPPER(BTRIM(COALESCE(a.details, ''))) LIKE 'CREDIT FOR%'
      )
      AND a.transaction_date IS NOT NULL
      AND COALESCE(a.amount_in, 0) > 0
      AND ROUND(a.amount_in * 100) = v_bank.pence
      AND a.transaction_date BETWEEN v_bank.transaction_date - 3 AND v_bank.transaction_date + 10
      AND NOT (a.id = ANY (v_used))
    ORDER BY ABS(a.transaction_date - v_bank.transaction_date), a.transaction_date, a.id
    LIMIT 1;

    IF v_match IS NOT NULL THEN
      v_used := v_used || v_match;
      transaction_id := v_bank.id;
      RETURN NEXT;
    END IF;
    v_match := NULL;
  END LOOP;
END;
$$;

COMMENT ON FUNCTION public.get_receipt_card_settlement_ids() IS
  'Both sides of paying off the Amex card (Amex payment lines and the matching bank payments). Same rule as src/lib/receipts/card-settlement.ts.';

REVOKE ALL ON FUNCTION public.get_receipt_card_settlement_ids() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_receipt_card_settlement_ids() TO service_role;

-- ---------------------------------------------------------------------------
-- get_receipt_monthly_summary
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_receipt_monthly_summary(limit_months INTEGER DEFAULT 12)
RETURNS TABLE (
  month_start DATE,
  total_income NUMERIC(14, 2),
  total_outgoing NUMERIC(14, 2),
  top_income JSONB,
  top_outgoing JSONB
) AS $$
  WITH settlement AS MATERIALIZED (
    SELECT transaction_id FROM public.get_receipt_card_settlement_ids()
  ),
  tx AS (
    SELECT
      rt.*,
      COALESCE(NULLIF(BTRIM(rv.canonical_name), ''), NULLIF(BTRIM(rr.set_vendor_name), ''), NULLIF(BTRIM(rt.vendor_name), ''), 'Uncategorised') AS vendor_label
    FROM public.receipt_transactions rt
    LEFT JOIN public.receipt_vendors rv ON rv.id = rt.vendor_id
    LEFT JOIN public.receipt_rules rr ON rr.id = rt.vendor_rule_id
    WHERE NOT EXISTS (SELECT 1 FROM settlement s WHERE s.transaction_id = rt.id)
  ),
  month_series AS (
    SELECT DISTINCT date_trunc('month', transaction_date)::date AS month_start
    FROM tx
    WHERE transaction_date IS NOT NULL
    ORDER BY month_start DESC
    LIMIT GREATEST(limit_months, 1)
  ),
  month_totals AS (
    SELECT
      date_trunc('month', transaction_date)::date AS month_start,
      SUM(COALESCE(amount_in, 0))::NUMERIC(14, 2) AS total_income,
      SUM(COALESCE(amount_out, 0))::NUMERIC(14, 2) AS total_outgoing
    FROM tx
    GROUP BY 1
  ),
  income_ranked AS (
    SELECT
      date_trunc('month', transaction_date)::date AS month_start,
      vendor_label AS label,
      SUM(COALESCE(amount_in, 0))::NUMERIC(14, 2) AS total_amount,
      ROW_NUMBER() OVER (
        PARTITION BY date_trunc('month', transaction_date)::date
        ORDER BY SUM(COALESCE(amount_in, 0)) DESC
      ) AS rn
    FROM tx
    WHERE COALESCE(amount_in, 0) > 0
    GROUP BY 1, label
  ),
  outgoing_ranked AS (
    SELECT
      date_trunc('month', transaction_date)::date AS month_start,
      vendor_label AS label,
      SUM(COALESCE(amount_out, 0))::NUMERIC(14, 2) AS total_amount,
      ROW_NUMBER() OVER (
        PARTITION BY date_trunc('month', transaction_date)::date
        ORDER BY SUM(COALESCE(amount_out, 0)) DESC
      ) AS rn
    FROM tx
    WHERE COALESCE(amount_out, 0) > 0
    GROUP BY 1, label
  )
  SELECT
    ms.month_start,
    COALESCE(mt.total_income, 0)::NUMERIC(14, 2) AS total_income,
    COALESCE(mt.total_outgoing, 0)::NUMERIC(14, 2) AS total_outgoing,
    (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('label', label, 'amount', total_amount) ORDER BY total_amount DESC), '[]'::jsonb)
      FROM income_ranked
      WHERE month_start = ms.month_start AND rn <= 3
    ) AS top_income,
    (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('label', label, 'amount', total_amount) ORDER BY total_amount DESC), '[]'::jsonb)
      FROM outgoing_ranked
      WHERE month_start = ms.month_start AND rn <= 3
    ) AS top_outgoing
  FROM month_series ms
  LEFT JOIN month_totals mt ON mt.month_start = ms.month_start
  ORDER BY ms.month_start DESC;
$$ LANGUAGE SQL STABLE SECURITY DEFINER SET search_path = public, pg_catalog;

REVOKE ALL ON FUNCTION public.get_receipt_monthly_summary(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_receipt_monthly_summary(INTEGER) TO service_role;

-- ---------------------------------------------------------------------------
-- get_receipt_monthly_income_breakdown
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_receipt_monthly_income_breakdown(
  limit_months INTEGER DEFAULT 12,
  top_sources INTEGER DEFAULT 6
)
RETURNS TABLE (
  month_start DATE,
  source TEXT,
  total_income NUMERIC(14, 2)
) AS $$
  WITH settlement AS MATERIALIZED (
    SELECT transaction_id FROM public.get_receipt_card_settlement_ids()
  ),
  tx AS (
    SELECT
      rt.*,
      COALESCE(NULLIF(BTRIM(rv.canonical_name), ''), NULLIF(BTRIM(rr.set_vendor_name), ''), NULLIF(BTRIM(rt.vendor_name), ''), 'Uncategorised') AS vendor_label
    FROM public.receipt_transactions rt
    LEFT JOIN public.receipt_vendors rv ON rv.id = rt.vendor_id
    LEFT JOIN public.receipt_rules rr ON rr.id = rt.vendor_rule_id
    WHERE NOT EXISTS (SELECT 1 FROM settlement s WHERE s.transaction_id = rt.id)
  ),
  month_series AS (
    SELECT DISTINCT date_trunc('month', transaction_date)::date AS month_start
    FROM tx
    WHERE transaction_date IS NOT NULL
    ORDER BY month_start DESC
    LIMIT GREATEST(limit_months, 1)
  ),
  base AS (
    SELECT
      date_trunc('month', transaction_date)::date AS month_start,
      vendor_label AS source,
      SUM(COALESCE(amount_in, 0))::NUMERIC(14, 2) AS total_income
    FROM tx
    WHERE transaction_date IS NOT NULL
      AND COALESCE(amount_in, 0) > 0
    GROUP BY 1, 2
  ),
  ranked AS (
    SELECT
      source,
      SUM(total_income) AS total_value,
      ROW_NUMBER() OVER (ORDER BY SUM(total_income) DESC) AS rn
    FROM base
    WHERE month_start IN (SELECT month_start FROM month_series)
    GROUP BY source
  ),
  top AS (
    SELECT source
    FROM ranked
    WHERE rn <= GREATEST(top_sources, 1)
  ),
  aggregated AS (
    SELECT
      b.month_start,
      CASE WHEN t.source IS NOT NULL THEN b.source ELSE 'Other' END AS source,
      SUM(b.total_income)::NUMERIC(14, 2) AS total_income
    FROM base b
    LEFT JOIN top t ON t.source = b.source
    WHERE b.month_start IN (SELECT month_start FROM month_series)
    GROUP BY 1, 2
  )
  SELECT
    ms.month_start,
    COALESCE(a.source, 'Other') AS source,
    COALESCE(a.total_income, 0)::NUMERIC(14, 2) AS total_income
  FROM month_series ms
  LEFT JOIN aggregated a ON a.month_start = ms.month_start
  ORDER BY ms.month_start DESC, total_income DESC;
$$ LANGUAGE SQL STABLE SECURITY DEFINER SET search_path = public, pg_catalog;

REVOKE ALL ON FUNCTION public.get_receipt_monthly_income_breakdown(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_receipt_monthly_income_breakdown(INTEGER, INTEGER) TO service_role;

-- ---------------------------------------------------------------------------
-- get_receipt_monthly_category_breakdown (security invoker, as before)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_receipt_monthly_category_breakdown(
  limit_months INTEGER DEFAULT 12,
  top_categories INTEGER DEFAULT 6
)
RETURNS TABLE (
  month_start DATE,
  category TEXT,
  total_outgoing NUMERIC(14, 2)
) AS $$
  WITH settlement AS MATERIALIZED (
    SELECT transaction_id FROM public.get_receipt_card_settlement_ids()
  ),
  tx AS (
    SELECT rt.*
    FROM public.receipt_transactions rt
    WHERE NOT EXISTS (SELECT 1 FROM settlement s WHERE s.transaction_id = rt.id)
  ),
  month_series AS (
    SELECT DISTINCT date_trunc('month', transaction_date)::date AS month_start
    FROM tx
    WHERE transaction_date IS NOT NULL
    ORDER BY month_start DESC
    LIMIT GREATEST(limit_months, 1)
  ),
  base AS (
    SELECT
      date_trunc('month', transaction_date)::date AS month_start,
      COALESCE(NULLIF(TRIM(expense_category::text), ''), 'Uncategorised') AS category,
      SUM(COALESCE(amount_out, 0))::NUMERIC(14, 2) AS total_outgoing
    FROM tx
    WHERE transaction_date IS NOT NULL
      AND COALESCE(amount_out, 0) > 0
    GROUP BY 1, 2
  ),
  ranked AS (
    SELECT
      category,
      SUM(total_outgoing) AS total_value,
      ROW_NUMBER() OVER (ORDER BY SUM(total_outgoing) DESC) AS rn
    FROM base
    WHERE month_start IN (SELECT month_start FROM month_series)
    GROUP BY category
  ),
  top AS (
    SELECT category
    FROM ranked
    WHERE rn <= GREATEST(top_categories, 1)
  ),
  aggregated AS (
    SELECT
      b.month_start,
      CASE WHEN t.category IS NOT NULL THEN b.category ELSE 'Other' END AS category,
      SUM(b.total_outgoing)::NUMERIC(14, 2) AS total_outgoing
    FROM base b
    LEFT JOIN top t ON t.category = b.category
    WHERE b.month_start IN (SELECT month_start FROM month_series)
    GROUP BY 1, 2
  )
  SELECT
    ms.month_start,
    COALESCE(a.category, 'Other') AS category,
    COALESCE(a.total_outgoing, 0)::NUMERIC(14, 2) AS total_outgoing
  FROM month_series ms
  LEFT JOIN aggregated a ON a.month_start = ms.month_start
  ORDER BY ms.month_start DESC, total_outgoing DESC;
$$ LANGUAGE SQL STABLE SET search_path = public, pg_catalog;

REVOKE ALL ON FUNCTION public.get_receipt_monthly_category_breakdown(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_receipt_monthly_category_breakdown(INTEGER, INTEGER) TO service_role;

-- ---------------------------------------------------------------------------
-- save_pl_values: upsert and clear P&L targets or manual actuals in one transaction.
-- p_entries is a JSON array of {"metric": text, "timeframe": '1m'|'3m'|'12m', "value": number|null};
-- a null value clears the row. Returns each row whose value changed, with old and new values.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.save_pl_values(p_table TEXT, p_entries JSONB)
RETURNS TABLE (metric_key TEXT, timeframe TEXT, old_value NUMERIC, new_value NUMERIC)
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_entry RECORD;
  v_old NUMERIC;
BEGIN
  IF p_table NOT IN ('pl_targets', 'pl_manual_actuals') THEN
    RAISE EXCEPTION 'Unknown P&L table: %', p_table;
  END IF;
  IF jsonb_typeof(p_entries) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'P&L entries must be a JSON array';
  END IF;
  IF jsonb_array_length(p_entries) > 200 THEN
    RAISE EXCEPTION 'At most 200 values can be saved at once';
  END IF;

  FOR v_entry IN
    SELECT DISTINCT ON (e->>'metric', e->>'timeframe')
      e->>'metric' AS metric,
      e->>'timeframe' AS tf,
      CASE WHEN jsonb_typeof(e->'value') = 'number' THEN (e->>'value')::NUMERIC ELSE NULL END AS val,
      ord
    FROM jsonb_array_elements(p_entries) WITH ORDINALITY AS t(e, ord)
    ORDER BY e->>'metric', e->>'timeframe', ord DESC
  LOOP
    IF v_entry.metric IS NULL OR v_entry.tf IS NULL THEN
      RAISE EXCEPTION 'Each P&L entry needs a metric and a timeframe';
    END IF;

    IF p_table = 'pl_targets' THEN
      SELECT t.target_value INTO v_old
      FROM public.pl_targets t
      WHERE t.metric_key = v_entry.metric AND t.timeframe = v_entry.tf
      FOR UPDATE;
      IF v_entry.val IS NULL THEN
        DELETE FROM public.pl_targets t WHERE t.metric_key = v_entry.metric AND t.timeframe = v_entry.tf;
      ELSE
        INSERT INTO public.pl_targets AS t (metric_key, timeframe, target_value, updated_at)
        VALUES (v_entry.metric, v_entry.tf, v_entry.val, NOW())
        ON CONFLICT (metric_key, timeframe)
        DO UPDATE SET target_value = EXCLUDED.target_value, updated_at = EXCLUDED.updated_at;
      END IF;
    ELSE
      SELECT m.value INTO v_old
      FROM public.pl_manual_actuals m
      WHERE m.metric_key = v_entry.metric AND m.timeframe = v_entry.tf
      FOR UPDATE;
      IF v_entry.val IS NULL THEN
        DELETE FROM public.pl_manual_actuals m WHERE m.metric_key = v_entry.metric AND m.timeframe = v_entry.tf;
      ELSE
        INSERT INTO public.pl_manual_actuals AS m (metric_key, timeframe, value, updated_at)
        VALUES (v_entry.metric, v_entry.tf, v_entry.val, NOW())
        ON CONFLICT (metric_key, timeframe)
        DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at;
      END IF;
    END IF;

    IF v_old IS DISTINCT FROM v_entry.val THEN
      metric_key := v_entry.metric;
      timeframe := v_entry.tf;
      old_value := v_old;
      new_value := v_entry.val;
      RETURN NEXT;
    END IF;

    v_old := NULL;
  END LOOP;
END;
$$;

COMMENT ON FUNCTION public.save_pl_values(TEXT, JSONB) IS
  'Saves P&L targets or manual actuals (upserts and clears) in one transaction; returns the changed rows with old and new values.';

REVOKE ALL ON FUNCTION public.save_pl_values(TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_pl_values(TEXT, JSONB) TO service_role;
