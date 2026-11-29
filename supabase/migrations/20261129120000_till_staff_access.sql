-- Till role per employee, for the new till (OJ-EPOS). Spec part 2 section 15.8 item 2.
--
-- One row per employee who has had their till settings changed on the employee screen. No row
-- means the defaults: role staff, allowed to use the till, no approval phone. The till reads
-- these through GET /api/till/staff with its own API key (service role), so nothing here is
-- needed by the public website or the anon key.
--
-- Additive only: a new table, its policies and its grants. Nothing existing is dropped, renamed
-- or altered. No grant to anon: since 20260828120356 new tables do not inherit anon access, and
-- the revoke below makes that explicit.
--
-- updated_at is set by the server action that writes the row; there is no trigger.

create table public.till_staff_access (
  employee_id    uuid primary key references public.employees(employee_id) on delete cascade,
  till_role      text not null default 'staff' check (till_role in ('staff', 'supervisor', 'manager')),
  is_enabled     boolean not null default true,
  -- Managers only: the number the till texts approval links to, in E.164 form.
  approval_phone text check (approval_phone ~ '^\+[1-9][0-9]{7,14}$'),
  updated_at     timestamptz not null default now(),
  updated_by     uuid
);

comment on table public.till_staff_access is
  'Till (OJ-EPOS) role, access switch and approval phone per employee. No row means role staff, till allowed.';

alter table public.till_staff_access enable row level security;

-- Read and write for whoever may edit employees, the same permission the employee screen checks.
-- Every user_has_permission call sits in a scalar subquery so Postgres evaluates it once per
-- statement (pattern of 20261103070932_employee_rate_overrides_rls.sql).
create policy till_staff_access_select
  on public.till_staff_access for select to authenticated
  using ((select public.user_has_permission(auth.uid(), 'employees', 'edit')));

create policy till_staff_access_insert
  on public.till_staff_access for insert to authenticated
  with check ((select public.user_has_permission(auth.uid(), 'employees', 'edit')));

create policy till_staff_access_update
  on public.till_staff_access for update to authenticated
  using ((select public.user_has_permission(auth.uid(), 'employees', 'edit')))
  with check ((select public.user_has_permission(auth.uid(), 'employees', 'edit')));

revoke all on public.till_staff_access from public, anon, authenticated;
grant select, insert, update on public.till_staff_access to authenticated;
grant all on public.till_staff_access to service_role;
