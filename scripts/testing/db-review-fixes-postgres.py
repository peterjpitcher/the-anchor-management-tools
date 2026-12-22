#!/usr/bin/env python3
"""Run the December 2026 review migrations in an isolated socket-only PostgreSQL database.

Covers, against a minimal stand-in for the production schema:
  20261219130000 user_has_permission STABLE, and a bare policy call wrapped once per statement
  20261219130100 authenticated can no longer update profiles.email, but can update its own name
  20261219130200 update_quote_transaction: permission guard, editable-state guard, atomic replace
  20261219130300 update_review_feedback_status: append, first-handled stamp, service_role only
  20261219130400 the single-column messages index goes, the composite ones stay
Each migration also runs inside BEGIN ... ROLLBACK first, which must leave nothing behind.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATIONS = [ROOT / 'supabase/migrations' / name for name in [
    '20261219130000_user_has_permission_stable_initplan_batch_three.sql',
    '20261219130100_profiles_email_not_user_updatable.sql',
    '20261219130200_update_quote_transaction.sql',
    '20261219130300_review_feedback_status_atomic_notes.sql',
    '20261219130400_drop_redundant_messages_customer_index.sql',
]]

EDITOR = '00000000-0000-0000-0000-00000000000e'
VIEWER = '00000000-0000-0000-0000-00000000000f'
QUOTE = '10000000-0000-0000-0000-000000000001'
ACCEPTED = '10000000-0000-0000-0000-000000000002'
FEEDBACK = '20000000-0000-0000-0000-000000000001'

SETUP = rf"""
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
 $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub', '')::uuid $$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

CREATE TABLE public.permissions(id serial primary key, module_name text, action text);
CREATE TABLE public.role_permissions(role_id int, permission_id int);
CREATE TABLE public.user_roles(user_id uuid, role_id int);
INSERT INTO public.permissions(module_name, action) VALUES ('invoices', 'edit'), ('events', 'manage');
INSERT INTO public.role_permissions VALUES (1, 1), (1, 2);
INSERT INTO public.user_roles VALUES ('{EDITOR}', 1);

CREATE FUNCTION public.user_has_permission(p_user_id uuid, p_module_name text, p_action text) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM public.user_roles ur JOIN public.role_permissions rp ON ur.role_id = rp.role_id
    JOIN public.permissions p ON rp.permission_id = p.id
    WHERE ur.user_id = p_user_id AND p.module_name = p_module_name AND p.action = p_action);
END $$;
ALTER FUNCTION public.user_has_permission(uuid, text, text) SET search_path = public, pg_catalog;
REVOKE ALL ON FUNCTION public.user_has_permission(uuid, text, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.user_has_permission(uuid, text, text) TO authenticated, service_role;

CREATE FUNCTION public.assert_rpc_permission(p_module text, p_action text) RETURNS void
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_catalog' AS $$
DECLARE v_role text; v_uid uuid;
BEGIN
  v_role := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  IF v_role = 'service_role' THEN RETURN; END IF;
  v_uid := auth.uid();
  IF v_uid IS NULL OR NOT public.user_has_permission(v_uid, p_module, p_action) THEN
    RAISE EXCEPTION 'permission_denied: %.%', p_module, p_action USING errcode = '42501';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.assert_rpc_permission(text, text) FROM public, anon, authenticated;

-- One policy written after batch two (bare call), one already wrapped.
CREATE TABLE public.calendar_notes(id int primary key, note text);
ALTER TABLE public.calendar_notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY notes_manage ON public.calendar_notes FOR UPDATE TO authenticated
 USING (public.user_has_permission(auth.uid(), 'events', 'manage') OR public.user_has_permission(auth.uid(), 'settings', 'manage'))
 WITH CHECK (public.user_has_permission(auth.uid(), 'events', 'manage'));
CREATE POLICY notes_view ON public.calendar_notes FOR SELECT TO authenticated
 USING ((SELECT public.user_has_permission(auth.uid(), 'events', 'manage')));
GRANT SELECT, UPDATE ON public.calendar_notes TO authenticated;
INSERT INTO public.calendar_notes VALUES (1, 'a'), (2, 'b');

CREATE TABLE public.profiles(id uuid primary key, email text, full_name text, first_name text, last_name text,
 avatar_url text, sms_notifications boolean, email_notifications boolean, created_at timestamptz default now(),
 updated_at timestamptz not null default now());
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_update ON public.profiles FOR UPDATE USING (auth.uid() = id) WITH CHECK (auth.uid() = id);
CREATE POLICY own_read ON public.profiles FOR SELECT TO authenticated USING (true);
GRANT ALL ON public.profiles TO anon, authenticated, service_role;
INSERT INTO public.profiles(id, email, full_name) VALUES ('{EDITOR}', 'me@example.com', 'Me');

CREATE TABLE public.quotes(id uuid primary key, quote_number varchar(50) not null, vendor_id uuid,
 quote_date date not null default current_date, valid_until date not null, reference varchar(200),
 status varchar(20) default 'draft', quote_discount_percentage numeric(5,2) default 0,
 subtotal_amount numeric(10,2) default 0, discount_amount numeric(10,2) default 0, vat_amount numeric(10,2) default 0,
 total_amount numeric(10,2) default 0, notes text, internal_notes text, converted_to_invoice_id uuid,
 created_at timestamptz default now(), updated_at timestamptz default '2026-01-01');
CREATE TABLE public.quote_line_items(id uuid primary key default gen_random_uuid(),
 quote_id uuid not null references public.quotes(id) on delete cascade, catalog_item_id uuid,
 description text not null, quantity numeric(10,3) default 1, unit_price numeric(10,2) default 0,
 discount_percentage numeric(5,2) default 0, vat_rate numeric(5,2) default 20,
 subtotal_amount numeric(10,2) GENERATED ALWAYS AS (quantity * unit_price) STORED);
INSERT INTO public.quotes(id, quote_number, valid_until, reference, notes, total_amount, status) VALUES
 ('{QUOTE}', 'QTE-1', '2027-01-31', 'ref-kept', 'notes-old', 120, 'sent'),
 ('{ACCEPTED}', 'QTE-2', '2027-01-31', null, null, 50, 'accepted');
INSERT INTO public.quote_line_items(quote_id, description, quantity, unit_price) VALUES
 ('{QUOTE}', 'old line', 1, 100), ('{ACCEPTED}', 'kept line', 1, 50);

CREATE TABLE public.review_feedback(id uuid primary key, status text not null default 'new'
 CHECK (status IN ('new','in_progress','resolved','dismissed')), handled_by uuid, handled_at timestamptz,
 staff_notes text, updated_at timestamptz not null default now());
ALTER TABLE public.review_feedback ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.review_feedback TO service_role;
INSERT INTO public.review_feedback(id, staff_notes) VALUES ('{FEEDBACK}', '');

CREATE TABLE public.messages(id serial primary key, customer_id uuid, created_at timestamptz default now());
CREATE INDEX idx_messages_customer_id ON public.messages (customer_id);
CREATE INDEX idx_messages_customer_id_created_at ON public.messages (customer_id, created_at);
CREATE INDEX idx_messages_customer_created ON public.messages (customer_id, created_at DESC);
"""

SNAPSHOT = """SELECT md5(concat_ws('|',
 (SELECT provolatile FROM pg_proc WHERE proname = 'user_has_permission'),
 (SELECT string_agg(polname || coalesce(pg_get_expr(polqual, polrelid), '') || coalesce(pg_get_expr(polwithcheck, polrelid), ''), ',' ORDER BY polname) FROM pg_policy),
 (SELECT string_agg(attname || coalesce(attacl::text, ''), ',' ORDER BY attname) FROM pg_attribute WHERE attrelid = 'public.profiles'::regclass AND attnum > 0),
 (SELECT relacl::text FROM pg_class WHERE oid = 'public.profiles'::regclass),
 (SELECT count(*) FROM pg_proc WHERE proname IN ('update_quote_transaction', 'update_review_feedback_status')),
 (SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes WHERE tablename = 'messages')))"""


def as_user(uid, role='authenticated'):
    return f"SET LOCAL ROLE {role}; SELECT set_config('request.jwt.claims', '{{\"sub\":\"{uid}\",\"role\":\"{role}\"}}', true);"


def main():
    with tempfile.TemporaryDirectory(prefix='db-review-fixes-') as tmp:
        work = Path(tmp)
        cluster, socket = work / 'data', work / 'socket'
        socket.mkdir()
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([
            str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'),
            '-o', f"-c listen_addresses='' -c unix_socket_directories='{socket}'", '-w', 'start',
        ], check=True, capture_output=True)
        command = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1']

        def sql(text):
            done = subprocess.run(command, input=text, text=True, capture_output=True)
            if done.returncode:
                raise RuntimeError(done.stderr)
            return done.stdout.strip()

        def fails(text, needle, label):
            done = subprocess.run(command, input=text, text=True, capture_output=True)
            if done.returncode == 0 or needle not in done.stderr:
                raise RuntimeError(f'FAIL {label}: {done.stderr or done.stdout}')
            print('PASS ' + label)

        def check(expression, label):
            if sql(f'SELECT ({expression})::text;') != 'true':
                raise RuntimeError('FAIL ' + label)
            print('PASS ' + label)

        try:
            sql(SETUP)
            before = sql(SNAPSHOT + ';')
            sql('BEGIN;' + ''.join(m.read_text().replace('begin;', '').replace('commit;', '') for m in MIGRATIONS) + 'ROLLBACK;')
            check(f"({SNAPSHOT}) = '{before}'", 'a rolled-back run changes nothing')

            for migration in MIGRATIONS:
                sql(migration.read_text())

            # 1. STABLE and the policy wrap
            check("(SELECT provolatile = 's' AND prosecdef AND proconfig IS NOT NULL FROM pg_proc WHERE proname = 'user_has_permission')",
                  'user_has_permission is STABLE and keeps SECURITY DEFINER and its search_path')
            check("(SELECT regexp_count(q, 'user_has_permission\\(') = 2 AND regexp_count(q, 'SELECT user_has_permission\\(') = 2 "
                  "AND regexp_count(c, 'user_has_permission\\(') = 1 AND regexp_count(c, 'SELECT user_has_permission\\(') = 1 "
                  "FROM (SELECT pg_get_expr(polqual, polrelid) AS q, pg_get_expr(polwithcheck, polrelid) AS c FROM pg_policy WHERE polname = 'notes_manage') p)",
                  'a bare policy call written after batch two is wrapped')
            assert sql(f"BEGIN; {as_user(EDITOR)} SELECT count(*) FROM public.calendar_notes; ROLLBACK;").splitlines()[-1] == '2'
            assert sql(f"BEGIN; {as_user(VIEWER)} SELECT count(*) FROM public.calendar_notes; ROLLBACK;").splitlines()[-1] == '0'
            print('PASS who can read the policy-protected rows is unchanged')
            sql(MIGRATIONS[0].read_text())
            print('PASS the batch three migration is safe to re-run')

            # 2. profiles.email
            fails(f"BEGIN; {as_user(EDITOR)} UPDATE public.profiles SET email = 'evil@example.com' WHERE id = '{EDITOR}'; ROLLBACK;",
                  'permission denied', 'authenticated cannot update its own profiles.email')
            sql(f"BEGIN; {as_user(EDITOR)} UPDATE public.profiles SET full_name = 'New', avatar_url = 'a.png', sms_notifications = false, "
                f"email_notifications = true, updated_at = now() WHERE id = '{EDITOR}'; COMMIT;")
            check(f"(SELECT full_name = 'New' AND email = 'me@example.com' FROM public.profiles WHERE id = '{EDITOR}')",
                  'authenticated can still update the profile page columns')
            sql(f"BEGIN; SET LOCAL ROLE service_role; UPDATE public.profiles SET email = 'moved@example.com' WHERE id = '{EDITOR}'; COMMIT;")
            check(f"(SELECT email = 'moved@example.com' FROM public.profiles WHERE id = '{EDITOR}')", 'service_role can still move the email')

            # 3. update_quote_transaction
            payload = "'{\"vendor_id\":null,\"quote_date\":\"2026-12-19\",\"valid_until\":\"2027-02-28\",\"quote_discount_percentage\":0," \
                      "\"subtotal_amount\":30,\"discount_amount\":0,\"vat_amount\":6,\"total_amount\":36}'::jsonb"
            lines = "'[{\"description\":\"new a\",\"quantity\":1,\"unit_price\":10,\"discount_percentage\":0,\"vat_rate\":20,\"catalog_item_id\":null}," \
                    "{\"description\":\"new b\",\"quantity\":2,\"unit_price\":10,\"discount_percentage\":0,\"vat_rate\":20}]'::jsonb"
            fails(f"BEGIN; {as_user(VIEWER)} SELECT public.update_quote_transaction('{QUOTE}', {payload}, {lines}); ROLLBACK;",
                  'permission_denied: invoices.edit', 'a user without invoices:edit is refused')
            fails(f"BEGIN; {as_user(EDITOR)} SELECT public.update_quote_transaction('{QUOTE}', {payload}, '[]'::jsonb); ROLLBACK;",
                  'At least one line item is required', 'an empty line list is refused')
            fails(f"BEGIN; SET LOCAL ROLE anon; SELECT public.update_quote_transaction('{QUOTE}', {payload}, {lines}); ROLLBACK;",
                  'permission denied for function', 'anon cannot execute it')
            out = sql(f"BEGIN; {as_user(EDITOR)} SELECT public.update_quote_transaction('{QUOTE}', {payload}, {lines})->>'total_amount'; COMMIT;")
            assert out.splitlines()[-1] == '36.00', out
            check(f"(SELECT total_amount = 36 AND valid_until = '2027-02-28' AND reference = 'ref-kept' AND notes = 'notes-old' "
                  f"AND updated_at > '2026-06-01' FROM public.quotes WHERE id = '{QUOTE}')",
                  'the header is updated, keys left out are kept')
            check(f"(SELECT string_agg(description, ',' ORDER BY description) = 'new a,new b' FROM public.quote_line_items WHERE quote_id = '{QUOTE}')",
                  'the line items are replaced')
            out = sql(f"BEGIN; {as_user(EDITOR)} SELECT coalesce(public.update_quote_transaction('{ACCEPTED}', {payload}, {lines})::text, 'NULL'); COMMIT;")
            assert out.splitlines()[-1] == 'NULL', out
            check(f"(SELECT total_amount = 50 FROM public.quotes WHERE id = '{ACCEPTED}') AND "
                  f"(SELECT count(*) = 1 FROM public.quote_line_items WHERE quote_id = '{ACCEPTED}' AND description = 'kept line')",
                  'an accepted quote returns null and is left untouched')
            bad_lines = "'[{\"description\":\"ok\",\"quantity\":1,\"unit_price\":1},{\"description\":null,\"quantity\":1,\"unit_price\":1}]'::jsonb"
            fails(f"BEGIN; {as_user(EDITOR, 'service_role')} SELECT public.update_quote_transaction('{QUOTE}', {payload}, {bad_lines}); COMMIT;",
                  'null value', 'a bad line fails the whole call')
            check(f"(SELECT string_agg(description, ',' ORDER BY description) = 'new a,new b' FROM public.quote_line_items WHERE quote_id = '{QUOTE}') "
                  f"AND (SELECT total_amount = 36 FROM public.quotes WHERE id = '{QUOTE}')", 'and leaves the quote and its lines as they were')

            # 4. update_review_feedback_status
            fails(f"BEGIN; {as_user(EDITOR)} SELECT public.update_review_feedback_status('{FEEDBACK}', 'resolved', '{EDITOR}', 'x'); ROLLBACK;",
                  'permission denied for function', 'authenticated cannot execute the feedback function')
            sql(f"BEGIN; SET LOCAL ROLE service_role; SELECT public.update_review_feedback_status('{FEEDBACK}', 'new', '{EDITOR}', '19 Dec, PP: first'); COMMIT;")
            check(f"(SELECT staff_notes = '19 Dec, PP: first' AND handled_at IS NULL AND status = 'new' FROM public.review_feedback)",
                  'a note on an empty-notes item is the first line and does not mark it handled')
            sql(f"BEGIN; SET LOCAL ROLE service_role; SELECT public.update_review_feedback_status('{FEEDBACK}', 'in_progress', '{EDITOR}', '19 Dec, AB: second'); COMMIT;")
            check(f"(SELECT staff_notes = E'19 Dec, PP: first\\n19 Dec, AB: second' AND handled_by = '{EDITOR}' AND handled_at IS NOT NULL FROM public.review_feedback)",
                  'a second note is appended on a new line and the first move from new stamps handled_by')
            sql(f"BEGIN; SET LOCAL ROLE service_role; SELECT public.update_review_feedback_status('{FEEDBACK}', 'resolved', '{VIEWER}', NULL); COMMIT;")
            check(f"(SELECT status = 'resolved' AND handled_by = '{EDITOR}' AND staff_notes LIKE '%second' FROM public.review_feedback)",
                  'a status-only save keeps the notes and the original handler')
            out = sql("SELECT coalesce(public.update_review_feedback_status(gen_random_uuid(), 'resolved', NULL, 'x')::text, 'NULL');")
            assert out == 'NULL', out
            print('PASS an unknown id returns null')

            # 5. messages index
            check("(SELECT string_agg(indexname, ',' ORDER BY indexname) = 'idx_messages_customer_created,idx_messages_customer_id_created_at,messages_pkey' "
                  "FROM pg_indexes WHERE tablename = 'messages')", 'only the single-column customer index is dropped')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', 'stop'], capture_output=True)


if __name__ == '__main__':
    main()
