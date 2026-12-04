-- Document signing: uploaded documents, part 1 of 2, tables and functions
-- (tasks/spec-2026-12-04-documents-to-sign.md, sections 5.1 and 5.2).
--
-- A super admin uploads any PDF, places fields on it, signs first and sends it. This file adds
-- what the database needs for that. Part 2 (20261204100100_document_signing_uploaded_document_kind.sql)
-- adds the new kind and widens three CHECK constraints. Apply this file first, then part 2, and
-- ship no code that sends an uploaded document until both are applied.
--
-- Additive only. Three new tables, three new trigger functions, one new RPC, seven new nullable
-- or defaulted columns on signing_parties. Nothing existing is dropped, replaced or deleted, and
-- no row is touched. The live signing_record_signature and signing_record_decline are NOT
-- altered: fifteen live kinds depend on them.
--
--   signing_upload_drafts    The editable working copy before sending. Read-only once sent.
--   signing_fields           The fields of a sent document, frozen at Send. Only value and
--                            filled_at can ever change, and only while that person can still sign.
--   signing_user_signatures  One saved signature image per staff user.
--   signing_record_upload_signature(...)
--                            Records a signature for this kind: checks the person's fields, then
--                            calls the live signing_record_signature for everything else.
--
-- Every new table has row security on and no policy, with nothing granted to PUBLIC, anon or
-- authenticated. Only the service role can read or write, exactly as the foundation tables.
-- Staff and signers reach the data through server code that has already checked who is asking.
--
-- Functions run as the caller (SECURITY INVOKER), as every live signing function does (checked
-- against production on 4 December 2026: prosecdef is false for all of them), with search_path
-- pinned and EXECUTE granted to the service role only. They need no more than the service role
-- already has, so there is nothing to elevate.
--
-- Lock: ALTER TABLE signing_parties takes a short exclusive lock. The table is small and the
-- new columns are nullable or have a constant default, so no rewrite happens.
--
-- Safe to run twice: every statement is guarded (IF NOT EXISTS, CREATE OR REPLACE).
--
-- Rollback (only while nothing of the new kind exists, and only after the code that uses it is
-- off). Each step is destructive, so none of it is run automatically:
--
--   DROP FUNCTION public.signing_record_upload_signature(uuid, text, text, text, text, text, text, text, text, boolean, boolean, text, text, text, text, text, uuid, uuid);
--   DROP TABLE public.signing_fields, public.signing_upload_drafts, public.signing_user_signatures;
--   DROP FUNCTION public.signing_fields_guard(), public.signing_upload_drafts_guard();
--   ALTER TABLE public.signing_parties DROP COLUMN signature_style, DROP COLUMN signature_image_path,
--     DROP COLUMN signature_image_sha256, DROP COLUMN job_title, DROP COLUMN company_name,
--     DROP COLUMN signing_for_company, DROP COLUMN authority_confirmed;

BEGIN;

-- ---------------------------------------------------------------------------
-- New columns on signing_parties
-- ---------------------------------------------------------------------------

ALTER TABLE public.signing_parties
  -- How this person signed on the page: a saved or uploaded image, their typed name shown in a
  -- handwriting font, or a drawing. Null for every existing kind.
  ADD COLUMN IF NOT EXISTS signature_style text
    CHECK (signature_style IS NULL OR signature_style = ANY (ARRAY['image'::text, 'typed'::text, 'drawn'::text])),
  ADD COLUMN IF NOT EXISTS signature_image_path text,
  -- SHA-256 of the signature image as stored. An image or a drawing must carry both its path and
  -- its fingerprint; a typed signature has neither.
  ADD COLUMN IF NOT EXISTS signature_image_sha256 text
    CHECK (signature_image_sha256 IS NULL OR signature_image_sha256 ~ '^[0-9a-f]{64}$')
    CHECK (signature_style IS NULL OR signature_style = 'typed'
           OR (signature_image_path IS NOT NULL AND signature_image_sha256 IS NOT NULL)),
  ADD COLUMN IF NOT EXISTS job_title text,
  ADD COLUMN IF NOT EXISTS company_name text,
  -- Set by the owner when adding the person. A private individual signs for themselves.
  ADD COLUMN IF NOT EXISTS signing_for_company boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS authority_confirmed boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------
-- Drafts
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.signing_upload_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Which run of versions this draft belongs to. A first version leaves it out and the insert
  -- trigger sets it to the draft's own id; "send a new version" inserts a draft that names the
  -- earlier series. It never changes afterwards.
  series_id uuid NOT NULL,
  title text NOT NULL CHECK (btrim(title) <> ''),
  -- staff is Orange Jelly, guest is The Anchor (the same two brands every signing document has).
  brand text NOT NULL DEFAULT 'staff' CHECK (brand = ANY (ARRAY['staff'::text, 'guest'::text])),
  -- The owner's optional note in the request email.
  message text,
  -- Optional link to an OJ Projects client. Removing the client leaves the draft unlinked.
  vendor_id uuid REFERENCES public.invoice_vendors(id) ON DELETE SET NULL,
  -- The uploaded file. Nullable so a draft can exist before the file is stored, but a draft
  -- cannot be sent without all three (see signing_upload_drafts_sent_has_file).
  original_pdf_path text,
  original_sha256 text CHECK (original_sha256 IS NULL OR original_sha256 ~ '^[0-9a-f]{64}$'),
  page_count integer CHECK (page_count IS NULL OR page_count >= 1),
  -- Width, height and rotation of each page.
  pages jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(pages) = 'array'),
  -- Name, email, company, order of each outside signer.
  recipients jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(recipients) = 'array'),
  -- The fields as placed, until Send copies them into signing_fields.
  fields jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(fields) = 'array'),
  -- The owner's sign-off, held until Send: when, and the details (typed name, the wording agreed
  -- to, address, device, approximate location). Both are set together or both are empty. A
  -- trigger clears both when the file, the people, the fields, the title or the brand change.
  owner_signed_at timestamptz,
  owner_signature jsonb,
  -- Set once, at Send. After that the row is read-only.
  sent_document_id uuid REFERENCES public.signing_documents(id) ON DELETE RESTRICT,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT signing_upload_drafts_signoff_pair CHECK ((owner_signed_at IS NULL) = (owner_signature IS NULL)),
  CONSTRAINT signing_upload_drafts_sent_has_file CHECK (
    sent_document_id IS NULL
    OR (original_pdf_path IS NOT NULL AND original_sha256 IS NOT NULL AND page_count IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_signing_upload_drafts_series ON public.signing_upload_drafts (series_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_signing_upload_drafts_vendor ON public.signing_upload_drafts (vendor_id) WHERE vendor_id IS NOT NULL;
-- A document is sent from exactly one draft.
CREATE UNIQUE INDEX IF NOT EXISTS uq_signing_upload_drafts_sent_document
  ON public.signing_upload_drafts (sent_document_id) WHERE sent_document_id IS NOT NULL;

ALTER TABLE public.signing_upload_drafts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.signing_upload_drafts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.signing_upload_drafts TO service_role;

-- Three rules, in one trigger:
--   1. A first version's series_id is its own id; the series never changes.
--   2. Once sent, the row cannot change or be deleted. The one exception is the link to a client
--      being cleared because the client was deleted (the foreign key's ON DELETE SET NULL),
--      which must not be blocked.
--   3. While it is still a draft, any change to what the owner signed off clears the sign-off,
--      unless the same update sets a new one. So his signature is only ever held against the
--      exact file, people and fields that go out.
CREATE OR REPLACE FUNCTION public.signing_upload_drafts_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_catalog'
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.series_id := COALESCE(NEW.series_id, NEW.id);
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.sent_document_id IS NOT NULL THEN
      RAISE EXCEPTION 'signing_upload_drafts: a sent draft cannot be deleted'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE
  IF OLD.sent_document_id IS NOT NULL THEN
    IF OLD.vendor_id IS NOT NULL AND NEW.vendor_id IS NULL
       AND (to_jsonb(NEW) - 'vendor_id') = (to_jsonb(OLD) - 'vendor_id') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'signing_upload_drafts: a sent draft cannot be changed'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.series_id IS DISTINCT FROM OLD.series_id THEN
    RAISE EXCEPTION 'signing_upload_drafts: series_id cannot be changed'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF (OLD.owner_signed_at IS NOT NULL OR OLD.owner_signature IS NOT NULL)
     AND NEW.owner_signed_at IS NOT DISTINCT FROM OLD.owner_signed_at
     AND NEW.owner_signature IS NOT DISTINCT FROM OLD.owner_signature
     AND ROW(NEW.title, NEW.brand, NEW.original_pdf_path, NEW.original_sha256, NEW.page_count, NEW.pages, NEW.recipients, NEW.fields)
         IS DISTINCT FROM
         ROW(OLD.title, OLD.brand, OLD.original_pdf_path, OLD.original_sha256, OLD.page_count, OLD.pages, OLD.recipients, OLD.fields) THEN
    NEW.owner_signed_at := NULL;
    NEW.owner_signature := NULL;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.signing_upload_drafts_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER signing_upload_drafts_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.signing_upload_drafts
  FOR EACH ROW EXECUTE FUNCTION public.signing_upload_drafts_guard();

-- ---------------------------------------------------------------------------
-- Fields of a sent document
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.signing_fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES public.signing_documents(id) ON DELETE RESTRICT,
  -- A field belongs to one person, never to a role, so two signers with the same role cannot
  -- fill each other's boxes.
  party_id uuid NOT NULL REFERENCES public.signing_parties(id) ON DELETE RESTRICT,
  type text NOT NULL CHECK (type = ANY (ARRAY['signature'::text, 'full_name'::text, 'date_signed'::text, 'text'::text, 'checkbox'::text])),
  label text,
  required boolean NOT NULL DEFAULT false,
  page integer NOT NULL CHECK (page >= 1),
  -- Position and size as a fraction of the page, from its top-left corner, so they survive any
  -- zoom or screen size. numeric(8,6) rounds to six places, which absorbs floating point noise
  -- from the browser (0.30000000000000004 becomes 0.300000) before the checks run.
  x numeric(8,6) NOT NULL CHECK (x >= 0 AND x <= 1),
  y numeric(8,6) NOT NULL CHECK (y >= 0 AND y <= 1),
  width numeric(8,6) NOT NULL CHECK (width > 0 AND width <= 1),
  height numeric(8,6) NOT NULL CHECK (height > 0 AND height <= 1),
  value text,
  filled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT signing_fields_inside_page CHECK (x + width <= 1 AND y + height <= 1),
  -- A tick box holds the word true or false, nothing else.
  CONSTRAINT signing_fields_checkbox_value CHECK (type <> 'checkbox' OR value IS NULL OR value = ANY (ARRAY['true'::text, 'false'::text]))
);

CREATE INDEX IF NOT EXISTS idx_signing_fields_document ON public.signing_fields (document_id);
CREATE INDEX IF NOT EXISTS idx_signing_fields_party ON public.signing_fields (party_id);

ALTER TABLE public.signing_fields ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.signing_fields FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.signing_fields TO service_role;

-- What may happen to a field:
--   insert  Only for a person who belongs to the same document.
--   delete  Never.
--   update  Only value and filled_at, and only while that person has not signed and the document
--           is still open (sent or part signed). Everything else about a field is frozen the
--           moment it is written.
-- The update reads the document and the person with FOR SHARE, document first (the order the
-- signing function locks them in), so a field saved at the same instant as a signature either
-- lands before it or is refused after it, never half way.
CREATE OR REPLACE FUNCTION public.signing_fields_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_party_document uuid;
  v_document_status text;
  v_party_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'signing_fields: a field cannot be deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT document_id INTO v_party_document FROM public.signing_parties WHERE id = NEW.party_id;
    IF v_party_document IS DISTINCT FROM NEW.document_id THEN
      RAISE EXCEPTION 'signing_fields: the person does not belong to this document'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF (to_jsonb(NEW) - 'value' - 'filled_at') IS DISTINCT FROM (to_jsonb(OLD) - 'value' - 'filled_at') THEN
    RAISE EXCEPTION 'signing_fields: only value and filled_at can change'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.value IS DISTINCT FROM OLD.value OR NEW.filled_at IS DISTINCT FROM OLD.filled_at THEN
    SELECT status INTO v_document_status FROM public.signing_documents WHERE id = OLD.document_id FOR SHARE;
    SELECT status INTO v_party_status FROM public.signing_parties WHERE id = OLD.party_id FOR SHARE;
    IF v_party_status IS DISTINCT FROM 'pending'
       OR NOT (COALESCE(v_document_status, '') = ANY (ARRAY['sent'::text, 'part_signed'::text])) THEN
      RAISE EXCEPTION 'signing_fields: the value cannot change once the person has signed or the document is closed'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.signing_fields_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER signing_fields_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.signing_fields
  FOR EACH ROW EXECUTE FUNCTION public.signing_fields_guard();

-- ---------------------------------------------------------------------------
-- Saved signature, one per staff user
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.signing_user_signatures (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  image_path text NOT NULL CHECK (btrim(image_path) <> ''),
  image_sha256 text NOT NULL CHECK (image_sha256 ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.signing_user_signatures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.signing_user_signatures FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.signing_user_signatures TO service_role;

-- ---------------------------------------------------------------------------
-- Recording a signature on an uploaded document
-- ---------------------------------------------------------------------------

-- One transaction. Locks the document, then does exactly what the live signing_record_signature
-- does (expiry, link, identity check, document served, evidence, event rows, completing the
-- document when nobody is left) by calling it, and in addition:
--   * refuses while any required text field or tick box of this person is empty (a required tick
--     box must hold 'true'). Signature, full name and date signed fields are filled here, so
--     they are not counted as empty;
--   * refuses a signing style the person has not completed (an image or drawing needs its path
--     and fingerprint);
--   * refuses a person signing for a company who has not confirmed their authority or given a
--     job title. The owner's signing_for_company on the person's row cannot be switched off by
--     the caller: it is OR-ed with the parameter;
--   * stores the style, image, job title, company and authority on the person;
--   * fills the person's date signed fields with the London date, their full name fields with the
--     name they typed and their signature fields with the style, and writes a signature_added event.
-- When any refusal happens, nothing is written: the signature, the fields and the event are all
-- rolled back to a savepoint, and the refusal is returned. A refusal from the live function
-- (not found, already signed, expired, link expired, not served, ...) is returned unchanged and
-- takes precedence over a missing field, so the signer is told the real reason first.
--
-- Returns {ok, reason, document_id, document_status, completed}, as the live function does, plus
-- field_ids (the empty required fields) when reason is required_fields_missing.
--
-- The address and device (p_ip and the rest) are recorded for every method, the sender included:
-- the live function already does that, so nothing further was needed for a sender signature.
CREATE OR REPLACE FUNCTION public.signing_record_upload_signature(
  p_party_id uuid,
  p_typed_name text,
  p_agreed_text text,
  p_method text,
  p_signature_style text DEFAULT NULL,
  p_signature_image_path text DEFAULT NULL,
  p_signature_image_sha256 text DEFAULT NULL,
  p_job_title text DEFAULT NULL,
  p_company_name text DEFAULT NULL,
  p_signing_for_company boolean DEFAULT false,
  p_authority_confirmed boolean DEFAULT false,
  p_ip text DEFAULT NULL,
  p_user_agent text DEFAULT NULL,
  p_city text DEFAULT NULL,
  p_region text DEFAULT NULL,
  p_country text DEFAULT NULL,
  p_auth_user_id uuid DEFAULT NULL,
  p_witnessed_by uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_party public.signing_parties%ROWTYPE;
  v_doc public.signing_documents%ROWTYPE;
  v_now timestamptz := now();
  v_style text := NULLIF(btrim(COALESCE(p_signature_style, '')), '');
  v_path text := NULLIF(btrim(COALESCE(p_signature_image_path, '')), '');
  v_sha text := NULLIF(btrim(COALESCE(p_signature_image_sha256, '')), '');
  v_job_title text := NULLIF(btrim(COALESCE(p_job_title, '')), '');
  v_company text := NULLIF(btrim(COALESCE(p_company_name, '')), '');
  v_for_company boolean;
  v_open boolean;
  v_signature_fields integer;
  v_missing uuid[];
  v_problem jsonb := NULL;
  v_result jsonb;
BEGIN
  SELECT document_id INTO v_doc.id FROM public.signing_parties WHERE id = p_party_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  -- Document first, then the person: the order the live function and the field trigger use.
  SELECT * INTO v_doc FROM public.signing_documents WHERE id = v_doc.id FOR UPDATE;
  SELECT * INTO v_party FROM public.signing_parties WHERE id = p_party_id FOR UPDATE;

  IF v_doc.kind <> 'uploaded_document' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'wrong_kind', 'document_id', v_doc.id, 'document_status', v_doc.status);
  END IF;

  v_open := v_party.status = 'pending' AND v_doc.status = ANY (ARRAY['sent'::text, 'part_signed'::text]);

  -- Work out what is wrong with the answers. When the document or the person is not open, the
  -- live function says why, so this is skipped.
  IF v_open THEN
    v_for_company := v_party.signing_for_company OR COALESCE(p_signing_for_company, false);

    IF v_style IS NOT NULL AND v_style <> ALL (ARRAY['image'::text, 'typed'::text, 'drawn'::text]) THEN
      v_problem := jsonb_build_object('ok', false, 'reason', 'signature_style_invalid');
    END IF;

    IF v_problem IS NULL THEN
      SELECT count(*) INTO v_signature_fields
      FROM public.signing_fields WHERE party_id = p_party_id AND type = 'signature';
      IF v_signature_fields > 0 AND v_style IS NULL THEN
        v_problem := jsonb_build_object('ok', false, 'reason', 'signature_style_missing');
      ELSIF v_style = ANY (ARRAY['image'::text, 'drawn'::text])
            AND (v_path IS NULL OR v_sha IS NULL OR v_sha !~ '^[0-9a-f]{64}$') THEN
        v_problem := jsonb_build_object('ok', false, 'reason', 'signature_image_missing');
      END IF;
    END IF;

    IF v_problem IS NULL AND v_for_company THEN
      IF NOT COALESCE(p_authority_confirmed, false) THEN
        v_problem := jsonb_build_object('ok', false, 'reason', 'authority_not_confirmed');
      ELSIF v_job_title IS NULL THEN
        v_problem := jsonb_build_object('ok', false, 'reason', 'job_title_missing');
      END IF;
    END IF;

    IF v_problem IS NULL THEN
      SELECT COALESCE(array_agg(id ORDER BY created_at, id), ARRAY[]::uuid[]) INTO v_missing
      FROM public.signing_fields
      WHERE party_id = p_party_id
        AND required
        AND type = ANY (ARRAY['text'::text, 'checkbox'::text])
        AND (value IS NULL OR btrim(value) = '' OR (type = 'checkbox' AND value <> 'true'));
      IF cardinality(v_missing) > 0 THEN
        v_problem := jsonb_build_object('ok', false, 'reason', 'required_fields_missing', 'field_ids', to_jsonb(v_missing));
      END IF;
    END IF;

    IF v_problem IS NOT NULL THEN
      v_problem := v_problem || jsonb_build_object('document_id', v_doc.id, 'document_status', v_doc.status);
    END IF;
  END IF;

  -- Everything from here is undone as one unit if anything refuses.
  BEGIN
    IF v_open AND v_problem IS NULL THEN
      UPDATE public.signing_parties
      SET signature_style = v_style,
          signature_image_path = CASE WHEN v_style = ANY (ARRAY['image'::text, 'drawn'::text]) THEN v_path END,
          signature_image_sha256 = CASE WHEN v_style = ANY (ARRAY['image'::text, 'drawn'::text]) THEN v_sha END,
          job_title = v_job_title,
          company_name = COALESCE(v_company, company_name),
          signing_for_company = v_for_company,
          authority_confirmed = v_for_company AND COALESCE(p_authority_confirmed, false),
          updated_at = v_now
      WHERE id = p_party_id;

      -- Filled here so nobody can type a date, or a name that differs from the one they signed with.
      UPDATE public.signing_fields
      SET value = to_char(v_now AT TIME ZONE 'Europe/London', 'DD Mon YYYY'), filled_at = v_now
      WHERE party_id = p_party_id AND type = 'date_signed';
      UPDATE public.signing_fields
      SET value = btrim(p_typed_name), filled_at = v_now
      WHERE party_id = p_party_id AND type = 'full_name';
      UPDATE public.signing_fields
      SET value = v_style, filled_at = v_now
      WHERE party_id = p_party_id AND type = 'signature';

      IF v_style IS NOT NULL THEN
        INSERT INTO public.signing_events (document_id, party_id, event, occurred_at, actor_user_id, ip, user_agent, city, region, country, meta)
        VALUES (v_doc.id, p_party_id, 'signature_added', v_now, COALESCE(p_witnessed_by, p_auth_user_id), p_ip, p_user_agent, p_city, p_region, p_country,
                jsonb_build_object('style', v_style, 'image_sha256', CASE WHEN v_style <> 'typed' THEN v_sha END));
      END IF;
    END IF;

    v_result := public.signing_record_signature(
      p_party_id, p_typed_name, p_agreed_text, p_method,
      p_ip, p_user_agent, p_city, p_region, p_country, p_auth_user_id, p_witnessed_by
    );

    IF NOT COALESCE((v_result ->> 'ok')::boolean, false) THEN
      RAISE EXCEPTION 'signing refused' USING ERRCODE = 'SG001';
    END IF;
    IF v_problem IS NOT NULL THEN
      v_result := v_problem;
      RAISE EXCEPTION 'signing refused' USING ERRCODE = 'SG001';
    END IF;
  EXCEPTION WHEN SQLSTATE 'SG001' THEN
    RETURN v_result;
  END;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.signing_record_upload_signature(uuid, text, text, text, text, text, text, text, text, boolean, boolean, text, text, text, text, text, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.signing_record_upload_signature(uuid, text, text, text, text, text, text, text, text, boolean, boolean, text, text, text, text, text, uuid, uuid) TO service_role;

COMMIT;
