-- Customer list search and ordering indexes (customers section review, 19 December 2026).
--
-- Applied to production on 22 December 2026 via prod-migrate (production version 20261222080538), with Peter's approval.
--
-- The customer list (getCustomerList in src/app/actions/customers.ts) searches with
-- `ilike '%term%'` on first_name, last_name, email and mobile_number, OR-ed together, and runs
-- the same filter for the total and both SMS tab counts. A leading wildcard cannot use a btree,
-- so each search is a sequential scan of customers, three or four times over. Trigram GIN
-- indexes let Postgres answer each ilike clause with a bitmap index scan and OR the results.
--
-- The unfiltered list orders by first_name, last_name, id with is_placeholder = false on every
-- read; the partial btree matches that filter and order, so a page is an index range read
-- instead of a sort of every real customer.
--
-- pg_trgm is already installed and lives in the `extensions` schema (moved there by
-- 20260708000009_fix_supabase_lints.sql; first created by 20260701000010). The CREATE below is a
-- no-op on production and keeps a fresh database working. The operator class is
-- schema-qualified so the build does not depend on the session's search_path.
--
-- Additive only: no data, grants or functions change. Plain CREATE INDEX, not CONCURRENTLY:
-- the migration runner wraps each file in a transaction and CONCURRENTLY cannot run inside one
-- (the same choice as 20260817120100 and 20261118185130). The build takes a write lock on
-- customers for its duration. Check `select count(*) from customers` before applying (not
-- checked when drafting: no database access); at tens of thousands of rows the build is a
-- second or two, but run it outside service hours to be safe.

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

CREATE INDEX IF NOT EXISTS idx_customers_first_name_trgm
  ON public.customers USING gin (first_name extensions.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_customers_last_name_trgm
  ON public.customers USING gin (last_name extensions.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_customers_email_trgm
  ON public.customers USING gin (email extensions.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_customers_mobile_number_trgm
  ON public.customers USING gin (mobile_number extensions.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_customers_list_order
  ON public.customers (first_name, last_name, id)
  WHERE is_placeholder = false;
