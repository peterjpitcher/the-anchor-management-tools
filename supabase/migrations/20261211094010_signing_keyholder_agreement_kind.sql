-- Document signing: one new kind, keyholder_agreement (tasks/spec-2026-12-11-keyholder-agreement.md).
--
-- The keyholder agreement is a generator kind: the app builds its document, so it has no wording
-- in signing_templates, and signing_templates_kind_check stays as it is (template kinds only).
-- The only place in the database that lists signing kinds is signing_documents_kind_check
-- (no enum, and no function that validates a kind).
--
-- What this does: lets signing_documents.kind hold keyholder_agreement (the sixteen kinds it
-- holds today, in the same order, plus this one).
--
-- Additive only. No table, column, function, grant or policy is added, changed or removed, and
-- no row is touched. The constraint is replaced in ONE statement, so there is never a moment
-- without it. Safe to run twice: the constraint is replaced with the same list.
--
-- Apply this BEFORE the code that sends the kind goes live: inserting the new kind fails the
-- CHECK until it is in place.
--
-- Rollback (only once no keyholder_agreement document exists: the statement fails, and must
-- fail, while a signing_documents row of that kind is still there):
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
--       'uploaded_document'::text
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
    'keyholder_agreement'::text
  ]));

COMMIT;
