-- Cashing up and vouchers review (V1): the voucher overview's counts in one aggregate query.
--
-- getVoucherSummary (src/app/actions/vouchers.ts) read every voucher row on each load of /vouchers
-- and /vouchers/generate, in pages of 1,000, to count them in the app. voucher_summary_groups does
-- the counting in the database and returns one row per (type_id, batch_id, status), however many
-- vouchers there are. Every figure is the app's previous rule, with London dates:
--   voucher_count, value_pence        every voucher in the group, and the sum of value_pence;
--   age_*                             by completed London days from issued_at to p_today
--                                     (0-30, 31-90, 91-180, 181+; a future issued_at counts as 0-30);
--   expiring_soon                     expiry_date from p_today to p_today + 14 days;
--   redeemed_this_month               redeemed on a London date from the 1st of p_today's month to p_today;
--   results_handed_out                issued on a London date from p_results_from to p_today;
--   results_past_due                  those, with expiry_date before p_today.
-- The app reads each column only for the statuses it applies to (ages, expiring soon and value for
-- issued, this month for redeemed, past due for issued). p_today is passed by the app
-- (getTodayIsoDate) so the database and the screen agree on the day.
--
-- New function, nothing replaced. STABLE, SECURITY INVOKER (it reads only what its caller may read),
-- search_path pinned. EXECUTE for service_role only: the action calls it with the admin client after
-- its own vouchers:manage check. No anon grant: the website never reads vouchers.

create or replace function public.voucher_summary_groups(p_today date, p_results_from date)
returns table (
  type_id text,
  batch_id uuid,
  status text,
  voucher_count bigint,
  value_pence bigint,
  age_0_30 bigint,
  age_31_90 bigint,
  age_91_180 bigint,
  age_181_plus bigint,
  expiring_soon bigint,
  redeemed_this_month bigint,
  results_handed_out bigint,
  results_past_due bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  with v as (
    select
      vouchers.type_id,
      vouchers.batch_id,
      vouchers.status,
      vouchers.value_pence,
      vouchers.expiry_date,
      (vouchers.issued_at at time zone 'Europe/London')::date as issued_on,
      (vouchers.redeemed_at at time zone 'Europe/London')::date as redeemed_on
    from public.vouchers
  )
  select
    v.type_id,
    v.batch_id,
    v.status,
    count(*)::bigint,
    coalesce(sum(v.value_pence), 0)::bigint,
    (count(*) filter (where v.issued_on is not null and p_today - v.issued_on <= 30))::bigint,
    (count(*) filter (where v.issued_on is not null and p_today - v.issued_on between 31 and 90))::bigint,
    (count(*) filter (where v.issued_on is not null and p_today - v.issued_on between 91 and 180))::bigint,
    (count(*) filter (where v.issued_on is not null and p_today - v.issued_on > 180))::bigint,
    (count(*) filter (where v.expiry_date between p_today and p_today + 14))::bigint,
    (count(*) filter (where v.redeemed_on between date_trunc('month', p_today)::date and p_today))::bigint,
    (count(*) filter (where v.issued_on between p_results_from and p_today))::bigint,
    (count(*) filter (where v.issued_on between p_results_from and p_today
                        and v.expiry_date is not null and v.expiry_date < p_today))::bigint
  from v
  group by v.type_id, v.batch_id, v.status;
$$;

revoke all on function public.voucher_summary_groups(date, date) from public, anon, authenticated;
grant execute on function public.voucher_summary_groups(date, date) to service_role;

comment on function public.voucher_summary_groups(date, date) is
  'V1: the voucher overview''s counts grouped by type, batch and status, with London dates. Read only; service role only.';
