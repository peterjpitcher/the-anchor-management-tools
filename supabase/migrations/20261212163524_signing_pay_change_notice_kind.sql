-- Pay change notice (tasks/spec-2026-12-12-automated-onboarding.md, decision 6).
--
-- One new generator kind, so no wording lives in signing_templates and signing_templates_kind_check
-- stays as it is. The only place in the database that lists signing kinds is
-- signing_documents_kind_check. This lets signing_documents.kind hold pay_change_notice (the
-- nineteen kinds it holds today, in the same order, plus this one).
--
-- Additive only. The constraint is replaced in ONE statement, so there is never a moment without
-- it. Safe to run twice. Apply BEFORE the code that sends this kind goes live.
--
-- Rollback (only once no document of the new kind exists):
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
--       'keyholder_agreement'::text,
--       'staff_handbook'::text,
--       'alcohol_sales_authorisation'::text
--     ]));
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
    'alcohol_sales_authorisation'::text,
    'pay_change_notice'::text
  ]));

COMMIT;
