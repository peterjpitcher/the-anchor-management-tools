-- Finance / invoices review fix I19 (22 December 2026). Apply only after approval of this exact SQL.
--
-- invoices.invoice_number and quotes.quote_number have never had a unique constraint in the
-- migrations; both come from get_and_increment_invoice_series, so a duplicate would only come
-- from a bug or a hand edit, but nothing stopped one. This adds a unique index on each, guarded:
--   - if a unique index or constraint on exactly that column already exists, nothing is done;
--   - if duplicates exist, nothing is created and a WARNING lists every duplicated number, so
--     they can be resolved by hand and this migration run again. The migration does not fail.
-- Soft-deleted invoices are included: a number is never reused.
-- Re-runnable.

SET lock_timeout = '5s';

DO $$
DECLARE
  v_target record;
  v_has_unique boolean;
  v_dupes text;
BEGIN
  FOR v_target IN
    SELECT * FROM (VALUES
      ('invoices', 'invoice_number', 'invoices_invoice_number_unique'),
      ('quotes', 'quote_number', 'quotes_quote_number_unique')
    ) AS t(tbl, col, idx)
  LOOP
    SELECT EXISTS (
      SELECT 1
      FROM pg_index ix
      JOIN pg_class c ON c.oid = ix.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ix.indkey[0]
      WHERE n.nspname = 'public'
        AND c.relname = v_target.tbl
        AND ix.indisunique
        AND ix.indnkeyatts = 1
        AND ix.indpred IS NULL
        AND a.attname = v_target.col
    ) INTO v_has_unique;

    IF v_has_unique THEN
      RAISE NOTICE '%.% already unique, nothing to do', v_target.tbl, v_target.col;
      CONTINUE;
    END IF;

    EXECUTE format(
      'SELECT string_agg(format(''%%s (x%%s)'', %1$I, n), '', '' ORDER BY %1$I)
         FROM (SELECT %1$I, count(*) AS n FROM public.%2$I GROUP BY %1$I HAVING count(*) > 1) d',
      v_target.col, v_target.tbl
    ) INTO v_dupes;

    IF v_dupes IS NOT NULL THEN
      RAISE WARNING 'Not adding a unique index on %.%: duplicate numbers %', v_target.tbl, v_target.col, v_dupes;
      CONTINUE;
    END IF;

    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON public.%I (%I)', v_target.idx, v_target.tbl, v_target.col);
    RAISE NOTICE 'Added unique index % on %.%', v_target.idx, v_target.tbl, v_target.col;
  END LOOP;
END;
$$;

RESET lock_timeout;
