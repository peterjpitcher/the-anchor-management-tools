-- Till bill payments (OJ-EPOS slices L24 and A18; owner decision 13 December 2026: Stripe, not PayPal,
-- for phone payments only).
--
-- A customer pays part of their bill on their own phone. The till (OJ-EPOS) asks this app to create a
-- Stripe PaymentIntent (manual capture), the phone authorises it, and the till then asks this app to
-- capture it, and records the money itself, once, as its own payment method. This app only takes the
-- money and keeps a record of the capture so it can be checked, cancelled and refunded.
--
-- These payments live in their own tables, deliberately NOT in `payments`: the till owns the income
-- record, and `online_income_movements` and every report that reads `payments` must never count a
-- till payment. The Stripe fee is kept on the row itself (fee_pence) and is never summed into this
-- app's income.
--
--   till_bill_payments          one row per till hold (till_online_payment_id, the till's own id).
--                               state: created (intent made, not yet captured), completed (money
--                               taken), declined (the card was refused), cancelled (the authorisation
--                               was released, nothing taken), refunded (all of it refunded). A part
--                               refund leaves it completed with refunded_pence.
--   till_bill_payment_refunds   one row per refund request, unique on the till's requestId so a retry
--                               never refunds twice.
--
-- Additive only and safe to run twice. Service role only, like the other ledgers: RLS on, no
-- policies, nothing granted to anon or authenticated.

CREATE TABLE IF NOT EXISTS public.till_bill_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  till_online_payment_id uuid NOT NULL UNIQUE,
  stripe_payment_intent_id text UNIQUE,
  -- The Charge id (ch_...) of the captured payment.
  stripe_charge_id text UNIQUE,
  amount_pence integer NOT NULL CHECK (amount_pence > 0),
  currency text NOT NULL DEFAULT 'GBP' CHECK (currency = 'GBP'),
  -- "Order 123": never a customer's name.
  label text NOT NULL CHECK (length(btrim(label)) > 0 AND length(label) <= 127),
  state text NOT NULL DEFAULT 'created' CHECK (state IN ('created', 'completed', 'declined', 'cancelled', 'refunded')),
  refunded_pence integer NOT NULL DEFAULT 0 CHECK (refunded_pence >= 0 AND refunded_pence <= amount_pence),
  -- Stripe's fee in pence, when known (from the charge's balance transaction). Never needed for a payment to complete.
  fee_pence integer CHECK (fee_pence IS NULL OR fee_pence >= 0),
  -- Set when Stripe took money that does not match the hold (for example capture_mismatch), so a
  -- person can see it and the till can refund it. Null for a clean payment.
  problem text,
  completed_at timestamptz,
  declined_at timestamptz,
  refunded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.till_bill_payment_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_payment_id uuid NOT NULL REFERENCES public.till_bill_payments(id),
  request_id text NOT NULL UNIQUE CHECK (length(btrim(request_id)) > 0),
  amount_pence integer NOT NULL CHECK (amount_pence > 0),
  stripe_refund_id text UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS till_bill_payment_refunds_payment
  ON public.till_bill_payment_refunds (bill_payment_id);

COMMENT ON TABLE public.till_bill_payments IS
  'Stripe card payments taken for the till (OJ-EPOS) on a customer''s phone. Kept out of payments so online income never counts them (A18).';
COMMENT ON TABLE public.till_bill_payment_refunds IS
  'Refunds of till bill payments, unique on the till''s requestId so a retry never refunds twice (A18).';

ALTER TABLE public.till_bill_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.till_bill_payment_refunds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.till_bill_payments FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.till_bill_payment_refunds FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.till_bill_payments TO service_role;
GRANT ALL ON TABLE public.till_bill_payment_refunds TO service_role;
