-- Behavioural proof for the finance / invoices RPC fixes of 22 December 2026
-- (20261222100100_finance_invoices_rpc_fixes.sql and 20261222100200_finance_invoices_unique_numbers.sql).
--
-- Isolated PostgreSQL harness only. Never run it against a linked database. It builds bare
-- stand-ins for the tables and helpers the functions read, then applies the REAL migrations, so
-- the rules asserted come from supabase/migrations. Run by scripts/testing/booking-sql-suites-postgres.py.

\set ON_ERROR_STOP on

DO $$ BEGIN CREATE ROLE anon;          EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role;  EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;

-- Every call in this harness is the trusted server path.
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);
CREATE FUNCTION public.assert_rpc_permission(p_module text, p_action text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE FUNCTION public.user_has_permission(p_user_id uuid, p_module text, p_action text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;

CREATE TABLE public.invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number varchar(50) NOT NULL,
  vendor_id uuid,
  invoice_date date NOT NULL DEFAULT CURRENT_DATE,
  due_date date NOT NULL,
  reference varchar(200),
  status varchar(20) DEFAULT 'draft',
  invoice_discount_percentage numeric(5,2) DEFAULT 0,
  subtotal_amount numeric(10,2) DEFAULT 0,
  discount_amount numeric(10,2) DEFAULT 0,
  vat_amount numeric(10,2) DEFAULT 0,
  total_amount numeric(10,2) DEFAULT 0,
  paid_amount numeric(10,2) DEFAULT 0,
  notes text, internal_notes text,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
  deleted_at timestamptz, deleted_by uuid
);
CREATE TABLE public.invoice_line_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  catalog_item_id uuid, description text NOT NULL,
  quantity numeric, unit_price numeric, discount_percentage numeric, vat_rate numeric,
  display_order integer NOT NULL DEFAULT 0,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE public.quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_number varchar(50) NOT NULL,
  vendor_id uuid,
  quote_date date NOT NULL DEFAULT CURRENT_DATE,
  valid_until date NOT NULL,
  reference varchar(200),
  status varchar(20) DEFAULT 'draft',
  quote_discount_percentage numeric(5,2) DEFAULT 0,
  subtotal_amount numeric(10,2) DEFAULT 0,
  discount_amount numeric(10,2) DEFAULT 0,
  vat_amount numeric(10,2) DEFAULT 0,
  total_amount numeric(10,2) DEFAULT 0,
  notes text, internal_notes text,
  converted_to_invoice_id uuid,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
);
CREATE TABLE public.quote_line_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES public.quotes(id) ON DELETE CASCADE,
  catalog_item_id uuid, description text NOT NULL,
  quantity numeric, unit_price numeric, discount_percentage numeric, vat_rate numeric,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE public.credit_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  credit_note_number text NOT NULL UNIQUE,
  invoice_id uuid, vendor_id uuid,
  amount_ex_vat numeric, vat_rate numeric, amount_inc_vat numeric,
  reason text, status text, created_by uuid
);
CREATE TABLE public.invoice_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES public.invoices(id),
  payment_date date NOT NULL, amount numeric NOT NULL
);
CREATE TABLE public.invoice_series (series_code text PRIMARY KEY, current_sequence integer DEFAULT 0);
INSERT INTO public.invoice_series VALUES ('INV', 0);
CREATE FUNCTION public.get_and_increment_invoice_series(p_series_code text)
RETURNS TABLE(next_sequence integer) LANGUAGE sql AS $$
  UPDATE public.invoice_series SET current_sequence = current_sequence + 1
   WHERE series_code = p_series_code RETURNING current_sequence
$$;
CREATE FUNCTION public.lock_invoice_settlement(p_invoice_id uuid) RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
CREATE FUNCTION public.invoice_effective_amount(p_invoice_id uuid) RETURNS numeric LANGUAGE sql AS $$
  SELECT total_amount FROM public.invoices WHERE id = p_invoice_id
$$;

\ir ../../supabase/migrations/20261222100100_finance_invoices_rpc_fixes.sql
\ir ../../supabase/migrations/20261222100200_finance_invoices_unique_numbers.sql

-- I1: VAT rate on (subtotal - discount); numbering by numeric suffix.
DO $$
DECLARE
  v_inv uuid;
  v_year text := extract(year from timezone('Europe/London', now()))::integer::text;
  r record;
BEGIN
  -- £100 subtotal, 10% discount, £18 VAT (20% of £90), total £108.
  INSERT INTO public.invoices (invoice_number, due_date, subtotal_amount, discount_amount, vat_amount, total_amount, status)
  VALUES ('INV-CN1', CURRENT_DATE, 100, 10, 18, 108, 'sent') RETURNING id INTO v_inv;
  INSERT INTO public.credit_notes (credit_note_number, status) VALUES
    ('CN-' || v_year || '-999', 'issued'), ('CN-' || v_year || '-1000', 'issued');

  SELECT * INTO r FROM public.create_credit_note_atomic(v_inv, 10, 'test', gen_random_uuid());
  IF r.amount_inc_vat <> 12.00 THEN RAISE EXCEPTION 'I1 credit inc VAT %, expected 12.00', r.amount_inc_vat; END IF;
  IF r.credit_note_number <> 'CN-' || v_year || '-1001' THEN RAISE EXCEPTION 'I1 number %, expected -1001', r.credit_note_number; END IF;
  IF (SELECT vat_rate FROM public.credit_notes WHERE id = r.id) <> 20 THEN RAISE EXCEPTION 'I1 vat rate not 20'; END IF;
END $$;

-- I4: display_order follows the order given, on create, update and convert.
DO $$
DECLARE
  v_json jsonb; v_inv uuid; v_quote uuid; v_orders text;
BEGIN
  v_json := public.create_invoice_transaction(
    jsonb_build_object('invoice_number','INV-ORD1','due_date',CURRENT_DATE::text,'invoice_date',CURRENT_DATE::text,'status','draft',
      'subtotal_amount',3,'discount_amount',0,'vat_amount',0,'total_amount',3,'invoice_discount_percentage',0),
    '[{"description":"A","quantity":1,"unit_price":1,"discount_percentage":0,"vat_rate":0},
      {"description":"B","quantity":1,"unit_price":1,"discount_percentage":0,"vat_rate":0},
      {"description":"C","quantity":1,"unit_price":1,"discount_percentage":0,"vat_rate":0}]');
  v_inv := (v_json->>'id')::uuid;
  SELECT string_agg(description || display_order, ',' ORDER BY display_order) INTO v_orders FROM public.invoice_line_items WHERE invoice_id = v_inv;
  IF v_orders <> 'A1,B2,C3' THEN RAISE EXCEPTION 'I4 create order %', v_orders; END IF;

  PERFORM public.update_invoice_with_line_items(v_inv, '{}'::jsonb,
    '[{"description":"Z","quantity":1,"unit_price":1},{"description":"Y","quantity":1,"unit_price":1}]');
  SELECT string_agg(description || display_order, ',' ORDER BY display_order) INTO v_orders FROM public.invoice_line_items WHERE invoice_id = v_inv;
  IF v_orders <> 'Z1,Y2' THEN RAISE EXCEPTION 'I4 update order %', v_orders; END IF;

  INSERT INTO public.quotes (quote_number, valid_until, status) VALUES ('QTE-1', CURRENT_DATE + 30, 'accepted') RETURNING id INTO v_quote;
  INSERT INTO public.quote_line_items (quote_id, description, quantity, unit_price, created_at) VALUES
    (v_quote, 'first', 1, 1, now() - interval '2 minutes'), (v_quote, 'second', 1, 1, now() - interval '1 minute');
  v_json := public.convert_quote_to_invoice_atomic(v_quote, CURRENT_DATE, CURRENT_DATE + 30);
  SELECT string_agg(description || display_order, ',' ORDER BY display_order) INTO v_orders
    FROM public.invoice_line_items WHERE invoice_id = (v_json->'invoice'->>'id')::uuid;
  IF v_orders <> 'first1,second2' THEN RAISE EXCEPTION 'I4 convert order %', v_orders; END IF;
END $$;

-- I8: summary figures.
DO $$
DECLARE
  r record; v_paid uuid; v_today date := (now() AT TIME ZONE 'Europe/London')::date;
BEGIN
  DELETE FROM public.invoice_line_items; DELETE FROM public.credit_notes; DELETE FROM public.invoice_payments; DELETE FROM public.invoices;
  INSERT INTO public.invoices (invoice_number, due_date, total_amount, paid_amount, status) VALUES
    ('D1', v_today + 10, 50, 0, 'draft'),             -- draft: not outstanding
    ('S1', v_today + 10, 100, 0, 'sent'),             -- outstanding, not overdue
    ('S2', v_today - 1, 200, 0, 'sent'),              -- overdue though stored as sent
    ('P1', v_today - 5, 300, 100, 'partially_paid'),  -- overdue, £200 left
    ('V1', v_today - 5, 400, 0, 'void');
  INSERT INTO public.invoices (invoice_number, due_date, total_amount, paid_amount, status, invoice_date)
    VALUES ('PD', v_today, 80, 80, 'paid', v_today - 400) RETURNING id INTO v_paid;
  INSERT INTO public.invoice_payments (invoice_id, payment_date, amount) VALUES
    (v_paid, v_today, 80),
    ((SELECT id FROM public.invoices WHERE invoice_number = 'P1'), v_today, 100),
    (v_paid, (date_trunc('month', v_today) - interval '1 day')::date, 5);  -- last month

  SELECT * INTO r FROM public.get_invoice_summary_stats();
  IF r.total_outstanding <> 500 THEN RAISE EXCEPTION 'I8 outstanding %', r.total_outstanding; END IF;
  IF r.count_outstanding <> 3 THEN RAISE EXCEPTION 'I8 count outstanding %', r.count_outstanding; END IF;
  IF r.total_overdue <> 400 THEN RAISE EXCEPTION 'I8 overdue %', r.total_overdue; END IF;
  IF r.count_overdue <> 2 THEN RAISE EXCEPTION 'I8 count overdue %', r.count_overdue; END IF;
  IF r.total_draft <> 50 OR r.count_draft <> 1 THEN RAISE EXCEPTION 'I8 draft % %', r.total_draft, r.count_draft; END IF;
  IF r.total_this_month <> 180 THEN RAISE EXCEPTION 'I8 this month %', r.total_this_month; END IF;
END $$;

-- I10: quote and lines in one transaction; refused once converted.
DO $$
DECLARE v_quote uuid; v_lines integer; v_total numeric;
BEGIN
  INSERT INTO public.quotes (quote_number, valid_until, status) VALUES ('QTE-2', CURRENT_DATE + 30, 'sent') RETURNING id INTO v_quote;
  INSERT INTO public.quote_line_items (quote_id, description, quantity, unit_price) VALUES (v_quote, 'old', 1, 1);
  PERFORM public.update_quote_with_line_items(v_quote,
    jsonb_build_object('vendor_id', NULL, 'quote_date', CURRENT_DATE::text, 'valid_until', (CURRENT_DATE + 14)::text,
      'subtotal_amount', 20, 'discount_amount', 0, 'vat_amount', 4, 'total_amount', 24, 'quote_discount_percentage', 0),
    '[{"description":"new A","quantity":1,"unit_price":10,"vat_rate":20},{"description":"new B","quantity":1,"unit_price":10,"vat_rate":20}]');
  SELECT count(*) INTO v_lines FROM public.quote_line_items WHERE quote_id = v_quote AND description LIKE 'new%';
  SELECT total_amount INTO v_total FROM public.quotes WHERE id = v_quote;
  IF v_lines <> 2 OR v_total <> 24 OR EXISTS (SELECT 1 FROM public.quote_line_items WHERE quote_id = v_quote AND description = 'old') THEN
    RAISE EXCEPTION 'I10 update wrong: lines % total %', v_lines, v_total;
  END IF;

  UPDATE public.quotes SET converted_to_invoice_id = gen_random_uuid() WHERE id = v_quote;
  BEGIN
    PERFORM public.update_quote_with_line_items(v_quote, '{}'::jsonb, '[{"description":"x"}]');
    RAISE EXCEPTION 'I10 converted quote was edited';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'quote_not_editable' THEN RAISE; END IF;
  END;
END $$;

-- I19: unique numbers added (no duplicates here) and enforced.
DO $$
BEGIN
  BEGIN
    INSERT INTO public.invoices (invoice_number, due_date) VALUES ('S1', CURRENT_DATE);
    RAISE EXCEPTION 'I19 duplicate invoice number accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;

\echo 'finance-invoices-rpc-fixes: all assertions passed'
