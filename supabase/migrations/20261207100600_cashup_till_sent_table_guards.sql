-- LA18 review, second round: guard the cash-up tables themselves, not only the functions.
--
-- Row level security (20260725030000, 20260817120000, 20260701000007) lets a signed-in user with
-- cashing_up edit permission write cashup_sessions and its three child tables directly, so the
-- till-sent guard in upsert_cashup_session_atomic (20261207100500) and the app's own refusal could be
-- stepped round. Three triggers close that, for every caller (staff, service role and owner alike):
--
-- 1. cashup_sessions_till_guard (BEFORE INSERT OR UPDATE on cashup_sessions)
--    * Nobody creates a day with source other than 'manual' or any till column set.
--    * Nobody changes source or a till column (till_reference, till_close_no,
--      till_closed_by_employee_id, till_float_amount, till_service_charge_amount, the four take-over
--      columns, till_snapshot, till_count_includes_float) on any row.
--    * On a till-sent day (source 'oj_epos', not taken over) only the workflow columns may change:
--      status, approved_by_user_id, voided_at, voided_by, void_reason, updated_at,
--      updated_by_user_id. So submitting, approving, locking, unlocking and voiding still work;
--      the figures, notes, date and site do not change.
--    Refusals: CASHUP_TILL_COLUMNS and CASHUP_TILL_SENT.
-- 2. cashup_child_till_guard (BEFORE INSERT OR UPDATE OR DELETE on cashup_payment_breakdowns,
--    cashup_cash_counts and cashup_sales_breakdowns): no row of a till-sent day is added, changed
--    or removed, and no row is moved onto or off one. A row whose day no longer exists (the cascade
--    when a day is deleted) passes. Refusal: CASHUP_TILL_SENT.
-- 3. cashup_sales_negative_guard (a constraint trigger, deferred to commit, on
--    cashup_sales_breakdowns): a negative amount is refused unless its day was sent by the till or
--    taken over from it. Checked at commit on the finished rows, because the till's first send of a
--    day writes the sales rows while the day still reads 'manual' and marks it 'oj_epos' after.
--    Refusal: CASHUP_SALES_NEGATIVE.
--
-- The way through for 1 and 2 is the transaction-local marker app.till_cashup_write naming the row's
-- id, set only by the three SECURITY DEFINER functions that may write these rows:
-- till_upsert_cashup_session (20261207100200), till_cashup_take_over and
-- till_cashup_save_taken_over (20261207100300). Each sets it for its own write and clears it after.
-- PostgREST runs no raw SQL and exposes no set_config, so a staff session cannot set it.
--
-- The trigger functions are SECURITY DEFINER with search_path = public, so row level security can
-- never hide the day they look up; EXECUTE is revoked from PUBLIC, anon and authenticated (a trigger
-- does not need it to fire).
--
-- Additive: three functions and five triggers, no data change. Needs 20261207100100 to 100500.
-- Release order: 100000, 100100, 100200, 100300, 100400, 100500, 100600.
-- Tested by scripts/testing/cashup-till-sent-guard-postgres.py.

create or replace function public.cashup_sessions_till_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.source is distinct from 'manual'
       or new.till_reference is not null
       or new.till_close_no is not null
       or new.till_closed_by_employee_id is not null
       or new.till_float_amount is not null
       or new.till_service_charge_amount is not null
       or new.till_taken_over_at is not null
       or new.till_taken_over_by is not null
       or new.till_takeover_reason is not null
       or new.till_snapshot is not null
       or new.till_count_includes_float is not null then
      raise exception 'CASHUP_TILL_COLUMNS: only the till and the take-over may set the till columns of a cash-up.';
    end if;
    return new;
  end if;

  if coalesce(current_setting('app.till_cashup_write', true), '') = old.id::text then
    return new;
  end if;

  if (new.source, new.till_reference, new.till_close_no, new.till_closed_by_employee_id,
      new.till_float_amount, new.till_service_charge_amount, new.till_taken_over_at,
      new.till_taken_over_by, new.till_takeover_reason, new.till_snapshot, new.till_count_includes_float)
     is distinct from
     (old.source, old.till_reference, old.till_close_no, old.till_closed_by_employee_id,
      old.till_float_amount, old.till_service_charge_amount, old.till_taken_over_at,
      old.till_taken_over_by, old.till_takeover_reason, old.till_snapshot, old.till_count_includes_float) then
    raise exception 'CASHUP_TILL_COLUMNS: only the till and the take-over may change the till columns of a cash-up.';
  end if;

  if old.source = 'oj_epos' and old.till_taken_over_at is null
     and (new.id, new.site_id, new.session_date, new.notes, new.total_expected_amount,
          new.total_counted_amount, new.total_variance_amount, new.prepared_by_user_id,
          new.created_by_user_id, new.created_at)
         is distinct from
         (old.id, old.site_id, old.session_date, old.notes, old.total_expected_amount,
          old.total_counted_amount, old.total_variance_amount, old.prepared_by_user_id,
          old.created_by_user_id, old.created_at) then
    raise exception 'CASHUP_TILL_SENT: this cash-up was sent by the till. Take it over by hand before changing it.';
  end if;

  return new;
end;
$$;

create or replace function public.cashup_child_till_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sessions uuid[];
  v_session uuid;
begin
  if tg_op = 'INSERT' then
    v_sessions := array[new.cashup_session_id];
  elsif tg_op = 'DELETE' then
    v_sessions := array[old.cashup_session_id];
  else
    v_sessions := array[old.cashup_session_id, new.cashup_session_id];
  end if;

  foreach v_session in array v_sessions loop
    if exists (
         select 1 from public.cashup_sessions s
          where s.id = v_session and s.source = 'oj_epos' and s.till_taken_over_at is null)
       and coalesce(current_setting('app.till_cashup_write', true), '') is distinct from v_session::text then
      raise exception 'CASHUP_TILL_SENT: this cash-up was sent by the till. Take it over by hand before changing it.';
    end if;
  end loop;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create or replace function public.cashup_sales_negative_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- The row as it stands at commit: a row replaced or removed later in the transaction is judged
  -- by what replaced it, or not at all.
  if exists (
       select 1
         from public.cashup_sales_breakdowns b
         join public.cashup_sessions s on s.id = b.cashup_session_id
        where b.id = new.id
          and b.amount < 0
          and s.source is distinct from 'oj_epos'
          and s.till_taken_over_at is null) then
    raise exception 'CASHUP_SALES_NEGATIVE: a sales figure below zero is only kept on a day the till sent.';
  end if;
  return null;
end;
$$;

revoke all on function public.cashup_sessions_till_guard() from public, anon, authenticated;
revoke all on function public.cashup_child_till_guard() from public, anon, authenticated;
revoke all on function public.cashup_sales_negative_guard() from public, anon, authenticated;

drop trigger if exists cashup_sessions_till_guard on public.cashup_sessions;
create trigger cashup_sessions_till_guard
  before insert or update on public.cashup_sessions
  for each row execute function public.cashup_sessions_till_guard();

drop trigger if exists cashup_payment_breakdowns_till_guard on public.cashup_payment_breakdowns;
create trigger cashup_payment_breakdowns_till_guard
  before insert or update or delete on public.cashup_payment_breakdowns
  for each row execute function public.cashup_child_till_guard();

drop trigger if exists cashup_cash_counts_till_guard on public.cashup_cash_counts;
create trigger cashup_cash_counts_till_guard
  before insert or update or delete on public.cashup_cash_counts
  for each row execute function public.cashup_child_till_guard();

drop trigger if exists cashup_sales_breakdowns_till_guard on public.cashup_sales_breakdowns;
create trigger cashup_sales_breakdowns_till_guard
  before insert or update or delete on public.cashup_sales_breakdowns
  for each row execute function public.cashup_child_till_guard();

drop trigger if exists cashup_sales_breakdowns_negative_guard on public.cashup_sales_breakdowns;
create constraint trigger cashup_sales_breakdowns_negative_guard
  after insert or update on public.cashup_sales_breakdowns
  deferrable initially deferred
  for each row execute function public.cashup_sales_negative_guard();

comment on function public.cashup_sessions_till_guard() is
  'LA18: only the till''s write and the take-over change source or the till columns; a till-sent day keeps its figures. Bypassed only by app.till_cashup_write naming the row.';
comment on function public.cashup_child_till_guard() is
  'LA18: the payment, cash count and sales rows of a till-sent day change only through the till''s write. Bypassed only by app.till_cashup_write naming the day.';
comment on function public.cashup_sales_negative_guard() is
  'LA18: a negative sales amount is kept only on a day the till sent or one taken over from it. Checked at commit.';
