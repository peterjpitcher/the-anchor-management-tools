-- Staff handbook and alcohol sales authorisation (tasks/spec-2026-12-11-staff-handbook.md).
--
-- Two generator kinds, so no wording lives in signing_templates and signing_templates_kind_check
-- stays as it is. The only place in the database that lists signing kinds is
-- signing_documents_kind_check. This lets signing_documents.kind hold staff_handbook and
-- alcohol_sales_authorisation (the seventeen kinds it holds today, in the same order, plus these two).
--
-- It also adds employee_health_records.work_safety_notes, the one new health question
-- ("Anything we should know to keep you safe at work, or any adjustments you need"). Nothing
-- existing is dropped, cleared or changed: the older answers stay where they are.
--
-- Additive only. The constraint is replaced in ONE statement, so there is never a moment without
-- it. Safe to run twice. Apply BEFORE the code that sends these kinds or saves the new column
-- goes live.
--
-- Rollback (only once no document of the two new kinds exists, and work_safety_notes is empty
-- or no longer wanted):
--
--   BEGIN;
--   ALTER TABLE public.signing_documents
--     DROP CONSTRAINT signing_documents_kind_check,
--     ADD CONSTRAINT signing_documents_kind_check CHECK (kind = ANY (ARRAY[
--       'employment_agreement'::text, 'terms_variation'::text, 'policy_acknowledgement'::text,
--       'deduction_consent'::text, 'working_time_opt_out'::text, 'guardian_consent'::text,
--       'job_offer'::text, 'private_booking_contract'::text, 'private_booking_waiver'::text,
--       'quote_acceptance'::text, 'client_agreement'::text, 'supplier_confirmation'::text,
--       'deposit_deduction_agreement'::text,
--       'training_completion'::text, 'training_signoff'::text,
--       'uploaded_document'::text,
--       'keyholder_agreement'::text
--     ]));
--   ALTER TABLE public.employee_health_records DROP COLUMN IF EXISTS work_safety_notes;
--   COMMIT;

BEGIN;

ALTER TABLE public.signing_documents
  DROP CONSTRAINT IF EXISTS signing_documents_kind_check,
  ADD CONSTRAINT signing_documents_kind_check CHECK (kind = ANY (ARRAY[
    'employment_agreement'::text, 'terms_variation'::text, 'policy_acknowledgement'::text,
    'deduction_consent'::text, 'working_time_opt_out'::text, 'guardian_consent'::text,
    'job_offer'::text, 'private_booking_contract'::text, 'private_booking_waiver'::text,
    'quote_acceptance'::text, 'client_agreement'::text, 'supplier_confirmation'::text,
    'deposit_deduction_agreement'::text,
    'training_completion'::text, 'training_signoff'::text,
    'uploaded_document'::text,
    'keyholder_agreement'::text,
    'staff_handbook'::text,
    'alcohol_sales_authorisation'::text
  ]));

ALTER TABLE public.employee_health_records ADD COLUMN IF NOT EXISTS work_safety_notes text;

COMMIT;
