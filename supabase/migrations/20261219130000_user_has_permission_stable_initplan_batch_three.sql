-- RLS speed, part three: mark user_has_permission STABLE, and wrap the policies
-- written since batch two so they also run their permission check once per
-- statement instead of once per row.
--
-- What batches one and two already did (20260817120000, 20260817140000): every
-- user_has_permission(auth.uid(), 'x', 'y') call in a policy that existed on 17
-- August was wrapped as (select user_has_permission(...)), so Postgres turns it
-- into an InitPlan. That covers all the hot tables (customers, bookings,
-- table_bookings, events, messages, parking_bookings, private_bookings and their
-- child tables). Nothing on those tables is rewritten here; the loop below skips
-- any clause that already has a wrapped call.
--
-- What is left:
--
-- 1. The function itself is still VOLATILE (the default for CREATE FUNCTION). It
--    only reads user_roles, role_permissions and permissions, so STABLE is the
--    honest label. STABLE lets the planner treat repeated calls with the same
--    arguments inside one statement as interchangeable, and stops a VOLATILE call
--    blocking optimisations in the queries that use it (an InitPlan still runs once
--    either way). ALTER FUNCTION changes only the volatility: SECURITY DEFINER,
--    the search_path pin and the grants are kept, because ALTER FUNCTION does not
--    touch proconfig or proacl (unlike CREATE OR REPLACE, which clears them).
--
-- 2. Policies created after batch two call it bare, for example the
--    calendar_notes manage policies (20260907152050) and the private booking
--    invoice, batch and receipt read policies (20260918160300). The same per-call
--    transform as batch two is applied to them. It is safe unconditionally: the
--    call's only arguments are auth.uid() and two literals, so hoisting it cannot
--    change which rows match. ALTER POLICY keeps the command, roles and the policy
--    itself in place, so no table is ever briefly without its policy.
--
-- Pure performance change: every policy evaluates the identical boolean.

begin;

alter function public.user_has_permission(p_user_id uuid, p_module_name text, p_action text) stable;

do $$
declare
  r record;
  new_qual text;
  new_check text;
  clauses text;
  changed int := 0;
  call_re constant text :=
    'user_has_permission\(auth\.uid\(\), (''[^'']+''::text), (''[^'']+''::text)\)';
  already_re constant text := 'select\s+\(?\s*user_has_permission';
begin
  for r in
    select n.nspname as schema_name,
           c.relname as table_name,
           p.polname as policy_name,
           pg_get_expr(p.polqual, p.polrelid)      as qual,
           pg_get_expr(p.polwithcheck, p.polrelid) as with_check
    from pg_policy p
    join pg_class c on c.oid = p.polrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
    order by c.relname, p.polname
  loop
    new_qual := null;
    new_check := null;

    if r.qual is not null
       and r.qual ~ 'user_has_permission'
       and r.qual !~* already_re then
      new_qual := regexp_replace(
        r.qual, call_re, '(select user_has_permission(auth.uid(), \1, \2))', 'g');
      if new_qual = r.qual then
        new_qual := null;
      end if;
    end if;

    if r.with_check is not null
       and r.with_check ~ 'user_has_permission'
       and r.with_check !~* already_re then
      new_check := regexp_replace(
        r.with_check, call_re, '(select user_has_permission(auth.uid(), \1, \2))', 'g');
      if new_check = r.with_check then
        new_check := null;
      end if;
    end if;

    if new_qual is null and new_check is null then
      continue;
    end if;

    clauses := '';
    if new_qual is not null then
      clauses := clauses || format(' using (%s)', new_qual);
    end if;
    if new_check is not null then
      clauses := clauses || format(' with check (%s)', new_check);
    end if;

    execute format('alter policy %I on %I.%I%s',
                   r.policy_name, r.schema_name, r.table_name, clauses);
    raise notice 'wrapped: %.%', r.table_name, r.policy_name;
    changed := changed + 1;
  end loop;

  raise notice 'RLS initplan batch three: % policies rewritten', changed;
end $$;

-- Checks, not changes. Fail the migration loudly rather than leave a regression.
do $$
declare
  offenders int;
  fn record;
begin
  select count(*) into offenders
  from pg_policy p
  join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and (
      (pg_get_expr(p.polqual, p.polrelid) ~ 'user_has_permission'
        and pg_get_expr(p.polqual, p.polrelid) !~* 'select\s+\(?\s*user_has_permission')
      or (pg_get_expr(p.polwithcheck, p.polrelid) ~ 'user_has_permission'
        and pg_get_expr(p.polwithcheck, p.polrelid) !~* 'select\s+\(?\s*user_has_permission')
    );

  if offenders > 0 then
    raise exception
      'Expected every user_has_permission clause to be wrapped, found % still evaluated per row', offenders;
  end if;

  select p.provolatile, p.prosecdef, p.proconfig into fn
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname = 'user_has_permission'
    and pg_get_function_identity_arguments(p.oid) = 'p_user_id uuid, p_module_name text, p_action text';

  if fn.provolatile is distinct from 's' then
    raise exception 'user_has_permission is not STABLE after the change';
  end if;
  if fn.prosecdef is distinct from true then
    raise exception 'user_has_permission lost SECURITY DEFINER';
  end if;
  if fn.proconfig is null then
    raise exception 'user_has_permission lost its search_path pin';
  end if;
end $$;

commit;
