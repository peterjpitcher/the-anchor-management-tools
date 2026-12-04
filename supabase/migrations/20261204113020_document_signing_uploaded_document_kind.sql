-- Document signing: uploaded documents, part 2 of 2, the kind and the checks
-- (tasks/spec-2026-12-04-documents-to-sign.md, sections 5.1 and 5.2).
--
--   uploaded_document   Any PDF a super admin uploads, places fields on, signs and sends.
--
-- It is a generator kind: the app builds the document, so it has no wording in signing_templates
-- and signing_templates_kind_check stays as it is. The only place in the database that lists
-- signing kinds is signing_documents_kind_check.
--
-- What this does, in three single statements (each constraint is replaced in ONE statement, so
-- there is never a moment without it; each list is the one live today plus the new values, in
-- the same order, checked against production on 4 December 2026):
--   * signing_documents.kind          adds uploaded_document (the fifteen kinds held today, plus it)
--   * signing_documents.subject_type  adds signing_upload (the subject of an uploaded document is
--                                     its series, the id of the first draft)
--   * signing_events.event            adds field_saved and signature_added
--
-- Apply after 20261204100000_document_signing_uploaded_documents.sql, whose
-- signing_record_upload_signature writes a signature_added event and refuses any document that
-- is not of the new kind.
--
-- Additive only. No table, column, function, grant or policy is added, changed or removed, and
-- no row is touched. Safe to run twice: each constraint is replaced with the same list.
--
-- Rollback (only once no row of the new kind, subject or event exists: each statement fails, and
-- must fail, while one is still there):
--
--   BEGIN;
--   ALTER TABLE public.signing_documents
--     DROP CONSTRAINT signing_documents_kind_check,
--     ADD CONSTRAINT signing_documents_kind_check CHECK (kind = ANY (ARRAY[
--       'employment_agreement'::text, 'terms_variation'::text, 'policy_acknowledgement'::text,
--       'deduction_consent'::text, 'working_time_opt_out'::text, 'guardian_consent'::text,
--       'job_offer'::text, 'private_booking_contract'::text, 'private_booking_waiver'::text,
--       'quote_acceptance'::text, 'client_agreement'::text, 'supplier_confirmation'::text,
--       'deposit_deduction_agreement'::text, 'training_completion'::text, 'training_signoff'::text
--     ]));
--   ALTER TABLE public.signing_documents
--     DROP CONSTRAINT signing_documents_subject_type_check,
--     ADD CONSTRAINT signing_documents_subject_type_check CHECK (subject_type = ANY (ARRAY[
--       'employee'::text, 'private_booking'::text, 'quote'::text, 'recruitment_application'::text,
--       'invoice_vendor'::text, 'vendor'::text
--     ]));
--   ALTER TABLE public.signing_events
--     DROP CONSTRAINT signing_events_event_check,
--     ADD CONSTRAINT signing_events_event_check CHECK (event = ANY (ARRAY[
--       'created'::text, 'sent'::text, 'opened'::text, 'document_viewed'::text,
--       'identity_check_passed'::text, 'identity_check_failed'::text, 'signed'::text,
--       'declined'::text, 'completed'::text, 'finalised'::text, 'reminded'::text,
--       'resent'::text, 'voided'::text, 'superseded'::text, 'expired'::text, 'downloaded'::text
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
    'uploaded_document'::text
  ]));

ALTER TABLE public.signing_documents
  DROP CONSTRAINT IF EXISTS signing_documents_subject_type_check,
  ADD CONSTRAINT signing_documents_subject_type_check CHECK (subject_type = ANY (ARRAY[
    'employee'::text, 'private_booking'::text, 'quote'::text,
    'recruitment_application'::text, 'invoice_vendor'::text, 'vendor'::text,
    'signing_upload'::text
  ]));

ALTER TABLE public.signing_events
  DROP CONSTRAINT IF EXISTS signing_events_event_check,
  ADD CONSTRAINT signing_events_event_check CHECK (event = ANY (ARRAY[
    'created'::text, 'sent'::text, 'opened'::text, 'document_viewed'::text,
    'identity_check_passed'::text, 'identity_check_failed'::text, 'signed'::text,
    'declined'::text, 'completed'::text, 'finalised'::text, 'reminded'::text,
    'resent'::text, 'voided'::text, 'superseded'::text, 'expired'::text, 'downloaded'::text,
    'field_saved'::text, 'signature_added'::text
  ]));

COMMIT;
