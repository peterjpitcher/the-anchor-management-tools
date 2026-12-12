#!/usr/bin/env python3
"""Test the pay_change_notice signing kind migration in a disposable local Postgres.

Applies the document signing foundation and every later migration that changes
signing_documents_kind_check, in order, to an empty cluster that has only the Supabase roles and a
stand-in storage.buckets table. Then applies 20261212120000_signing_pay_change_notice_kind.sql and
checks that the new kind is refused before it and accepted after it, that every one of the nineteen
earlier kinds is still accepted, that an unknown kind is still refused, that the constraint is
validated, and that running it twice changes nothing.

Synthetic data only, on a Unix socket with no network listener.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))
MIGRATIONS = ROOT / 'supabase/migrations'
BEFORE = [
    '20261013080854_document_signing_foundation.sql',
    '20261013080952_document_signing_template_drafts.sql',
    '20261014084753_signing_deposit_deduction_agreement.sql',
    '20261103141853_training_signing_kinds.sql',
    '20261204113020_document_signing_uploaded_document_kind.sql',
    '20261211094010_signing_keyholder_agreement_kind.sql',
    '20261211160029_staff_handbook_and_alcohol_authorisation.sql',
]
THIS = '20261212120000_signing_pay_change_notice_kind.sql'
EARLIER_KINDS = [
    'employment_agreement', 'terms_variation', 'policy_acknowledgement', 'deduction_consent', 'working_time_opt_out',
    'guardian_consent', 'job_offer', 'private_booking_contract', 'private_booking_waiver', 'quote_acceptance',
    'client_agreement', 'supplier_confirmation', 'deposit_deduction_agreement', 'training_completion', 'training_signoff',
    'uploaded_document', 'keyholder_agreement', 'staff_handbook', 'alcohol_sales_authorisation',
]
SHA = 'a' * 64
SUBJECT = '00000000-0000-0000-0000-00000000aaaa'


def main():
    # Short prefix: a Unix socket path over 103 bytes fails.
    with tempfile.TemporaryDirectory(prefix='pcn-', dir='/tmp') as folder:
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

        def document(kind, extra=''):
            return f"""{extra}INSERT INTO signing_documents (id, kind, mode, brand, title, subject_type, subject_id, series_key, version, source_pdf_path, source_sha256, expires_at)
                       VALUES (gen_random_uuid(), '{kind}', 'acknowledge', 'staff', 'Test', 'employee', '{SUBJECT}', 'k:{kind}', 1, 'p/{kind}.pdf', '{SHA}', now() + interval '30 days');"""

        try:
            sql("""CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
                   CREATE SCHEMA storage;
                   CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean NOT NULL DEFAULT false);
                   -- The handbook migration adds a column to this table; nothing here reads it.
                   CREATE TABLE public.employee_health_records (employee_id uuid);""")
            for name in BEFORE:
                sql((MIGRATIONS / name).read_text())
            print('PASS the foundation and the seven later kind migrations apply in order')

            fails(document('pay_change_notice'), 'signing_documents_kind_check')
            print('PASS before the migration the pay_change_notice kind is refused')

            migration = (MIGRATIONS / THIS).read_text()
            sql(migration)
            sql('BEGIN; ' + document('pay_change_notice') + ' ROLLBACK;')
            print('PASS after the migration the pay_change_notice kind is accepted')

            for kind in EARLIER_KINDS:
                sql('BEGIN; ' + document(kind) + ' ROLLBACK;')
            fails(document('made_up_kind'), 'signing_documents_kind_check')
            print('PASS all nineteen earlier kinds are still accepted and an unknown kind is still refused')

            checks = sql("""SELECT count(*) FROM pg_constraint
                            WHERE conrelid = 'public.signing_documents'::regclass AND contype = 'c'
                              AND conname = 'signing_documents_kind_check' AND convalidated""")
            assert checks == '1', checks
            sql(migration)
            assert sql("""SELECT count(*) FROM pg_constraint
                          WHERE conrelid = 'public.signing_documents'::regclass AND conname = 'signing_documents_kind_check' AND convalidated""") == '1'
            sql('BEGIN; ' + document('pay_change_notice') + ' ROLLBACK;')
            fails(document('made_up_kind'), 'signing_documents_kind_check')
            print('PASS running the migration again changes nothing: one validated constraint, the new kind still accepted')

            # The rollback in the migration's header puts it back exactly.
            sql("""BEGIN;
                   ALTER TABLE public.signing_documents
                     DROP CONSTRAINT signing_documents_kind_check,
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
                   COMMIT;""")
            fails(document('pay_change_notice'), 'signing_documents_kind_check')
            sql('BEGIN; ' + document('staff_handbook') + ' ROLLBACK;')
            print('PASS the rollback in the migration header restores the previous constraint')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(work / 'db'), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
