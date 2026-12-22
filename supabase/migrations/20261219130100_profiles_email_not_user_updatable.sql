-- Stop signed-in staff changing their own profiles.email through the browser key.
--
-- profiles still carries the squashed baseline's GRANT ALL to authenticated, and
-- the policy "Allow individual users to update their own profile" lets any
-- signed-in user update their own row. So any staff account could PATCH
-- /rest/v1/profiles?id=eq.<own id> with a new email. Several server paths read
-- profiles.email as the account's address (payroll CC, rota, GDPR export), so a
-- self-set value there is a trust problem.
--
-- App code checked on 19 December 2026: every write of profiles.email goes
-- through the service-role client (src/services/employees.ts, the login-move
-- path). The cookie-client updates in src/app/actions/profile.ts write only
-- full_name, sms_notifications, email_notifications, avatar_url and updated_at.
-- loadProfile's first-visit INSERT (which sets email) needs INSERT, which is
-- untouched.
--
-- A column-level REVOKE cannot remove a table-level grant, so the table-level
-- UPDATE is revoked and re-granted for the editable columns only. id, email and
-- created_at are left out. service_role keeps ALL. Triggers that set columns on
-- NEW (updated_at) need no column privilege.
--
-- If a column is added to profiles later and staff must edit it themselves, it
-- has to be added to this grant.

begin;

revoke update on table public.profiles from public, anon, authenticated;

grant update (
  avatar_url,
  email_notifications,
  first_name,
  full_name,
  last_name,
  sms_notifications,
  updated_at
) on table public.profiles to authenticated;

do $$
begin
  if has_column_privilege('authenticated', 'public.profiles', 'email', 'UPDATE') then
    raise exception 'authenticated can still update profiles.email';
  end if;
  if has_column_privilege('anon', 'public.profiles', 'email', 'UPDATE') then
    raise exception 'anon can still update profiles.email';
  end if;
  if not has_column_privilege('authenticated', 'public.profiles', 'full_name', 'UPDATE')
     or not has_column_privilege('authenticated', 'public.profiles', 'avatar_url', 'UPDATE')
     or not has_column_privilege('authenticated', 'public.profiles', 'sms_notifications', 'UPDATE')
     or not has_column_privilege('authenticated', 'public.profiles', 'email_notifications', 'UPDATE')
     or not has_column_privilege('authenticated', 'public.profiles', 'updated_at', 'UPDATE') then
    raise exception 'authenticated lost UPDATE on a column the profile page writes';
  end if;
  if not has_table_privilege('service_role', 'public.profiles', 'UPDATE') then
    raise exception 'service_role lost UPDATE on profiles';
  end if;
end $$;

commit;
