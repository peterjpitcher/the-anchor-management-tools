-- Right to work notices ledger (owner decision, 12 December 2026).
--
-- One row per email the daily right to work job has claimed, so nothing goes twice and a run that
-- missed a day still sends the warning the next day:
--   missing:<london date>                          the daily list of staff with no valid check
--   expiry:<employee id>:<expiry date>:<days>      one warning per person per document per
--                                                  threshold (60, 30, 7 and 0 days before expiry)
-- The expiry date is in the key, so a renewed document starts its warnings again.
--
-- A claim is inserted BEFORE the email is sent. Accepted: the claim stays, marked sent. Uncertain
-- (the provider may have it): the claim stays, marked uncertain, and is never resent. Refused or
-- suspended by a kill switch: the claim is deleted so the next run tries again.
--
-- Additive only and safe to run twice. Service role only, like the other ledgers: RLS on, no
-- policies, nothing granted to anon or authenticated.

CREATE TABLE IF NOT EXISTS public.right_to_work_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('missing_daily', 'expiry')),
  claim_key text NOT NULL,
  -- Null for the daily list, which is about everyone. Cascades so a purge of an employee is
  -- never blocked by their notices.
  employee_id uuid REFERENCES public.employees(employee_id) ON DELETE CASCADE,
  london_date date NOT NULL,
  status text NOT NULL CHECK (status IN ('claimed', 'sent', 'uncertain')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS right_to_work_notices_claim
  ON public.right_to_work_notices (claim_key);

CREATE INDEX IF NOT EXISTS right_to_work_notices_employee
  ON public.right_to_work_notices (employee_id)
  WHERE employee_id IS NOT NULL;

ALTER TABLE public.right_to_work_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.right_to_work_notices FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.right_to_work_notices TO service_role;
