#!/usr/bin/env python3
"""Run the rota, timeclock and payroll RLS migration in an isolated socket-only PostgreSQL database.

The tables start with the blanket policies production has had since the rota release
(FOR ALL TO authenticated USING (auth.uid() IS NOT NULL)), plus the leave policies from
20260819040000. Against that baseline it shows the defect: a staff portal login reads every
colleague's clock times and rewrites a payroll approval. Then the migration runs and it checks:
  * a portal login reads only its own published shifts, the open shifts, its own sick shifts,
    its own clock sessions and open shift requests, the payroll period dates and the pay bands,
    and writes none of the rota or payroll tables;
  * the portal_shift_manager role reads every published shift;
  * rota, payroll and settings managers keep exactly what the session-client actions use;
  * super_admin reads and writes without any permission rows;
  * self-service leave must be pending with no reviewer, and leave days follow a pending request;
  * anon reaches nothing, service_role everything;
  * the calendar link version columns default to 0;
  * a rolled-back run changes nothing.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATION = ROOT / 'supabase/migrations/20261222092827_rota_payroll_rls_and_calendar_token_versions.sql'

PORTAL = '10000000-0000-0000-0000-000000000001'     # staff portal login, no permissions
ROTA = '10000000-0000-0000-0000-000000000002'       # rota view and edit
PAYROLL = '10000000-0000-0000-0000-000000000003'    # payroll view and approve
SETTINGS = '10000000-0000-0000-0000-000000000004'   # settings manage
SUPER = '10000000-0000-0000-0000-000000000005'      # super_admin role, no permission rows
SHIFTMGR = '10000000-0000-0000-0000-000000000006'   # portal_shift_manager role only
LEAVEMGR = '10000000-0000-0000-0000-000000000007'   # leave create
OWN = '20000000-0000-0000-0000-000000000001'
OTHER = '20000000-0000-0000-0000-000000000002'
MGR_EMP = '20000000-0000-0000-0000-000000000006'
WEEK = '30000000-0000-0000-0000-000000000001'
OWN_PENDING = '40000000-0000-0000-0000-000000000001'
OWN_APPROVED = '40000000-0000-0000-0000-000000000002'

BLANKET_TABLES = [
    'rota_weeks', 'rota_shift_templates', 'rota_shifts', 'rota_published_shifts', 'rota_open_shift_requests',
    'rota_shift_calendar_cancellations', 'rota_shift_rejections', 'rota_google_calendar_events', 'rota_email_log',
    'timeclock_sessions', 'payroll_periods', 'payroll_month_approvals', 'reconciliation_notes', 'pay_age_bands',
    'pay_band_rates', 'department_budgets',
]

SETUP = rf"""
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
 $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE TABLE public.roles(id serial PRIMARY KEY, name text UNIQUE);
CREATE TABLE public.user_roles(user_id uuid, role_id int);
INSERT INTO public.roles(name) VALUES ('super_admin'), ('portal_shift_manager');
INSERT INTO public.user_roles VALUES ('{SUPER}', 1), ('{SHIFTMGR}', 2);
CREATE TABLE public.fixture_permissions(user_id uuid, module_name text, action text);
INSERT INTO fixture_permissions VALUES
 ('{ROTA}','rota','view'), ('{ROTA}','rota','edit'),
 ('{PAYROLL}','payroll','view'), ('{PAYROLL}','payroll','approve'),
 ('{SETTINGS}','settings','manage'), ('{LEAVEMGR}','leave','create');
CREATE FUNCTION public.user_has_permission(p_user_id uuid, p_module_name text, p_action text) RETURNS boolean
 LANGUAGE sql SECURITY DEFINER SET search_path = public AS
 $$ SELECT EXISTS (SELECT 1 FROM fixture_permissions WHERE user_id = p_user_id AND module_name = p_module_name AND action = p_action) $$;
CREATE FUNCTION public.is_super_admin(check_user_id uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE
 SET search_path = public AS
 $$ SELECT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = check_user_id AND r.name = 'super_admin') $$;
REVOKE ALL ON public.roles, public.user_roles, public.fixture_permissions FROM PUBLIC;
CREATE TABLE public.employees(employee_id uuid PRIMARY KEY, auth_user_id uuid);
INSERT INTO public.employees VALUES ('{OWN}', '{PORTAL}'), ('{OTHER}', NULL), ('{MGR_EMP}', '{SHIFTMGR}');
CREATE TABLE public.profiles(id uuid PRIMARY KEY, email text);
CREATE FUNCTION public.current_user_employee_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog' AS
 $$ SELECT e.employee_id FROM public.employees e WHERE e.auth_user_id = auth.uid() $$;
REVOKE ALL ON FUNCTION public.current_user_employee_ids() FROM public;
GRANT EXECUTE ON FUNCTION public.current_user_employee_ids() TO authenticated, service_role;

CREATE TABLE public.rota_weeks(id uuid PRIMARY KEY, week_start date);
CREATE TABLE public.rota_shift_templates(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
CREATE TABLE public.rota_shifts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), week_id uuid, employee_id uuid,
 status text NOT NULL DEFAULT 'scheduled', is_open_shift boolean NOT NULL DEFAULT false);
CREATE TABLE public.rota_published_shifts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid,
 is_open_shift boolean NOT NULL DEFAULT false);
CREATE TABLE public.rota_open_shift_requests(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE public.rota_shift_calendar_cancellations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE public.rota_shift_rejections(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE public.rota_google_calendar_events(id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE public.rota_email_log(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), subject text);
CREATE TABLE public.timeclock_sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE public.payroll_periods(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), year int, month int);
CREATE TABLE public.payroll_month_approvals(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), year int, month int, email_sent_at timestamptz);
CREATE TABLE public.reconciliation_notes(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), note text);
CREATE TABLE public.pay_age_bands(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), min_age int);
CREATE TABLE public.pay_band_rates(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), rate numeric);
CREATE TABLE public.department_budgets(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), amount numeric);
CREATE TABLE public.leave_requests(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid NOT NULL,
 status text NOT NULL DEFAULT 'pending', reviewed_by uuid, reviewed_at timestamptz, manager_note text,
 leave_origin text NOT NULL DEFAULT 'normal_request');
CREATE TABLE public.leave_days(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 request_id uuid NOT NULL REFERENCES public.leave_requests(id) ON DELETE CASCADE, employee_id uuid NOT NULL, leave_date date);
CREATE TABLE public.employee_pay_settings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY{BLANKET_TABLES!r}::text[] || ARRAY['leave_requests','leave_days','employee_pay_settings'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('GRANT ALL ON public.%I TO anon, authenticated, service_role', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY{BLANKET_TABLES!r}::text[] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (auth.uid() IS NOT NULL) WITH CHECK (auth.uid() IS NOT NULL)',
                   'Authenticated users can manage ' || t, t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)', t || '_service_role_all', t);
  END LOOP;
END $$;
-- Leave policies as production has them (20260819040000).
CREATE POLICY leave_requests_select ON public.leave_requests FOR SELECT TO authenticated USING (
 (select public.user_has_permission(auth.uid(), 'leave', 'view')) OR employee_id IN (select public.current_user_employee_ids()));
CREATE POLICY leave_requests_insert ON public.leave_requests FOR INSERT TO authenticated WITH CHECK (
 (select public.user_has_permission(auth.uid(), 'leave', 'create')) OR employee_id IN (select public.current_user_employee_ids()));
CREATE POLICY leave_requests_delete ON public.leave_requests FOR DELETE TO authenticated USING (
 status = 'pending' AND employee_id IN (select public.current_user_employee_ids()));
CREATE POLICY leave_days_select ON public.leave_days FOR SELECT TO authenticated USING (
 employee_id IN (select public.current_user_employee_ids()));
CREATE POLICY leave_days_insert ON public.leave_days FOR INSERT TO authenticated WITH CHECK (
 employee_id IN (select public.current_user_employee_ids()));
CREATE POLICY leave_days_delete ON public.leave_days FOR DELETE TO authenticated USING (
 employee_id IN (select public.current_user_employee_ids()));
CREATE POLICY employee_pay_settings_select ON public.employee_pay_settings FOR SELECT TO authenticated USING (
 (select public.user_has_permission(auth.uid(), 'employees', 'view')) OR employee_id IN (select public.current_user_employee_ids()));

INSERT INTO public.rota_weeks VALUES ('{WEEK}', '2026-12-14');
INSERT INTO public.rota_shifts(week_id, employee_id, status, is_open_shift) VALUES
 ('{WEEK}', '{OWN}', 'scheduled', false), ('{WEEK}', '{OWN}', 'sick', false), ('{WEEK}', '{OTHER}', 'scheduled', false),
 ('{WEEK}', NULL, 'scheduled', true);
INSERT INTO public.rota_published_shifts(employee_id, is_open_shift) VALUES ('{OWN}', false), ('{OTHER}', false), (NULL, true);
INSERT INTO public.rota_open_shift_requests(employee_id) VALUES ('{OWN}'), ('{OTHER}');
INSERT INTO public.rota_shift_rejections(employee_id) VALUES ('{OWN}'), ('{OTHER}');
INSERT INTO public.rota_shift_calendar_cancellations(employee_id) VALUES ('{OWN}'), ('{OTHER}');
INSERT INTO public.timeclock_sessions(employee_id) VALUES ('{OWN}'), ('{OTHER}');
INSERT INTO public.payroll_periods(year, month) VALUES (2026, 12);
INSERT INTO public.payroll_month_approvals(year, month) VALUES (2026, 11);
INSERT INTO public.reconciliation_notes(note) VALUES ('n');
INSERT INTO public.pay_age_bands(min_age) VALUES (21);
INSERT INTO public.pay_band_rates(rate) VALUES (12.21);
INSERT INTO public.department_budgets(amount) VALUES (1000);
INSERT INTO public.rota_email_log(subject) VALUES ('s');
INSERT INTO public.leave_requests(id, employee_id, status) VALUES ('{OWN_PENDING}', '{OWN}', 'pending'), ('{OWN_APPROVED}', '{OWN}', 'approved');
INSERT INTO public.leave_days(request_id, employee_id, leave_date) VALUES
 ('{OWN_PENDING}', '{OWN}', '2099-01-01'), ('{OWN_APPROVED}', '{OWN}', '2099-02-01');
INSERT INTO public.employee_pay_settings(employee_id) VALUES ('{OWN}'), ('{OTHER}');
"""


def main():
    with tempfile.TemporaryDirectory(prefix='rota-rls-pg-') as folder:
        work = Path(folder); socket = work / 'socket'; socket.mkdir(); cluster = work / 'db'
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'), '-o', f"-k {socket} -c listen_addresses=''", '-w', 'start'], check=True, capture_output=True)
        cmd = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1']

        def sql(value):
            result = subprocess.run(cmd, input=value, text=True, capture_output=True)
            if result.returncode: raise RuntimeError(result.stderr)
            return result.stdout.strip()

        def sql_error(value):
            result = subprocess.run(cmd, input=value, text=True, capture_output=True)
            return result.stderr if result.returncode else ''

        def as_user(role, user, statement):
            claim = f"SET LOCAL request.jwt.claim.sub = '{user}';" if user else ''
            return f"BEGIN; {claim} SET LOCAL ROLE {role}; {statement}; ROLLBACK;"

        def count(user, table, where='true', role='authenticated'):
            return sql(as_user(role, user, f'SELECT count(*) FROM public.{table} WHERE {where}')).splitlines()[-1]

        def changed(user, statement):
            return sql(as_user('authenticated', user, f'WITH c AS ({statement} RETURNING 1) SELECT count(*) FROM c')).splitlines()[-1]

        def expect(got, want, label):
            if got != want: raise RuntimeError(f'FAIL {label}: got {got!r}, want {want!r}')
            print(f'PASS {label}')

        def blocked(user, statement, label, role='authenticated'):
            error = sql_error(as_user(role, user, statement))
            if 'row-level security' not in error and 'permission denied' not in error:
                raise RuntimeError(f'FAIL {label}: {error!r}')
            print(f'PASS {label}')

        def allowed(user, statement, label, role='authenticated'):
            error = sql_error(as_user(role, user, statement))
            if error: raise RuntimeError(f'FAIL {label}: {error!r}')
            print(f'PASS {label}')

        def state():
            return sql("SELECT string_agg(tablename||':'||policyname||':'||cmd||':'||roles::text||':'||coalesce(qual,'')||':'"
                       "||coalesce(with_check,''), '|' ORDER BY tablename, policyname) FROM pg_policies WHERE schemaname='public';")

        try:
            sql(SETUP)
            before = state()

            expect(count(PORTAL, 'timeclock_sessions'), '2', "baseline defect: a portal login reads every colleague's clock times")
            expect(changed(PORTAL, 'UPDATE public.payroll_month_approvals SET month = month'), '1',
                   'baseline defect: a portal login rewrites a payroll approval')

            sql('BEGIN;\n' + MIGRATION.read_text() + '\nROLLBACK;')
            expect(state(), before, 'a rolled-back run changes nothing')

            sql(MIGRATION.read_text())

            # Staff portal login
            expect(count(PORTAL, 'rota_published_shifts'), '2', 'portal: own published shift plus the open shift')
            expect(count(PORTAL, 'rota_published_shifts', f"employee_id = '{OTHER}'"), '0', "portal: no colleague's published shift")
            expect(count(PORTAL, 'rota_shifts'), '1', 'portal: only its own sick shift from the live rota')
            expect(count(PORTAL, 'timeclock_sessions'), '1', 'portal: only its own clock sessions')
            expect(count(PORTAL, 'rota_open_shift_requests'), '1', 'portal: only its own open shift requests')
            expect(count(PORTAL, 'rota_shift_rejections'), '1', 'portal: only its own rejections')
            expect(count(PORTAL, 'rota_shift_calendar_cancellations'), '1', 'portal: only its own calendar cancellations')
            expect(count(PORTAL, 'payroll_periods'), '1', 'portal: reads the pay period dates')
            expect(count(PORTAL, 'pay_age_bands'), '1', 'portal: reads the pay bands (own pay summary)')
            expect(count(PORTAL, 'pay_band_rates'), '1', 'portal: reads the band rates')
            for table in ['rota_weeks', 'rota_shift_templates', 'rota_google_calendar_events', 'rota_email_log',
                          'payroll_month_approvals', 'reconciliation_notes', 'department_budgets']:
                expect(count(PORTAL, table), '0', f'portal: reads nothing from {table}')
            expect(changed(PORTAL, 'UPDATE public.payroll_month_approvals SET month = month'), '0', 'portal: cannot rewrite a payroll approval')
            expect(changed(PORTAL, 'UPDATE public.timeclock_sessions SET employee_id = employee_id'), '0', 'portal: cannot edit its own clock session')
            expect(changed(PORTAL, 'DELETE FROM public.rota_shifts'), '0', 'portal: cannot delete a shift')
            expect(changed(PORTAL, 'UPDATE public.pay_band_rates SET rate = 99'), '0', 'portal: cannot change the pay rates')
            blocked(PORTAL, f"INSERT INTO public.timeclock_sessions(employee_id) VALUES ('{OWN}')", 'portal: cannot add a clock session')
            blocked(PORTAL, "INSERT INTO public.rota_email_log(subject) VALUES ('x')", 'portal: cannot write the email log')
            blocked(PORTAL, f"INSERT INTO public.rota_shifts(week_id, employee_id) VALUES ('{WEEK}', '{OWN}')", 'portal: cannot add a shift')

            # Portal shift manager role
            expect(count(SHIFTMGR, 'rota_published_shifts'), '3', 'portal_shift_manager: reads every published shift')
            expect(count(SHIFTMGR, 'rota_shifts'), '0', 'portal_shift_manager: no live rota')

            # Rota manager
            expect(count(ROTA, 'rota_shifts'), '4', 'rota edit: reads the whole live rota')
            expect(count(ROTA, 'rota_open_shift_requests'), '2', 'rota: reads every open shift request')
            allowed(ROTA, f"INSERT INTO public.rota_shifts(week_id, employee_id) VALUES ('{WEEK}', '{OTHER}'); "
                    "UPDATE public.rota_weeks SET week_start = week_start; DELETE FROM public.rota_shifts WHERE status = 'sick'; "
                    "INSERT INTO public.rota_shift_templates(name) VALUES ('Bar'); INSERT INTO public.rota_email_log(subject) VALUES ('x')",
                    'rota edit: adds, changes and removes shifts, weeks, templates and logs emails')
            expect(count(ROTA, 'payroll_month_approvals'), '0', 'rota: no payroll approvals')

            # Payroll
            expect(count(PAYROLL, 'rota_shifts'), '4', 'payroll view: reads the live rota (payroll review)')
            expect(count(PAYROLL, 'timeclock_sessions'), '2', 'payroll view: reads every clock session')
            allowed(PAYROLL, "INSERT INTO public.payroll_month_approvals(year, month) VALUES (2026, 12); "
                    "UPDATE public.payroll_month_approvals SET email_sent_at = now(); INSERT INTO public.reconciliation_notes(note) VALUES ('x'); "
                    "DELETE FROM public.reconciliation_notes; UPDATE public.payroll_periods SET month = month",
                    'payroll approve: approves, stamps, writes notes and periods')
            blocked(PAYROLL, f"INSERT INTO public.rota_shifts(week_id) VALUES ('{WEEK}')", 'payroll: cannot add a shift')
            expect(count(PAYROLL, 'department_budgets'), '1', 'payroll view: reads budgets')

            # Settings
            allowed(SETTINGS, "UPDATE public.pay_band_rates SET rate = 12.5; INSERT INTO public.pay_age_bands(min_age) VALUES (18); "
                    "INSERT INTO public.department_budgets(amount) VALUES (5)", 'settings manage: edits pay bands and budgets')
            expect(count(SETTINGS, 'rota_shifts'), '4', 'settings manage: reads shifts (deleteDepartment)')

            # super_admin with no permission rows
            expect(count(SUPER, 'timeclock_sessions'), '2', 'super_admin: reads everything without permission rows')
            allowed(SUPER, "UPDATE public.payroll_month_approvals SET month = month; DELETE FROM public.rota_shift_templates",
                    'super_admin: writes without permission rows')

            # Leave self-service
            blocked(PORTAL, f"INSERT INTO public.leave_requests(employee_id, status) VALUES ('{OWN}', 'approved')",
                    'leave: a self-service request cannot be filed as approved')
            blocked(PORTAL, f"INSERT INTO public.leave_requests(employee_id, reviewed_by) VALUES ('{OWN}', '{PORTAL}')",
                    'leave: a self-service request cannot carry a reviewer')
            blocked(PORTAL, f"INSERT INTO public.leave_requests(employee_id) VALUES ('{OTHER}')",
                    "leave: cannot file for a colleague")
            allowed(PORTAL, f"INSERT INTO public.leave_requests(employee_id) VALUES ('{OWN}')", 'leave: own pending request is accepted')
            allowed(PORTAL, f"INSERT INTO public.leave_days(request_id, employee_id, leave_date) VALUES ('{OWN_PENDING}', '{OWN}', '2099-01-02')",
                    'leave: days on its own pending request are accepted')
            blocked(PORTAL, f"INSERT INTO public.leave_days(request_id, employee_id, leave_date) VALUES ('{OWN_APPROVED}', '{OWN}', '2099-02-02')",
                    'leave: cannot add days to an approved request')
            expect(changed(PORTAL, f"DELETE FROM public.leave_days WHERE request_id = '{OWN_APPROVED}'"), '0',
                   'leave: cannot delete days of an approved request')
            expect(changed(PORTAL, f"DELETE FROM public.leave_days WHERE request_id = '{OWN_PENDING}'"), '1',
                   'leave: deletes days of its own pending request')
            expect(changed(PORTAL, f"DELETE FROM public.leave_requests WHERE id = '{OWN_PENDING}'"), '1',
                   'leave: withdraws its own pending request (days cascade)')
            allowed(LEAVEMGR, f"INSERT INTO public.leave_requests(employee_id, status) VALUES ('{OTHER}', 'approved')",
                    'leave create: a manager may book approved leave for anyone')

            # anon and service_role
            for table in BLANKET_TABLES + ['leave_requests', 'leave_days', 'employee_pay_settings']:
                blocked(None, f'SELECT * FROM public.{table}', f'anon: cannot read {table}', role='anon')
            allowed(None, "UPDATE public.payroll_month_approvals SET month = month; DELETE FROM public.timeclock_sessions",
                    'service_role: still reads and writes', role='service_role')

            # Calendar link versions
            expect(sql("SELECT string_agg(DISTINCT calendar_token_version::text, ',') FROM public.employees"), '0',
                   'employees.calendar_token_version defaults to 0 (existing links keep working)')
            expect(sql("SELECT column_default FROM information_schema.columns WHERE table_name='profiles' AND column_name='rota_feed_token_version'"),
                   '0', 'profiles.rota_feed_token_version defaults to 0')
            expect(sql("SELECT count(*) FROM pg_proc WHERE proname IN ('current_user_has_permission','current_user_has_role') AND proconfig IS NULL"),
                   '0', 'new helpers pin their search_path')
            expect(sql("SELECT has_function_privilege('anon', 'public.current_user_has_role(text)', 'EXECUTE')::text"), 'false',
                   'anon cannot call current_user_has_role')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', 'stop'], capture_output=True)


if __name__ == '__main__':
    main()
