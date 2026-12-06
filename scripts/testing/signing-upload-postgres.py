#!/usr/bin/env python3
"""Test the uploaded-documents signing migrations in a disposable local Postgres.

Builds the signing schema the way production got it (foundation, template drafts, deposit
deduction kind, training kinds), then applies
supabase/migrations/20261204112959_document_signing_uploaded_documents.sql (tables, triggers and
signing_record_upload_signature) and
supabase/migrations/20261204113020_document_signing_uploaded_document_kind.sql (the kind and the
widened CHECKs), and checks the rules that matter: nothing is granted to anon or authenticated,
a sent draft is frozen, a sent field can only have its value filled while its person can still
sign, a signature is refused while a required field is empty and then writes nothing, a second
signer completes the document, a field saved at the same instant as a signature never lands
after it, and the live signing_record_signature is byte for byte unchanged.

The local cluster mimics production's default privileges (every new table and function in
public is open to anon, authenticated and service_role) so the REVOKEs in the migrations are
really tested.

Synthetic data only, on a Unix socket with no network listener.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))
MIGRATIONS = ROOT / 'supabase/migrations'
BEFORE = [
    '20261013080854_document_signing_foundation.sql',
    '20261013080952_document_signing_template_drafts.sql',
    '20261014084753_signing_deposit_deduction_agreement.sql',
    '20261103141853_training_signing_kinds.sql',
]
TABLES_AND_FUNCTIONS = '20261204112959_document_signing_uploaded_documents.sql'
KIND_AND_CHECKS = '20261204113020_document_signing_uploaded_document_kind.sql'

UPLOAD_FN = 'signing_record_upload_signature(uuid, text, text, text, text, text, text, text, text, boolean, boolean, text, text, text, text, text, uuid, uuid)'
LIVE_FN = 'signing_record_signature(uuid, text, text, text, text, text, text, text, text, uuid, uuid)'
NEW_TABLES = ['signing_upload_drafts', 'signing_fields', 'signing_user_signatures']
SHA = 'a' * 64
SHA_IMG = 'b' * 64
USER = '00000000-0000-0000-0000-0000000000f1'
VENDOR = '00000000-0000-0000-0000-0000000000c1'
VENDOR_2 = '00000000-0000-0000-0000-0000000000c2'
OLD_KINDS = ['employment_agreement', 'terms_variation', 'policy_acknowledgement', 'deduction_consent', 'working_time_opt_out', 'guardian_consent',
             'job_offer', 'private_booking_contract', 'private_booking_waiver', 'quote_acceptance', 'client_agreement', 'supplier_confirmation',
             'deposit_deduction_agreement', 'training_completion', 'training_signoff']


def main():
    # Short prefix: a Unix socket path over 103 bytes fails.
    with tempfile.TemporaryDirectory(prefix='sgu-', dir='/tmp') as folder:
        work = Path(folder)
        socket = work / 's'
        socket.mkdir()
        subprocess.run([str(PG / 'initdb'), '-D', str(work / 'db'), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([str(PG / 'pg_ctl'), '-D', str(work / 'db'), '-l', str(work / 'log'), '-o', f"-k {socket} -c listen_addresses=''", '-w', 'start'], check=True, capture_output=True)

        def psql(statement):
            return subprocess.run([str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-At', '-v', 'ON_ERROR_STOP=1'], input=statement, text=True, capture_output=True)

        def sql(statement):
            result = psql(statement)
            if result.returncode:
                raise AssertionError(result.stderr)
            return result.stdout.strip()

        def fails(statement, expected):
            result = psql(statement)
            assert result.returncode and expected in result.stderr, result.stderr or 'statement succeeded'

        def document(kind='uploaded_document', status='sent', subject_type='signing_upload', expires="now() + interval '30 days'"):
            return sql(f"""INSERT INTO signing_documents (kind, mode, brand, title, subject_type, subject_id, series_key, source_pdf_path, source_sha256, expires_at, status)
                           VALUES ('{kind}', 'sign', 'staff', 'Retainer agreement', '{subject_type}', gen_random_uuid(), 'upload', 'p/doc.pdf', '{SHA}', {expires}, '{status}')
                           RETURNING id;""").splitlines()[0]

        def party(doc, role='client', name='Signer', viewed=True, token=True, token_expires="now() + interval '30 days'", for_company=False):
            return sql(f"""INSERT INTO signing_parties (document_id, role, name, email, hashed_token, token_expires_at, document_viewed_at, signing_for_company)
                           VALUES ('{doc}', '{role}', '{name}', 'test@example.com', {'md5(random()::text)' if token else 'NULL'},
                                   {token_expires if token else 'NULL'}, {'now()' if viewed else 'NULL'}, {str(for_company).lower()})
                           RETURNING id;""").splitlines()[0]

        def field(doc, party_id, type, required=False, value=None, label=None, x='0.1', y='0.1', w='0.2', h='0.05', page=1):
            value_sql = 'NULL' if value is None else f"'{value}'"
            label_sql = 'NULL' if label is None else f"'{label}'"
            return sql(f"""INSERT INTO signing_fields (document_id, party_id, type, label, required, page, x, y, width, height, value)
                           VALUES ('{doc}', '{party_id}', '{type}', {label_sql}, {str(required).lower()}, {page}, {x}, {y}, {w}, {h}, {value_sql}) RETURNING id;""").splitlines()[0]

        def upload_sign(party_id, method='link', style=None, path=None, sha=None, job=None, company=None, for_company=False, authority=False, name='Test Example'):
            def text(value):
                return 'NULL' if value is None else f"'{value}'"
            return json.loads(sql(f"""SELECT {UPLOAD_FN.split('(')[0]}('{party_id}', '{name}', 'I agree.', '{method}',
                                      p_signature_style => {text(style)}, p_signature_image_path => {text(path)}, p_signature_image_sha256 => {text(sha)},
                                      p_job_title => {text(job)}, p_company_name => {text(company)},
                                      p_signing_for_company => {str(for_company).lower()}, p_authority_confirmed => {str(authority).lower()},
                                      p_ip => '203.0.113.9', p_user_agent => 'test-agent', p_city => 'Staines', p_region => 'ENG', p_country => 'GB');"""))

        def doc_status(doc):
            return sql(f"SELECT status FROM signing_documents WHERE id = '{doc}'")

        def count(query):
            return int(sql(query))

        try:
            sql("""CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
                   CREATE SCHEMA storage;
                   CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean NOT NULL DEFAULT false);
                   CREATE SCHEMA auth;
                   CREATE TABLE auth.users (id uuid PRIMARY KEY);
                   CREATE TABLE public.invoice_vendors (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
                   -- Production's default privileges: new tables and functions in public are open to the
                   -- three API roles, and PUBLIC has no built-in EXECUTE on new functions.
                   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
                   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
                   ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;""")
            sql(f"INSERT INTO auth.users (id) VALUES ('{USER}'); INSERT INTO public.invoice_vendors (id, name) VALUES ('{VENDOR}', 'Client One'), ('{VENDOR_2}', 'Client Two');")
            for name in BEFORE:
                sql((MIGRATIONS / name).read_text())
            live_before = sql(f"SELECT md5(pg_get_functiondef('public.{LIVE_FN}'::regprocedure)) || '|' || md5(pg_get_functiondef('public.signing_record_decline(uuid, text, text, text, text, text, text)'::regprocedure))")

            # Before the migrations: the new kind, subject and events are refused.
            fails("""INSERT INTO signing_documents (kind, mode, brand, title, subject_type, subject_id, series_key, source_pdf_path, source_sha256, expires_at)
                     VALUES ('uploaded_document', 'sign', 'staff', 'x', 'employee', gen_random_uuid(), 'k', 'p', '%s', now());""" % SHA, 'signing_documents_kind_check')
            print('PASS before the migrations the new kind is refused')

            # ---- Part 1: tables and functions
            migration = (MIGRATIONS / TABLES_AND_FUNCTIONS).read_text()
            sql(migration)
            sql(migration)
            print('PASS part 1 applies, and applies again')

            # Still refused: part 1 does not widen any CHECK.
            fails("""INSERT INTO signing_documents (kind, mode, brand, title, subject_type, subject_id, series_key, source_pdf_path, source_sha256, expires_at)
                     VALUES ('uploaded_document', 'sign', 'staff', 'x', 'employee', gen_random_uuid(), 'k', 'p', '%s', now());""" % SHA, 'signing_documents_kind_check')
            fails("""INSERT INTO signing_documents (kind, mode, brand, title, subject_type, subject_id, series_key, source_pdf_path, source_sha256, expires_at)
                     VALUES ('employment_agreement', 'sign', 'staff', 'x', 'signing_upload', gen_random_uuid(), 'k', 'p', '%s', now());""" % SHA, 'signing_documents_subject_type_check')

            # ---- Part 2: the kind and the checks
            kind_migration = (MIGRATIONS / KIND_AND_CHECKS).read_text()
            sql(kind_migration)
            sql(kind_migration)
            print('PASS part 2 applies, and applies again')

            def constraint_count(table, name):
                return sql(f"SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.{table}'::regclass AND conname = '{name}' AND convalidated")
            assert constraint_count('signing_documents', 'signing_documents_kind_check') == '1'
            assert constraint_count('signing_documents', 'signing_documents_subject_type_check') == '1'
            assert constraint_count('signing_events', 'signing_events_event_check') == '1'
            assert sql("SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.signing_templates'::regclass AND conname = 'signing_templates_kind_check' AND pg_get_constraintdef(oid) LIKE '%uploaded_document%'") == '0'
            for kind in OLD_KINDS:
                sql('BEGIN; ' + f"""INSERT INTO signing_documents (kind, mode, brand, title, subject_type, subject_id, series_key, source_pdf_path, source_sha256, expires_at)
                                    VALUES ('{kind}', 'sign', 'staff', 'x', 'employee', gen_random_uuid(), 'k', 'p', '{SHA}', now());""" + ' ROLLBACK;')
            fails("""INSERT INTO signing_documents (kind, mode, brand, title, subject_type, subject_id, series_key, source_pdf_path, source_sha256, expires_at)
                     VALUES ('made_up_kind', 'sign', 'staff', 'x', 'signing_upload', gen_random_uuid(), 'k', 'p', '%s', now());""" % SHA, 'signing_documents_kind_check')
            fails("""INSERT INTO signing_documents (kind, mode, brand, title, subject_type, subject_id, series_key, source_pdf_path, source_sha256, expires_at)
                     VALUES ('uploaded_document', 'sign', 'staff', 'x', 'made_up_subject', gen_random_uuid(), 'k', 'p', '%s', now());""" % SHA, 'signing_documents_subject_type_check')
            fails("INSERT INTO signing_events (document_id, event) VALUES (gen_random_uuid(), 'made_up_event');", 'signing_events_event_check')
            print('PASS the new kind and subject are accepted, the fifteen old kinds still are, unknown values are still refused')

            # The two live functions are unchanged, byte for byte.
            live_after = sql(f"SELECT md5(pg_get_functiondef('public.{LIVE_FN}'::regprocedure)) || '|' || md5(pg_get_functiondef('public.signing_record_decline(uuid, text, text, text, text, text, text)'::regprocedure))")
            assert live_before == live_after, (live_before, live_after)
            print('PASS signing_record_signature and signing_record_decline are byte for byte unchanged')

            # ---- Grants
            for table in NEW_TABLES:
                for role in ['anon', 'authenticated', 'public']:
                    for privilege in ['SELECT', 'INSERT', 'UPDATE', 'DELETE']:
                        assert sql(f"SELECT has_table_privilege('{role}', 'public.{table}', '{privilege}')") == 'f', (table, role, privilege)
                assert sql(f"SELECT has_table_privilege('service_role', 'public.{table}', 'SELECT,INSERT,UPDATE,DELETE')") == 't', table
                assert sql(f"SELECT relrowsecurity FROM pg_class WHERE oid = 'public.{table}'::regclass") == 't', table
                assert sql(f"SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = '{table}'") == '0', table
            for function in [UPLOAD_FN, 'signing_fields_guard()', 'signing_upload_drafts_guard()']:
                for role in ['anon', 'authenticated', 'public']:
                    assert sql(f"SELECT has_function_privilege('{role}', 'public.{function}', 'EXECUTE')") == 'f', (function, role)
            assert sql(f"SELECT has_function_privilege('service_role', 'public.{UPLOAD_FN}', 'EXECUTE')") == 't'
            assert sql(f"SELECT prosecdef FROM pg_proc WHERE oid = 'public.{UPLOAD_FN}'::regprocedure") == 'f'
            assert sql("SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname LIKE 'signing%' AND p.proconfig IS NULL") == '0'
            print('PASS nothing new is granted to anon, authenticated or PUBLIC; row security on with no policy; search_path pinned on every signing function')

            # ---- Drafts
            sql(f"INSERT INTO signing_user_signatures (user_id, image_path, image_sha256) VALUES ('{USER}', 'signing_upload/sig.png', '{SHA_IMG}');")
            fails(f"INSERT INTO signing_user_signatures (user_id, image_path, image_sha256) VALUES (gen_random_uuid(), 'p.png', '{SHA_IMG}');", 'violates foreign key')
            fails(f"UPDATE signing_user_signatures SET image_sha256 = 'nope' WHERE user_id = '{USER}';", 'signing_user_signatures_image_sha256_check')
            sql(f"DELETE FROM auth.users WHERE id = '{USER}'")
            assert sql('SELECT count(*) FROM signing_user_signatures') == '0'
            print('PASS a saved signature needs a real user, a 64 character fingerprint, and goes when the user does')

            first = sql(f"INSERT INTO signing_upload_drafts (title) VALUES ('First') RETURNING id || '|' || series_id || '|' || brand;").splitlines()[0]
            first_id, first_series, first_brand = first.split('|')
            assert first_id == first_series and first_brand == 'staff', first
            second = sql(f"INSERT INTO signing_upload_drafts (title, series_id) VALUES ('Second version', '{first_id}') RETURNING id || '|' || series_id;").splitlines()[0]
            second, second_series = second.split('|')
            assert second_series == first_id and second != first_id
            fails(f"UPDATE signing_upload_drafts SET series_id = gen_random_uuid() WHERE id = '{first_id}';", 'series_id cannot be changed')
            fails("INSERT INTO signing_upload_drafts (title, brand) VALUES ('x', 'other');", 'signing_upload_drafts_brand_check')
            fails("INSERT INTO signing_upload_drafts (title) VALUES ('  ');", 'signing_upload_drafts_title_check')
            fails("INSERT INTO signing_upload_drafts (title, original_sha256) VALUES ('x', 'abc');", 'signing_upload_drafts_original_sha256_check')
            fails("INSERT INTO signing_upload_drafts (title, recipients) VALUES ('x', '{}'::jsonb);", 'signing_upload_drafts_recipients_check')
            fails("INSERT INTO signing_upload_drafts (title, owner_signed_at) VALUES ('x', now());", 'signing_upload_drafts_signoff_pair')
            print('PASS a first draft is its own series, a new version joins the series, and the series never changes')

            # The owner's sign-off is cleared when what he signed off changes, and only then.
            file_sql = f"original_pdf_path = 'signing_upload/{first_id}/original.pdf', original_sha256 = '{SHA}', page_count = 4"
            sql(f"UPDATE signing_upload_drafts SET {file_sql} WHERE id = '{first_id}';")
            sql(f"""UPDATE signing_upload_drafts SET owner_signed_at = now(), owner_signature = '{{"typed_name":"Owner","ip":"203.0.113.9"}}'::jsonb WHERE id = '{first_id}';""")
            assert sql(f"SELECT owner_signed_at IS NOT NULL AND owner_signature IS NOT NULL FROM signing_upload_drafts WHERE id = '{first_id}'") == 't'
            sql(f"UPDATE signing_upload_drafts SET message = 'A personal note', vendor_id = '{VENDOR}', updated_at = now() WHERE id = '{first_id}';")
            assert sql(f"SELECT owner_signed_at IS NOT NULL FROM signing_upload_drafts WHERE id = '{first_id}'") == 't', 'message and client link are not part of what he signs'
            for change in ["fields = '[{\"type\":\"signature\"}]'::jsonb", "recipients = '[{\"name\":\"A\"}]'::jsonb", "title = 'Renamed'", "brand = 'guest'",
                           f"original_sha256 = '{SHA_IMG}'", "page_count = 5", "pages = '[{\"w\":595}]'::jsonb"]:
                sql(f"""UPDATE signing_upload_drafts SET owner_signed_at = now(), owner_signature = '{{"typed_name":"Owner"}}'::jsonb WHERE id = '{first_id}';""")
                sql(f"UPDATE signing_upload_drafts SET {change} WHERE id = '{first_id}';")
                assert sql(f"SELECT owner_signed_at IS NULL AND owner_signature IS NULL FROM signing_upload_drafts WHERE id = '{first_id}'") == 't', change
            # A change that carries a fresh sign-off keeps it.
            sql(f"""UPDATE signing_upload_drafts SET title = 'Final title', owner_signed_at = now(), owner_signature = '{{"typed_name":"Owner"}}'::jsonb WHERE id = '{first_id}';""")
            assert sql(f"SELECT owner_signed_at IS NOT NULL FROM signing_upload_drafts WHERE id = '{first_id}'") == 't'
            print('PASS any change to the file, people, fields, title or brand clears the owner sign-off; a note or client link does not')

            # Sending a draft: needs a file, links to one document once, then freezes.
            doc = document()
            fails(f"UPDATE signing_upload_drafts SET sent_document_id = '{doc}' WHERE id = '{second}';", 'signing_upload_drafts_sent_has_file')
            sql(f"UPDATE signing_upload_drafts SET sent_document_id = '{doc}' WHERE id = '{first_id}';")
            fails(f"UPDATE signing_upload_drafts SET sent_document_id = '{doc}' WHERE id = '{first_id}';", 'a sent draft cannot be changed')
            fails(f"UPDATE signing_upload_drafts SET title = 'Edited after sending' WHERE id = '{first_id}';", 'a sent draft cannot be changed')
            fails(f"UPDATE signing_upload_drafts SET sent_document_id = NULL WHERE id = '{first_id}';", 'a sent draft cannot be changed')
            fails(f"UPDATE signing_upload_drafts SET owner_signed_at = NULL, owner_signature = NULL WHERE id = '{first_id}';", 'a sent draft cannot be changed')
            fails(f"DELETE FROM signing_upload_drafts WHERE id = '{first_id}';", 'a sent draft cannot be deleted')
            assert sql(f"SELECT title FROM signing_upload_drafts WHERE id = '{first_id}'") == 'Final title'
            # The client being deleted unlinks the sent draft rather than being blocked by it.
            sql(f"DELETE FROM invoice_vendors WHERE id = '{VENDOR}';")
            assert sql(f"SELECT vendor_id IS NULL FROM signing_upload_drafts WHERE id = '{first_id}'") == 't'
            # An unsent draft can still be edited and deleted.
            sql(f"UPDATE signing_upload_drafts SET title = 'Still a draft' WHERE id = '{second}';")
            sql(f"DELETE FROM signing_upload_drafts WHERE id = '{second}';")
            print('PASS a draft is sent once, from a stored file; after that it cannot be changed or deleted, but deleting its client unlinks it')

            # ---- Fields: shape
            shape_doc = document()
            shape_party = party(shape_doc)
            other_doc = document()
            other_party = party(other_doc)
            fails(f"""INSERT INTO signing_fields (document_id, party_id, type, page, x, y, width, height)
                      VALUES ('{shape_doc}', '{other_party}', 'text', 1, 0.1, 0.1, 0.2, 0.05);""", 'the person does not belong to this document')
            for bad, expected in [({'type': 'initials'}, 'signing_fields_type_check'), ({'page': 0}, 'signing_fields_page_check'),
                                  ({'x': '1.2'}, 'violates check constraint "signing_fields_'), ({'y': '-0.1'}, 'violates check constraint "signing_fields_y_check'),
                                  ({'w': '0'}, 'signing_fields_width_check'), ({'h': '0'}, 'signing_fields_height_check'),
                                  ({'x': '0.9', 'w': '0.2'}, 'signing_fields_inside_page'), ({'y': '0.97', 'h': '0.05'}, 'signing_fields_inside_page')]:
                try:
                    field(shape_doc, shape_party, bad.get('type', 'text'), x=bad.get('x', '0.1'), y=bad.get('y', '0.1'), w=bad.get('w', '0.2'), h=bad.get('h', '0.05'), page=bad.get('page', 1))
                    raise AssertionError(f'accepted {bad}')
                except AssertionError as error:
                    assert expected in str(error), (bad, str(error))
            fails(f"""INSERT INTO signing_fields (document_id, party_id, type, page, x, y, width, height, value)
                      VALUES ('{shape_doc}', '{shape_party}', 'checkbox', 1, 0.1, 0.1, 0.05, 0.05, 'yes');""", 'signing_fields_checkbox_value')
            # A browser's floating point noise is rounded before the checks run.
            noisy = field(shape_doc, shape_party, 'text', x='0.30000000000000004', w='0.7', y='0.30000000000000004', h='0.7')
            assert sql(f"SELECT x || '|' || width || '|' || (x + width) FROM signing_fields WHERE id = '{noisy}'") == '0.300000|0.700000|1.000000'
            print('PASS a field must belong to its document, be a known type, sit inside the page, and floating point noise is rounded away')

            # ---- send.ts: the owner and signer party rows and the field rows, with the exact columns it writes.
            # KEEP IN STEP with partyRow() and the fieldRows loop in src/lib/signing/uploads/send.ts. One bulk
            # insert there means one key set for every row; a column it leaves out would be NULL for that row
            # (PostgREST) and trip NOT NULL, which is how the owner row failed on identity_check.
            send_doc = document(status='sent')
            owner_id = sql('SELECT gen_random_uuid()')
            signer_id = sql('SELECT gen_random_uuid()')
            party_columns = ('id, document_id, role, name, email, auth_user_id, hashed_token, token_expires_at, identity_check, '
                             'identity_check_failures, signing_for_company, company_name, status, authority_confirmed, reminder_count')
            sql(f"""INSERT INTO signing_parties ({party_columns}) VALUES
                      ('{owner_id}', '{send_doc}', 'company', 'Peter Pitcher', NULL, NULL, NULL, NULL, 'none', 0, false, NULL, 'pending', false, 0),
                      ('{signer_id}', '{send_doc}', 'client', 'Sam Signer', 'sam@example.com', NULL, md5(random()::text), now() + interval '30 days',
                       'none', 0, true, 'Acme Ltd', 'pending', false, 0);""")
            field_columns = 'id, document_id, party_id, type, label, required, page, x, y, width, height, value, filled_at'
            sql(f"""INSERT INTO signing_fields ({field_columns}) VALUES
                      (gen_random_uuid(), '{send_doc}', '{owner_id}', 'signature', NULL, true, 1, 0.1, 0.1, 0.2, 0.05, NULL, NULL),
                      (gen_random_uuid(), '{send_doc}', '{owner_id}', 'text', 'Company number', true, 1, 0.1, 0.2, 0.2, 0.05, '12345678', now()),
                      (gen_random_uuid(), '{send_doc}', '{signer_id}', 'signature', NULL, true, 2, 0.1, 0.1, 0.2, 0.05, NULL, NULL),
                      (gen_random_uuid(), '{send_doc}', '{signer_id}', 'date_signed', NULL, false, 2, 0.4, 0.1, 0.2, 0.05, NULL, NULL);""")
            assert count(f"SELECT count(*) FROM signing_parties WHERE document_id = '{send_doc}' AND identity_check = 'none' AND status = 'pending'") == 2
            assert count(f"SELECT count(*) FROM signing_fields WHERE document_id = '{send_doc}'") == 4
            # The shape that failed in production: a NULL for a NOT NULL column with a default.
            fails(f"""INSERT INTO signing_parties ({party_columns}) VALUES
                      (gen_random_uuid(), '{send_doc}', 'company', 'Owner', NULL, NULL, NULL, NULL, NULL, 0, false, NULL, 'pending', false, 0);""", 'identity_check')
            print('PASS the owner and signer party rows and the field rows send.ts writes are accepted, and a NULL identity_check is refused')

            # ---- Fields: frozen once written
            frozen = field(shape_doc, shape_party, 'text', label='Company number')
            fails(f"DELETE FROM signing_fields WHERE id = '{frozen}';", 'a field cannot be deleted')
            for column, value in [('x', '0.5'), ('page', '2'), ('type', "'checkbox'"), ('label', "'Other'"), ('required', 'true'), ('width', '0.3'),
                                  ('party_id', f"'{other_party}'"), ('document_id', f"'{other_doc}'")]:
                fails(f"UPDATE signing_fields SET {column} = {value} WHERE id = '{frozen}';", 'only value and filled_at can change')
            sql(f"UPDATE signing_fields SET value = '12345678', filled_at = now() WHERE id = '{frozen}';")
            sql(f"UPDATE signing_fields SET value = '87654321' WHERE id = '{frozen}';")
            sql(f"UPDATE signing_documents SET status = 'voided' WHERE id = '{shape_doc}';")
            fails(f"UPDATE signing_fields SET value = 'after void' WHERE id = '{frozen}';", 'once the person has signed or the document is closed')
            sql(f"UPDATE signing_fields SET value = value WHERE id = '{frozen}';")
            print('PASS a field cannot be deleted or moved; its value can change while its person can sign, and not once the document is closed')

            # ---- The signature function: refusals first
            doc_one = document()
            owner = party(doc_one, role='company', name='Owner', viewed=False, token=False)
            client = party(doc_one, role='client', name='Client', for_company=False)
            owner_sig = field(doc_one, owner, 'signature', required=True)
            owner_date = field(doc_one, owner, 'date_signed')
            client_sig = field(doc_one, client, 'signature', required=True)
            client_name = field(doc_one, client, 'full_name', required=True)
            client_date = field(doc_one, client, 'date_signed')
            company_no = field(doc_one, client, 'text', required=True, label='Company number')
            vat_no = field(doc_one, client, 'text', required=False, label='VAT number')
            agree = field(doc_one, client, 'checkbox', required=True)

            assert upload_sign(str(sql("SELECT gen_random_uuid()")), style='typed')['reason'] == 'not_found'
            plain = document(kind='employment_agreement', subject_type='employee')
            plain_party = party(plain, role='worker')
            assert upload_sign(plain_party, style='typed')['reason'] == 'wrong_kind'
            assert doc_status(plain) == 'sent'

            def untouched():
                """Nothing a refusal could have written is there."""
                assert sql(f"SELECT count(*) FROM signing_parties WHERE id = '{client}' AND status = 'pending' AND signature_style IS NULL AND job_title IS NULL AND signed_at IS NULL") == '1'
                assert sql(f"SELECT count(*) FROM signing_fields WHERE party_id = '{client}' AND type IN ('signature', 'full_name', 'date_signed') AND value IS NOT NULL") == '0'
                assert sql(f"SELECT count(*) FROM signing_events WHERE party_id = '{client}'") == '0'
                assert doc_status(doc_one) in ('sent', 'part_signed')

            # The owner signs first, by sender, with an image, before anyone has opened anything.
            refused = upload_sign(owner, method='sender')
            assert refused['reason'] == 'signature_style_missing', refused
            refused = upload_sign(owner, method='sender', style='image')
            assert refused['reason'] == 'signature_image_missing', refused
            refused = upload_sign(owner, method='sender', style='drawn', path='signing_upload/x/signatures/o.png', sha='nope')
            assert refused['reason'] == 'signature_image_missing', refused
            assert upload_sign(owner, method='sender', style='scribble')['reason'] == 'signature_style_invalid'
            assert sql(f"SELECT status || '|' || coalesce(signature_style, '-') FROM signing_parties WHERE id = '{owner}'") == 'pending|-'
            result = upload_sign(owner, method='sender', style='image', path=f'signing_upload/{doc_one}/signatures/{owner}.png', sha=SHA_IMG, name='Owner Name')
            assert result == {'ok': True, 'document_id': doc_one, 'document_status': 'part_signed', 'completed': False}, result
            assert sql(f"SELECT status || '|' || method || '|' || signature_style || '|' || signature_image_sha256 || '|' || signed_ip || '|' || signed_city || '|' || typed_name FROM signing_parties WHERE id = '{owner}'") \
                == f'signed|sender|image|{SHA_IMG}|203.0.113.9|Staines|Owner Name'
            assert sql(f"SELECT value FROM signing_fields WHERE id = '{owner_sig}'") == 'image'
            assert sql(f"SELECT value = to_char(now() AT TIME ZONE 'Europe/London', 'DD Mon YYYY') AND filled_at IS NOT NULL FROM signing_fields WHERE id = '{owner_date}'") == 't'
            assert sql(f"SELECT count(*) FROM signing_events WHERE party_id = '{owner}' AND event = 'signature_added' AND ip = '203.0.113.9' AND meta->>'style' = 'image'") == '1'
            assert sql(f"SELECT count(*) FROM signing_events WHERE party_id = '{owner}' AND event = 'signed'") == '1'
            print('PASS the owner signs by sender before anyone opens it: image stored, address and device recorded, date filled, one signature_added event')

            # The signer: refused until the document was served, then until every answer is in.
            # Never served: the live reason wins even though the answers are also incomplete.
            sql(f"UPDATE signing_parties SET document_viewed_at = NULL WHERE id = '{client}'")
            sql(f"UPDATE signing_fields SET value = '12345678' WHERE id = '{company_no}'")
            sql(f"UPDATE signing_fields SET value = 'true' WHERE id = '{agree}'")
            result = upload_sign(client, style='typed')
            assert result['reason'] == 'document_not_viewed', result
            sql(f"UPDATE signing_fields SET value = NULL WHERE id = '{company_no}'")
            assert upload_sign(client, style='typed')['reason'] == 'document_not_viewed'
            untouched()
            sql(f"UPDATE signing_parties SET document_viewed_at = now() WHERE id = '{client}'")
            sql(f"UPDATE signing_fields SET value = '12345678' WHERE id = '{company_no}'")
            print('PASS a signer cannot sign before the document was served, and a refusal writes nothing')

            sql(f"UPDATE signing_fields SET value = '  ' WHERE id = '{company_no}'")
            refused = upload_sign(client, style='typed')
            assert refused['reason'] == 'required_fields_missing' and refused['field_ids'] == [company_no], refused
            assert refused['document_id'] == doc_one and refused['document_status'] == 'part_signed'
            untouched()
            sql(f"UPDATE signing_fields SET value = 'false' WHERE id = '{agree}'")
            refused = upload_sign(client, style='typed')
            assert set(refused['field_ids']) == {company_no, agree}, refused
            untouched()
            sql(f"UPDATE signing_fields SET value = '12345678' WHERE id = '{company_no}'; UPDATE signing_fields SET value = 'true' WHERE id = '{agree}'")
            print('PASS a blank required text box or an unticked required tick box refuses the signature, naming the fields, and writes nothing')

            assert upload_sign(client)['reason'] == 'signature_style_missing'
            assert upload_sign(client, style='image')['reason'] == 'signature_image_missing'
            assert upload_sign(client, style='drawn', path='p.png', sha='short')['reason'] == 'signature_image_missing'
            untouched()
            # Signing for a company needs the authority tick and a job title.
            assert upload_sign(client, style='typed', for_company=True, company='Acme Ltd')['reason'] == 'authority_not_confirmed'
            assert upload_sign(client, style='typed', for_company=True, authority=True, job='  ')['reason'] == 'job_title_missing'
            untouched()
            # The owner marked this signer as signing for a company: the caller cannot switch that off.
            sql(f"UPDATE signing_parties SET signing_for_company = true, company_name = 'Acme Ltd' WHERE id = '{client}'")
            assert upload_sign(client, style='typed', for_company=False)['reason'] == 'authority_not_confirmed'
            untouched()
            sql(f"UPDATE signing_parties SET signing_for_company = false, company_name = NULL WHERE id = '{client}'")
            print('PASS an unfinished signature style, a missing authority tick or job title, and a company flag the caller tries to drop are all refused')

            # The live function's reasons come first, and take nothing with them.
            sql(f"UPDATE signing_parties SET token_expires_at = now() - interval '1 minute' WHERE id = '{client}'")
            assert upload_sign(client, style='typed')['reason'] == 'link_expired'
            untouched()
            sql(f"UPDATE signing_parties SET token_expires_at = now() + interval '1 day' WHERE id = '{client}'")
            sql(f"UPDATE signing_fields SET value = NULL WHERE id = '{company_no}'")
            sql(f"UPDATE signing_documents SET status = 'voided' WHERE id = '{doc_one}'")
            assert upload_sign(client, style='typed')['reason'] == 'document_voided'
            sql(f"UPDATE signing_documents SET status = 'part_signed' WHERE id = '{doc_one}'")
            sql(f"UPDATE signing_documents SET expires_at = now() - interval '1 minute' WHERE id = '{doc_one}'")
            assert upload_sign(client, style='typed')['reason'] == 'document_expired'
            sql(f"UPDATE signing_documents SET expires_at = now() + interval '30 days' WHERE id = '{doc_one}'")
            sql(f"UPDATE signing_fields SET value = '12345678' WHERE id = '{company_no}'")
            untouched()
            print('PASS a voided document, an expired document and an expired link are refused with the live reason, and nothing is written')

            # A complete signature: the client is the second of two, so the document completes.
            result = upload_sign(client, style='drawn', path=f'signing_upload/{doc_one}/signatures/{client}.png', sha=SHA_IMG,
                                 job='Director', company='Acme Ltd', for_company=True, authority=True, name='Client Person')
            assert result == {'ok': True, 'document_id': doc_one, 'document_status': 'completed', 'completed': True}, result
            assert doc_status(doc_one) == 'completed'
            assert sql(f"""SELECT signature_style || '|' || signature_image_path || '|' || job_title || '|' || company_name || '|' || signing_for_company || '|' || authority_confirmed
                           FROM signing_parties WHERE id = '{client}'""") == f'drawn|signing_upload/{doc_one}/signatures/{client}.png|Director|Acme Ltd|true|true'
            assert sql(f"SELECT value FROM signing_fields WHERE id = '{client_sig}'") == 'drawn'
            assert sql(f"SELECT value FROM signing_fields WHERE id = '{client_name}'") == 'Client Person'
            assert sql(f"SELECT value = to_char(now() AT TIME ZONE 'Europe/London', 'DD Mon YYYY') FROM signing_fields WHERE id = '{client_date}'") == 't'
            assert sql(f"SELECT value IS NULL FROM signing_fields WHERE id = '{vat_no}'") == 't', 'an optional box left empty stays empty'
            assert sql(f"SELECT count(*) FROM signing_events WHERE document_id = '{doc_one}' AND event = 'completed'") == '1'
            assert sql(f"SELECT count(*) FROM signing_events WHERE document_id = '{doc_one}' AND event = 'signed'") == '2'
            assert sql(f"SELECT count(*) FROM signing_events WHERE document_id = '{doc_one}' AND event = 'signature_added'") == '2'
            assert upload_sign(client, style='typed')['reason'] == 'already_signed'
            fails(f"UPDATE signing_fields SET value = 'tampered' WHERE id = '{company_no}';", 'once the person has signed or the document is closed')
            fails(f"UPDATE signing_fields SET filled_at = now() WHERE id = '{client_name}';", 'once the person has signed or the document is closed')
            print('PASS a complete signature is recorded with its fields, the document completes, signing twice is refused, and signed answers are frozen')

            # Two outside signers: part signed after the first, completed after the second.
            doc_two = document()
            owner_two = party(doc_two, role='company', name='Owner', viewed=False, token=False)
            alice = party(doc_two, role='client', name='Alice')
            bob = party(doc_two, role='customer', name='Bob')
            for who in (owner_two, alice, bob):
                field(doc_two, who, 'signature', required=True)
                field(doc_two, who, 'date_signed')
            assert upload_sign(owner_two, method='sender', style='typed')['document_status'] == 'part_signed'
            assert upload_sign(alice, style='typed')['document_status'] == 'part_signed'
            assert doc_status(doc_two) == 'part_signed'
            last = upload_sign(bob, style='typed')
            assert last['completed'] is True and doc_status(doc_two) == 'completed', last
            assert sql(f"SELECT count(*) FROM signing_events WHERE document_id = '{doc_two}' AND event = 'completed'") == '1'
            print('PASS two outside signers: part signed after the first, completed after the second, one completed event')

            # The live function still serves a different kind exactly as before.
            plain_two = document(kind='employment_agreement', subject_type='employee')
            plain_worker = party(plain_two, role='worker')
            live = json.loads(sql(f"SELECT signing_record_signature('{plain_worker}', 'Test Example', 'I agree.', 'link', '203.0.113.9', 'test-agent', 'Staines', 'ENG', 'GB');"))
            assert live == {'ok': True, 'document_id': plain_two, 'document_status': 'completed', 'completed': True}, live
            assert sql(f"SELECT count(*) FROM signing_events WHERE document_id = '{plain_two}' AND event = 'signature_added'") == '0'
            print('PASS the live signing_record_signature still signs an ordinary kind, and writes no uploaded-document evidence')

            # ---- A field saved at the same instant as a signature never lands after it.
            doc_race = document()
            race_party = party(doc_race)
            race_text = field(doc_race, race_party, 'text', required=True, value='before')
            field(doc_race, race_party, 'signature', required=True)
            holder = subprocess.Popen([str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-At', '-v', 'ON_ERROR_STOP=1'], text=True,
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            holder.stdin.write(f"BEGIN; SELECT {UPLOAD_FN.split('(')[0]}('{race_party}', 'Racer', 'I agree.', 'link', p_signature_style => 'typed'); SELECT pg_sleep(1.5); COMMIT;\n")
            holder.stdin.flush()
            time.sleep(0.6)
            started = time.time()
            late = psql(f"UPDATE signing_fields SET value = 'changed after' WHERE id = '{race_text}';")
            waited = time.time() - started
            holder.communicate()
            assert late.returncode and 'once the person has signed or the document is closed' in late.stderr, late.stderr or 'update succeeded'
            assert waited > 0.5, f'the update did not wait for the signature ({waited:.2f}s)'
            assert sql(f"SELECT value FROM signing_fields WHERE id = '{race_text}'") == 'before'
            print(f'PASS a field saved while a signature is being recorded waits for it, then is refused (waited {waited:.1f}s)')

            # ---- Running both migrations again, now there is data, changes nothing.
            sql(migration)
            sql(kind_migration)
            assert sql("SELECT count(*) FROM signing_documents WHERE kind = 'uploaded_document'") == '7'
            assert live_before == sql(f"SELECT md5(pg_get_functiondef('public.{LIVE_FN}'::regprocedure)) || '|' || md5(pg_get_functiondef('public.signing_record_decline(uuid, text, text, text, text, text, text)'::regprocedure))")
            print('PASS applying both migrations again over real data changes nothing')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(work / 'db'), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
