-- A parent or guardian for a worker under 18 (tasks/spec-2026-12-12-automated-onboarding.md).
--
-- The worker agreement for someone under 18 is signed by a parent or guardian as well, so the
-- automatic new starter send needs their name and email on the employee record. Onboarding asks
-- for them when the date of birth makes the starter under 18, and the manager can edit them on
-- the employee page. Both are optional in the database (most staff are 18 or over); the app
-- requires them for under 18s.
--
-- Additive only: two nullable columns, no default, no backfill, no new grants (the employees
-- table's existing row security and grants apply to every column). Safe to run twice.
--
-- Rollback (only once no code reads them):
--   ALTER TABLE public.employees DROP COLUMN IF EXISTS guardian_name, DROP COLUMN IF EXISTS guardian_email;

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS guardian_name text,
  ADD COLUMN IF NOT EXISTS guardian_email text;

COMMENT ON COLUMN public.employees.guardian_name IS 'Parent or guardian full name, for a worker under 18 (signs the worker agreement too).';
COMMENT ON COLUMN public.employees.guardian_email IS 'Parent or guardian email address, for a worker under 18.';
