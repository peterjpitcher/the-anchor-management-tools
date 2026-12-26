-- Quote lines keep their order (20261226171401_quote_line_display_order.sql), and a quote can be
-- created when quotes.status is plain text (20261226173000_create_quote_status_text.sql).
--
-- Isolated PostgreSQL harness only. Never run it against a linked database. Bare stand-ins for
-- the tables the functions read, then the REAL migrations. Run by
-- scripts/testing/booking-sql-suites-postgres.py.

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


\ir ../../supabase/migrations/20261219130200_update_quote_transaction.sql
\ir ../../supabase/migrations/20261222102029_finance_invoices_rpc_fixes.sql

-- Lines that exist before the change: two saved together (same created_at), one added later.
DO $$
DECLARE v_q uuid;
BEGIN
  INSERT INTO public.quotes (id, quote_number, valid_until)
  VALUES ('00000000-0000-0000-0000-0000000000a1', 'QTE-OLD', CURRENT_DATE + 30) RETURNING id INTO v_q;
  INSERT INTO public.quote_line_items (id, quote_id, description, quantity, unit_price, discount_percentage, vat_rate, created_at) VALUES
    ('00000000-0000-0000-0000-00000000000b', v_q, 'old second', 1, 1, 0, 20, '2026-01-01 10:00'),
    ('00000000-0000-0000-0000-00000000000a', v_q, 'old first',  1, 1, 0, 20, '2026-01-01 10:00'),
    ('00000000-0000-0000-0000-000000000001', v_q, 'old third',  1, 1, 0, 20, '2026-01-02 10:00');
END $$;

\ir ../../supabase/migrations/20261226171401_quote_line_display_order.sql
-- quotes.status is plain text on live and there is no quote_status type, as here.
\ir ../../supabase/migrations/20261226173000_create_quote_status_text.sql

-- Q1: existing lines are numbered by created_at, then id.
DO $$
DECLARE v text;
BEGIN
  SELECT string_agg(description || '=' || display_order, ',' ORDER BY display_order) INTO v
  FROM public.quote_line_items WHERE quote_id = '00000000-0000-0000-0000-0000000000a1';
  IF v <> 'old first=1,old second=2,old third=3' THEN RAISE EXCEPTION 'Q1 backfill %', v; END IF;
END $$;

-- Q2: create, update and convert keep the order the lines were given in.
DO $$
DECLARE
  v_quote jsonb;
  v_q uuid;
  v text;
  v_res jsonb;
  v_lines jsonb := '[
    {"description":"Zebra","quantity":1,"unit_price":5,"discount_percentage":0,"vat_rate":20},
    {"description":"Apple","quantity":2,"unit_price":3,"discount_percentage":0,"vat_rate":20},
    {"description":"Mango","quantity":1,"unit_price":9,"discount_percentage":0,"vat_rate":20},
    {"description":"Kiwi","quantity":4,"unit_price":1,"discount_percentage":0,"vat_rate":20}
  ]';
BEGIN
  v_quote := public.create_quote_transaction(
    jsonb_build_object('quote_number','QTE-NEW','quote_date',CURRENT_DATE,'valid_until',CURRENT_DATE + 30,
                       'quote_discount_percentage',0,'subtotal_amount',0,'discount_amount',0,'vat_amount',0,'total_amount',0,'status','draft'),
    v_lines);
  v_q := (v_quote->>'id')::uuid;
  SELECT string_agg(description, ',' ORDER BY display_order) INTO v FROM public.quote_line_items WHERE quote_id = v_q;
  IF v <> 'Zebra,Apple,Mango,Kiwi' THEN RAISE EXCEPTION 'Q2 create order %', v; END IF;
  IF (SELECT array_agg(display_order ORDER BY display_order) FROM public.quote_line_items WHERE quote_id = v_q) <> ARRAY[1,2,3,4] THEN
    RAISE EXCEPTION 'Q2 create numbers';
  END IF;

  PERFORM public.update_quote_transaction(v_q,
    jsonb_build_object('quote_date',CURRENT_DATE,'valid_until',CURRENT_DATE + 30,'subtotal_amount',0,'discount_amount',0,'vat_amount',0,'total_amount',0),
    '[{"description":"Kiwi","quantity":1,"unit_price":1,"discount_percentage":0,"vat_rate":20},
      {"description":"Zebra","quantity":1,"unit_price":1,"discount_percentage":0,"vat_rate":20},
      {"description":"Apple","quantity":1,"unit_price":1,"discount_percentage":0,"vat_rate":20}]'::jsonb);
  SELECT string_agg(description || '=' || display_order, ',' ORDER BY display_order) INTO v FROM public.quote_line_items WHERE quote_id = v_q;
  IF v <> 'Kiwi=1,Zebra=2,Apple=3' THEN RAISE EXCEPTION 'Q2 update order %', v; END IF;

  UPDATE public.quotes SET status = 'accepted' WHERE id = v_q;
  v_res := public.convert_quote_to_invoice_atomic(v_q, CURRENT_DATE, CURRENT_DATE + 14);
  SELECT string_agg(description || '=' || display_order, ',' ORDER BY display_order) INTO v
  FROM public.invoice_line_items WHERE invoice_id = (v_res->'invoice'->>'id')::uuid;
  IF v <> 'Kiwi=1,Zebra=2,Apple=3' THEN RAISE EXCEPTION 'Q2 convert order %', v; END IF;
END $$;

-- Q3: anon cannot run the three functions; signed-in staff and the server can.
DO $$
BEGIN
  IF has_function_privilege('anon', 'public.create_quote_transaction(jsonb, jsonb)', 'EXECUTE') THEN RAISE EXCEPTION 'Q3 anon create'; END IF;
  IF has_function_privilege('anon', 'public.update_quote_transaction(uuid, jsonb, jsonb)', 'EXECUTE') THEN RAISE EXCEPTION 'Q3 anon update'; END IF;
  IF has_function_privilege('anon', 'public.convert_quote_to_invoice_atomic(uuid, date, date)', 'EXECUTE') THEN RAISE EXCEPTION 'Q3 anon convert'; END IF;
  IF NOT has_function_privilege('authenticated', 'public.create_quote_transaction(jsonb, jsonb)', 'EXECUTE') THEN RAISE EXCEPTION 'Q3 staff create'; END IF;
  IF NOT has_function_privilege('service_role', 'public.update_quote_transaction(uuid, jsonb, jsonb)', 'EXECUTE') THEN RAISE EXCEPTION 'Q3 server update'; END IF;
END $$;
