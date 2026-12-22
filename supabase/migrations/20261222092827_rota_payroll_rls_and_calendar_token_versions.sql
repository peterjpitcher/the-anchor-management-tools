-- Close the rota, timeclock and payroll tables to signed in users who should not see or change them,
-- tighten staff self-service on leave, and add per-person calendar link versions.
--
-- 1. The rota release (20260228100000) gave most of its tables one policy:
--      FOR ALL TO authenticated USING (true) WITH CHECK (true)
--    and 20260708000009_fix_supabase_lints.sql only rewrote that to auth.uid() IS NOT NULL. Later
--    tables copied the pattern (rota_published_shifts, payroll_periods, rota_open_shift_requests,
--    rota_shift_calendar_cancellations, rota_shift_rejections, rota_google_calendar_events). Every
--    staff portal login is a signed in session, so any member of staff could, straight through
--    PostgREST with the public browser key, read every colleague's shifts and clock times, read and
--    rewrite payroll approvals and periods, change the pay band rates and edit the rota.
--
--    Each table now gets permission based policies matching the server actions that use it with the
--    cookie (session) client. The service role (crons, the till API, most actions) bypasses RLS and
--    is unaffected. Staff keep read access to their own rows where the staff portal reads them with
--    the session client today: own published shifts and the published open shifts, own sick shifts
--    ("couldn't work"), own open shift requests, own timeclock sessions, own rejections and calendar
--    cancellations, the payroll period dates, and the pay band reference rates. Staff writes to
--    these tables all go through server actions on the service role, so no staff write policy is
--    needed.
--
-- 2. leave_requests: a self-service insert must be a pending request with no reviewer, so a member
--    of staff cannot file their own leave as already approved. leave_days: self-service insert and
--    delete only against the caller's own pending request.
--
-- 3. employees.calendar_token_version and profiles.rota_feed_token_version: folded into the HMAC of
--    the staff portal calendar link and the manager rota feed link. Bumping the number resets the
--    link. Version 0 produces exactly the old token, so every existing link keeps working.
--
-- Every permission call sits in a scalar subquery so Postgres evaluates it once per statement as an
-- InitPlan rather than once per row (same pattern as 20260819040000 and 20261103070932).

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- Whether the current session holds any of the given actions in a module. super_admin counts as
-- holding every permission, the same short-circuit PermissionService.getPermissionStatus applies,
-- so a permission added later and never assigned to the role cannot lock the owner out.
-- SECURITY INVOKER: it only calls is_super_admin and user_has_permission, which are already
-- executable by authenticated.
create or replace function public.current_user_has_permission(p_module text, variadic p_actions text[])
returns boolean
language sql
stable
security invoker
set search_path to 'public', 'pg_catalog'
as $$
  select auth.uid() is not null
     and (
       coalesce(public.is_super_admin(auth.uid()), false)
       or exists (
         select 1
         from unnest(p_actions) as a(action)
         where public.user_has_permission(auth.uid(), p_module, a.action)
       )
     )
$$;

revoke all on function public.current_user_has_permission(text, text[]) from public, anon;
grant execute on function public.current_user_has_permission(text, text[]) to authenticated, service_role;

comment on function public.current_user_has_permission(text, text[]) is
  'True when the current session is super_admin or holds any of the listed actions in the module. Used by RLS policies.';

-- Whether the current session holds a named role. SECURITY DEFINER because user_roles and roles are
-- not readable by every session. Used for the portal_shift_manager role, which sees every published
-- shift in the staff portal and deliberately holds no management permissions.
create or replace function public.current_user_has_role(p_role text)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_catalog'
as $$
  select exists (
    select 1
    from public.user_roles ur
    join public.roles r on r.id = ur.role_id
    where ur.user_id = auth.uid()
      and r.name = p_role
  )
$$;

revoke all on function public.current_user_has_role(text) from public, anon;
grant execute on function public.current_user_has_role(text) to authenticated, service_role;

comment on function public.current_user_has_role(text) is
  'True when the current session holds the named role. Used by RLS policies (portal_shift_manager).';

-- ---------------------------------------------------------------------------
-- Drop the blanket policies.
--
-- Every policy on these tables that is not service_role only is dropped, whatever its name, so a
-- policy that drifted in production cannot survive alongside the new ones and widen them again
-- (permissive policies combine with OR). The service_role policies from 20260708000009 stay.
-- ---------------------------------------------------------------------------

do $$
declare
  r record;
begin
  for r in
    select policyname, tablename
    from pg_policies
    where schemaname = 'public'
      and tablename = any (array[
        'rota_weeks',
        'rota_shift_templates',
        'rota_shifts',
        'rota_published_shifts',
        'rota_open_shift_requests',
        'rota_shift_calendar_cancellations',
        'rota_shift_rejections',
        'rota_google_calendar_events',
        'rota_email_log',
        'timeclock_sessions',
        'payroll_periods',
        'payroll_month_approvals',
        'reconciliation_notes',
        'pay_age_bands',
        'pay_band_rates',
        'department_budgets'
      ])
      and roles <> array['service_role'::name]
  loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- rota_weeks
--   Read: rota (dashboard, grid, reassignment queue), payroll view.
--   Write: getOrCreateRotaWeek (rota edit), deleteShift and the sick and move flows mark the week
--   as changed (rota delete, rota edit), publishRotaWeek (rota publish).
-- ---------------------------------------------------------------------------

create policy rota_weeks_select
  on public.rota_weeks for select to authenticated
  using (
    (select public.current_user_has_permission('rota', 'view', 'create', 'edit', 'delete', 'publish'))
    or (select public.current_user_has_permission('payroll', 'view'))
  );

create policy rota_weeks_insert
  on public.rota_weeks for insert to authenticated
  with check ((select public.current_user_has_permission('rota', 'create', 'edit', 'publish')));

create policy rota_weeks_update
  on public.rota_weeks for update to authenticated
  using ((select public.current_user_has_permission('rota', 'create', 'edit', 'delete', 'publish')))
  with check ((select public.current_user_has_permission('rota', 'create', 'edit', 'delete', 'publish')));

create policy rota_weeks_delete
  on public.rota_weeks for delete to authenticated
  using ((select public.current_user_has_permission('rota', 'delete')));

-- ---------------------------------------------------------------------------
-- rota_shifts (the live draft; staff see the published snapshot instead)
--   Read: rota, payroll view (payroll review), settings manage (deleteDepartment counts shifts),
--   and the employee's own sick shifts (the portal's "couldn't work" list).
--   Write: rota create, edit, delete and publish (createShift, updateShift, markShiftSick,
--   markEmployeeCouldntWork, moveShift, deleteShift, assignOpenShiftFromQueue).
-- ---------------------------------------------------------------------------

create policy rota_shifts_select
  on public.rota_shifts for select to authenticated
  using (
    (select public.current_user_has_permission('rota', 'view', 'create', 'edit', 'delete', 'publish'))
    or (select public.current_user_has_permission('payroll', 'view', 'approve'))
    or (select public.current_user_has_permission('settings', 'manage'))
    or (
      status = 'sick'
      and employee_id in (select public.current_user_employee_ids())
    )
  );

create policy rota_shifts_insert
  on public.rota_shifts for insert to authenticated
  with check ((select public.current_user_has_permission('rota', 'create', 'edit', 'publish')));

create policy rota_shifts_update
  on public.rota_shifts for update to authenticated
  using ((select public.current_user_has_permission('rota', 'create', 'edit', 'publish')))
  with check ((select public.current_user_has_permission('rota', 'create', 'edit', 'publish')));

create policy rota_shifts_delete
  on public.rota_shifts for delete to authenticated
  using ((select public.current_user_has_permission('rota', 'edit', 'delete')));

-- ---------------------------------------------------------------------------
-- rota_shift_templates
-- ---------------------------------------------------------------------------

create policy rota_shift_templates_select
  on public.rota_shift_templates for select to authenticated
  using ((select public.current_user_has_permission('rota', 'view', 'create', 'edit', 'publish')));

create policy rota_shift_templates_insert
  on public.rota_shift_templates for insert to authenticated
  with check ((select public.current_user_has_permission('rota', 'create', 'edit')));

create policy rota_shift_templates_update
  on public.rota_shift_templates for update to authenticated
  using ((select public.current_user_has_permission('rota', 'create', 'edit')))
  with check ((select public.current_user_has_permission('rota', 'create', 'edit')));

create policy rota_shift_templates_delete
  on public.rota_shift_templates for delete to authenticated
  using ((select public.current_user_has_permission('rota', 'edit', 'delete')));

-- ---------------------------------------------------------------------------
-- rota_published_shifts (the snapshot staff see)
--   Read: rota, payroll view, the portal_shift_manager role (every shift, by design), every member of
--   staff for the published open shifts they may volunteer for, and the employee's own shifts.
--   Write: only publish_rota_week and the acceptance flows, all on the service role.
-- ---------------------------------------------------------------------------

create policy rota_published_shifts_select
  on public.rota_published_shifts for select to authenticated
  using (
    (select public.current_user_has_permission('rota', 'view', 'edit', 'publish'))
    or (select public.current_user_has_permission('payroll', 'view'))
    or (select public.current_user_has_role('portal_shift_manager'))
    or (is_open_shift and (select exists (select 1 from public.current_user_employee_ids())))
    or employee_id in (select public.current_user_employee_ids())
  );

-- ---------------------------------------------------------------------------
-- rota_open_shift_requests
--   Read: rota (grid and reassignment queue) and the employee's own requests (portal).
--   Write: requestOpenShift, approve and decline all run on the service role; a manager write is
--   left in place for rota edit and publish.
-- ---------------------------------------------------------------------------

create policy rota_open_shift_requests_select
  on public.rota_open_shift_requests for select to authenticated
  using (
    (select public.current_user_has_permission('rota', 'view', 'edit', 'publish'))
    or employee_id in (select public.current_user_employee_ids())
  );

create policy rota_open_shift_requests_write
  on public.rota_open_shift_requests for all to authenticated
  using ((select public.current_user_has_permission('rota', 'edit', 'publish')))
  with check ((select public.current_user_has_permission('rota', 'edit', 'publish')));

-- ---------------------------------------------------------------------------
-- rota_shift_calendar_cancellations, rota_shift_rejections: written by the service role only.
-- ---------------------------------------------------------------------------

create policy rota_shift_calendar_cancellations_select
  on public.rota_shift_calendar_cancellations for select to authenticated
  using (
    (select public.current_user_has_permission('rota', 'view', 'edit', 'publish'))
    or employee_id in (select public.current_user_employee_ids())
  );

create policy rota_shift_rejections_select
  on public.rota_shift_rejections for select to authenticated
  using (
    (select public.current_user_has_permission('rota', 'view', 'edit', 'publish'))
    or employee_id in (select public.current_user_employee_ids())
  );

-- ---------------------------------------------------------------------------
-- rota_google_calendar_events: the Google Calendar sync map, service role only in the app.
-- ---------------------------------------------------------------------------

create policy rota_google_calendar_events_select
  on public.rota_google_calendar_events for select to authenticated
  using ((select public.current_user_has_permission('rota', 'view', 'edit', 'publish')));

-- ---------------------------------------------------------------------------
-- rota_email_log
--   Read: rota, leave and payroll managers.
--   Insert: reviewLeaveRequest (leave approve), sendPayrollEmail (payroll send), and the rota and
--   leave flows for managers. A member of staff's own holiday request logs its email through the
--   service role (submitLeaveRequest).
-- ---------------------------------------------------------------------------

create policy rota_email_log_select
  on public.rota_email_log for select to authenticated
  using (
    (select public.current_user_has_permission('rota', 'view', 'edit', 'publish'))
    or (select public.current_user_has_permission('leave', 'view', 'approve'))
    or (select public.current_user_has_permission('payroll', 'view', 'send'))
  );

create policy rota_email_log_insert
  on public.rota_email_log for insert to authenticated
  with check (
    (select public.current_user_has_permission('rota', 'edit', 'publish'))
    or (select public.current_user_has_permission('leave', 'create', 'edit', 'approve'))
    or (select public.current_user_has_permission('payroll', 'approve', 'send'))
  );

-- ---------------------------------------------------------------------------
-- timeclock_sessions
--   Read: timeclock, payroll (getPayrollMonthData), rota, and the employee's own sessions (portal
--   pay period summary). Clocking in and out runs on the service role (kiosk, till, actions).
--   Write: timeclock edit and payroll approve (manager corrections), today all service role.
-- ---------------------------------------------------------------------------

create policy timeclock_sessions_select
  on public.timeclock_sessions for select to authenticated
  using (
    (select public.current_user_has_permission('timeclock', 'view', 'edit'))
    or (select public.current_user_has_permission('payroll', 'view', 'approve'))
    or (select public.current_user_has_permission('rota', 'view'))
    or employee_id in (select public.current_user_employee_ids())
  );

create policy timeclock_sessions_insert
  on public.timeclock_sessions for insert to authenticated
  with check (
    (select public.current_user_has_permission('timeclock', 'edit'))
    or (select public.current_user_has_permission('payroll', 'approve'))
  );

create policy timeclock_sessions_update
  on public.timeclock_sessions for update to authenticated
  using (
    (select public.current_user_has_permission('timeclock', 'edit'))
    or (select public.current_user_has_permission('payroll', 'approve'))
  )
  with check (
    (select public.current_user_has_permission('timeclock', 'edit'))
    or (select public.current_user_has_permission('payroll', 'approve'))
  );

create policy timeclock_sessions_delete
  on public.timeclock_sessions for delete to authenticated
  using (
    (select public.current_user_has_permission('timeclock', 'edit'))
    or (select public.current_user_has_permission('payroll', 'approve'))
  );

-- ---------------------------------------------------------------------------
-- payroll_periods: date ranges only. Read by managers and by staff (portal pay period navigation).
--   Write: payroll approve (updatePayrollPeriod); period creation runs on the service role.
-- ---------------------------------------------------------------------------

create policy payroll_periods_select
  on public.payroll_periods for select to authenticated
  using (
    (select public.current_user_has_permission('payroll', 'view', 'approve'))
    or (select public.current_user_has_permission('rota', 'view'))
    or (select public.current_user_has_permission('timeclock', 'view'))
    or (select exists (select 1 from public.current_user_employee_ids()))
  );

create policy payroll_periods_write
  on public.payroll_periods for all to authenticated
  using ((select public.current_user_has_permission('payroll', 'approve')))
  with check ((select public.current_user_has_permission('payroll', 'approve')));

-- ---------------------------------------------------------------------------
-- payroll_month_approvals
--   Read: payroll view, approve, send, export (payroll page, export route, send).
--   Insert and update: approvePayrollMonth upserts (payroll approve); sendPayrollEmail stamps
--   email_sent_at (payroll send). Delete: payroll approve. Clearing an approval after a change to
--   a shift or session runs on the service role.
-- ---------------------------------------------------------------------------

create policy payroll_month_approvals_select
  on public.payroll_month_approvals for select to authenticated
  using ((select public.current_user_has_permission('payroll', 'view', 'approve', 'send', 'export')));

create policy payroll_month_approvals_insert
  on public.payroll_month_approvals for insert to authenticated
  with check ((select public.current_user_has_permission('payroll', 'approve')));

create policy payroll_month_approvals_update
  on public.payroll_month_approvals for update to authenticated
  using ((select public.current_user_has_permission('payroll', 'approve', 'send')))
  with check ((select public.current_user_has_permission('payroll', 'approve', 'send')));

create policy payroll_month_approvals_delete
  on public.payroll_month_approvals for delete to authenticated
  using ((select public.current_user_has_permission('payroll', 'approve')));

-- ---------------------------------------------------------------------------
-- reconciliation_notes: payroll shift notes.
-- ---------------------------------------------------------------------------

create policy reconciliation_notes_select
  on public.reconciliation_notes for select to authenticated
  using ((select public.current_user_has_permission('payroll', 'view', 'approve')));

create policy reconciliation_notes_write
  on public.reconciliation_notes for all to authenticated
  using ((select public.current_user_has_permission('payroll', 'approve')))
  with check ((select public.current_user_has_permission('payroll', 'approve')));

-- ---------------------------------------------------------------------------
-- pay_age_bands, pay_band_rates: the age band minimum rates. Reference data read by every pay
-- calculation, including the staff portal's own pay summary, so any signed in session may read.
-- Writes were open to everyone; they now need settings manage, as pay-bands.ts already checks.
-- ---------------------------------------------------------------------------

create policy pay_age_bands_select
  on public.pay_age_bands for select to authenticated
  using (auth.uid() is not null);

create policy pay_age_bands_write
  on public.pay_age_bands for all to authenticated
  using ((select public.current_user_has_permission('settings', 'manage')))
  with check ((select public.current_user_has_permission('settings', 'manage')));

create policy pay_band_rates_select
  on public.pay_band_rates for select to authenticated
  using (auth.uid() is not null);

create policy pay_band_rates_write
  on public.pay_band_rates for all to authenticated
  using ((select public.current_user_has_permission('settings', 'manage')))
  with check ((select public.current_user_has_permission('settings', 'manage')));

-- ---------------------------------------------------------------------------
-- department_budgets: budgets.ts reads with payroll view or settings manage, writes with settings
-- manage.
-- ---------------------------------------------------------------------------

create policy department_budgets_select
  on public.department_budgets for select to authenticated
  using (
    (select public.current_user_has_permission('payroll', 'view'))
    or (select public.current_user_has_permission('settings', 'manage'))
  );

create policy department_budgets_write
  on public.department_budgets for all to authenticated
  using ((select public.current_user_has_permission('settings', 'manage')))
  with check ((select public.current_user_has_permission('settings', 'manage')));

-- ---------------------------------------------------------------------------
-- The public browser key has no business with any of these tables. No anon policy remains (the
-- anon timeclock policies went in 20260827163658), so revoking the table grants keeps them off the
-- anon surface entirely. PUBLIC first: a revoke from a named role leaves a PUBLIC grant in place.
-- ---------------------------------------------------------------------------

revoke all on public.rota_weeks                        from public, anon;
revoke all on public.rota_shift_templates              from public, anon;
revoke all on public.rota_shifts                       from public, anon;
revoke all on public.rota_published_shifts             from public, anon;
revoke all on public.rota_open_shift_requests          from public, anon;
revoke all on public.rota_shift_calendar_cancellations from public, anon;
revoke all on public.rota_shift_rejections             from public, anon;
revoke all on public.rota_google_calendar_events       from public, anon;
revoke all on public.rota_email_log                    from public, anon;
revoke all on public.timeclock_sessions                from public, anon;
revoke all on public.payroll_periods                   from public, anon;
revoke all on public.payroll_month_approvals           from public, anon;
revoke all on public.reconciliation_notes              from public, anon;
revoke all on public.pay_age_bands                     from public, anon;
revoke all on public.pay_band_rates                    from public, anon;
revoke all on public.department_budgets                from public, anon;
revoke all on public.leave_requests                    from public, anon;
revoke all on public.leave_days                        from public, anon;
revoke all on public.employee_pay_settings             from public, anon;

-- ---------------------------------------------------------------------------
-- employee_pay_settings: getEmployeePaySettings allows employees view or payroll view; the policy
-- only allowed employees view, so a payroll only viewer read nothing. Writes are unchanged.
-- ---------------------------------------------------------------------------

drop policy if exists employee_pay_settings_select on public.employee_pay_settings;
create policy employee_pay_settings_select
  on public.employee_pay_settings for select to authenticated
  using (
    (select public.user_has_permission(auth.uid(), 'employees', 'view'))
    or (select public.user_has_permission(auth.uid(), 'payroll', 'view'))
    or employee_id in (select public.current_user_employee_ids())
  );

-- ---------------------------------------------------------------------------
-- leave_requests: a self-service request starts pending with nobody's review on it.
-- ---------------------------------------------------------------------------

drop policy if exists leave_requests_insert on public.leave_requests;
create policy leave_requests_insert
  on public.leave_requests for insert to authenticated
  with check (
    (select public.user_has_permission(auth.uid(), 'leave', 'create'))
    or (
      employee_id in (select public.current_user_employee_ids())
      and status = 'pending'
      and reviewed_by is null
      and reviewed_at is null
      and manager_note is null
      and leave_origin = 'normal_request'
    )
  );

-- ---------------------------------------------------------------------------
-- leave_days: self-service rows only against the caller's own pending request. Withdrawing a
-- pending request deletes its days by ON DELETE CASCADE, which RLS does not apply to.
-- ---------------------------------------------------------------------------

drop policy if exists leave_days_insert on public.leave_days;
create policy leave_days_insert
  on public.leave_days for insert to authenticated
  with check (
    (select public.user_has_permission(auth.uid(), 'leave', 'create'))
    or (
      employee_id in (select public.current_user_employee_ids())
      and exists (
        select 1
        from public.leave_requests r
        where r.id = leave_days.request_id
          and r.employee_id = leave_days.employee_id
          and r.status = 'pending'
      )
    )
  );

drop policy if exists leave_days_delete on public.leave_days;
create policy leave_days_delete
  on public.leave_days for delete to authenticated
  using (
    (select public.user_has_permission(auth.uid(), 'leave', 'approve'))
    or (select public.user_has_permission(auth.uid(), 'leave', 'edit'))
    or (
      employee_id in (select public.current_user_employee_ids())
      and exists (
        select 1
        from public.leave_requests r
        where r.id = leave_days.request_id
          and r.employee_id = leave_days.employee_id
          and r.status = 'pending'
      )
    )
  );

-- ---------------------------------------------------------------------------
-- Calendar link versions. Version 0 reproduces today's token exactly (src/lib/portal/calendar-token.ts).
-- ---------------------------------------------------------------------------

alter table public.employees
  add column if not exists calendar_token_version integer not null default 0;

comment on column public.employees.calendar_token_version is
  'Folded into the staff portal calendar feed token. Bump to reset the link; 0 is the original link.';

alter table public.profiles
  add column if not exists rota_feed_token_version integer not null default 0;

comment on column public.profiles.rota_feed_token_version is
  'Folded into the manager rota calendar feed token (/api/rota/feed). Bump to reset the link; 0 is the original link.';
