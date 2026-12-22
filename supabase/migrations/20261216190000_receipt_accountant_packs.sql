-- Accountant packs (receipts spec, 16 December 2026, release 2).
--
-- Every time a pack is sent to the accountant, the app keeps a copy of what the accountant saw for
-- each payment (receipt_pack_items). The next pack compares today with the latest copy and adds
-- only what is new or different ("late additions"), so a receipt attached in November to a
-- September payment reaches the accountant after September was handed over.
--
-- A pack is a draft when downloaded and only fixed when someone marks it sent. Downloading twice
-- therefore moves nothing. Only the service role reads or writes these tables (the app goes
-- through server actions and the export route, both of which check permissions first).
--
-- What counts as a change is only what the accountant sees in the summary: the status, the
-- expense category, the completed reason and the set of receipt files.

create table public.receipt_packs (
  id uuid primary key default gen_random_uuid(),
  -- 'pack' is a real download; 'baseline' records what was handed over before packs existed.
  kind text not null default 'pack' check (kind in ('pack', 'baseline')),
  status text not null default 'draft' check (status in ('draft', 'sent')),
  -- The payments this pack covers in full. A pack is normally one quarter; the baseline for
  -- everything up to 30 June 2026 spans many.
  period_start date not null,
  period_end date not null,
  label text not null,
  -- True only when the person downloading could see everything the accountant gets (expenses,
  -- gaming machine duty and the claim summary). Only a full pack can be marked sent.
  is_full boolean not null default false,
  quarter_count integer not null default 0,
  late_count integer not null default 0,
  summary jsonb not null default '{}'::jsonb,
  created_by uuid,
  created_at timestamptz not null default now(),
  downloaded_at timestamptz,
  sent_at timestamptz,
  sent_by uuid,
  constraint receipt_packs_period_order check (period_end >= period_start),
  constraint receipt_packs_sent_fields check (
    (status = 'sent' and sent_at is not null) or (status = 'draft' and sent_at is null)
  )
);

-- One sent pack per period: a quarter is handed over once, and later changes travel as late
-- additions in the next pack.
create unique index receipt_packs_one_sent_per_period
  on public.receipt_packs (period_start, period_end)
  where status = 'sent';

create index receipt_packs_status_sent_at on public.receipt_packs (status, sent_at desc);

create table public.receipt_pack_items (
  pack_id uuid not null references public.receipt_packs (id) on delete cascade,
  -- No foreign key: the record of what the accountant saw must outlive the payment row.
  transaction_id uuid not null,
  -- 'quarter' is a payment in the pack's own period; 'late' is a late addition from a period
  -- already sent.
  section text not null check (section in ('quarter', 'late')),
  transaction_date date not null,
  details text,
  amount numeric,
  status text not null,
  expense_category text,
  completed_reason text,
  file_ids uuid[] not null default '{}',
  file_names text[] not null default '{}',
  -- For a late addition, what changed in words, as written to CHANGES.csv.
  change_summary text,
  primary key (pack_id, transaction_id)
);

create index receipt_pack_items_transaction on public.receipt_pack_items (transaction_id);

alter table public.receipt_packs enable row level security;
alter table public.receipt_pack_items enable row level security;

revoke all on public.receipt_packs from public, anon, authenticated;
revoke all on public.receipt_pack_items from public, anon, authenticated;
grant select, insert, update, delete on public.receipt_packs to service_role;
grant select, insert, update, delete on public.receipt_pack_items to service_role;

-- Payments in a period already sent whose accountant-visible state differs from the latest sent
-- copy, or that have no sent copy at all (imported after the period was sent). Also payments the
-- accountant had that no longer exist. One row per payment.
create or replace function public.receipt_pack_late_changes()
returns table (
  transaction_id uuid,
  transaction_date date,
  details text,
  amount numeric,
  status text,
  expense_category text,
  completed_reason text,
  file_ids uuid[],
  previous_pack_id uuid,
  previous_status text,
  previous_expense_category text,
  previous_completed_reason text,
  previous_file_ids uuid[],
  previous_file_names text[],
  is_new boolean,
  is_removed boolean
)
language sql
stable
security invoker
set search_path = public
as $$
  with sent_periods as (
    select period_start, period_end from public.receipt_packs where status = 'sent'
  ),
  latest as (
    select distinct on (i.transaction_id)
      i.*, p.sent_at
    from public.receipt_pack_items i
    join public.receipt_packs p on p.id = i.pack_id
    where p.status = 'sent'
    order by i.transaction_id, p.sent_at desc, p.created_at desc
  ),
  current_state as (
    select
      t.id,
      t.transaction_date,
      t.details,
      coalesce(t.amount_total, coalesce(t.amount_out, 0) - coalesce(t.amount_in, 0)) as amount,
      t.status::text as status,
      t.expense_category,
      t.completed_reason,
      coalesce(
        (select array_agg(f.id order by f.id) from public.receipt_files f where f.transaction_id = t.id),
        '{}'::uuid[]
      ) as file_ids
    from public.receipt_transactions t
    where exists (
      select 1 from sent_periods s where t.transaction_date between s.period_start and s.period_end
    )
  )
  select
    c.id,
    c.transaction_date,
    c.details,
    c.amount,
    c.status,
    c.expense_category,
    c.completed_reason,
    c.file_ids,
    l.pack_id,
    l.status,
    l.expense_category,
    l.completed_reason,
    l.file_ids,
    l.file_names,
    l.transaction_id is null,
    false
  from current_state c
  left join latest l on l.transaction_id = c.id
  where l.transaction_id is null
     or c.status is distinct from l.status
     or c.expense_category is distinct from l.expense_category
     or c.completed_reason is distinct from l.completed_reason
     or c.file_ids is distinct from (select coalesce(array_agg(x order by x), '{}'::uuid[]) from unnest(l.file_ids) x)
  union all
  select
    l.transaction_id,
    l.transaction_date,
    l.details,
    l.amount,
    null,
    null,
    null,
    '{}'::uuid[],
    l.pack_id,
    l.status,
    l.expense_category,
    l.completed_reason,
    l.file_ids,
    l.file_names,
    false,
    true
  from latest l
  where l.status <> 'removed'
    and not exists (select 1 from public.receipt_transactions t where t.id = l.transaction_id)
$$;

revoke all on function public.receipt_pack_late_changes() from public, anon, authenticated;
grant execute on function public.receipt_pack_late_changes() to service_role;

-- Baseline: what the accountant already has (Peter's answer to the spec's question 3, taken on
-- the recommended option). Everything up to 30 June 2026 (the lock date; returns submitted) counts
-- as sent in its current state. Q3 2026 counts as sent at its real export, 3 November 2026
-- 14:30:30 UTC, rebuilt as it stood then: files uploaded later are left out, and a status changed
-- later is taken from the first log entry after the export. A category changed later cannot be
-- rebuilt and is taken as it is now.
do $$
declare
  v_pre_start date;
  v_pre uuid;
  v_q3 uuid;
  v_q3_cutoff constant timestamptz := '2026-11-03 14:30:30.170752+00';
begin
  select coalesce(min(transaction_date), date '2026-06-30') into v_pre_start
  from public.receipt_transactions where transaction_date <= date '2026-06-30';

  insert into public.receipt_packs (kind, status, period_start, period_end, label, is_full, sent_at, summary)
  values ('baseline', 'sent', v_pre_start, date '2026-06-30', 'Handed over before packs: up to 30 June 2026', true,
          timestamptz '2026-06-30 23:00:00+00', jsonb_build_object('note', 'Baseline: state on 16 December 2026'))
  returning id into v_pre;

  insert into public.receipt_pack_items
    (pack_id, transaction_id, section, transaction_date, details, amount, status, expense_category, completed_reason, file_ids, file_names)
  select
    v_pre, t.id, 'quarter', t.transaction_date, t.details,
    coalesce(t.amount_total, coalesce(t.amount_out, 0) - coalesce(t.amount_in, 0)),
    t.status::text, t.expense_category, t.completed_reason,
    coalesce((select array_agg(f.id order by f.id) from public.receipt_files f where f.transaction_id = t.id), '{}'),
    coalesce((select array_agg(f.file_name order by f.id) from public.receipt_files f where f.transaction_id = t.id), '{}')
  from public.receipt_transactions t
  where t.transaction_date <= date '2026-06-30';

  insert into public.receipt_packs (kind, status, period_start, period_end, label, is_full, sent_at, summary)
  values ('baseline', 'sent', date '2026-07-01', date '2026-09-30', 'Q3 2026 (exported 3 November 2026)', true,
          v_q3_cutoff, jsonb_build_object('note', 'Baseline: rebuilt as at the export of 3 November 2026'))
  returning id into v_q3;

  insert into public.receipt_pack_items
    (pack_id, transaction_id, section, transaction_date, details, amount, status, expense_category, completed_reason, file_ids, file_names)
  select
    v_q3, t.id, 'quarter', t.transaction_date, t.details,
    coalesce(t.amount_total, coalesce(t.amount_out, 0) - coalesce(t.amount_in, 0)),
    coalesce(
      (select l.previous_status::text from public.receipt_transaction_logs l
        where l.transaction_id = t.id and l.performed_at > v_q3_cutoff and l.previous_status is not null
        order by l.performed_at asc limit 1),
      t.status::text
    ),
    t.expense_category,
    t.completed_reason,
    coalesce((select array_agg(f.id order by f.id) from public.receipt_files f
               where f.transaction_id = t.id and f.uploaded_at <= v_q3_cutoff), '{}'),
    coalesce((select array_agg(f.file_name order by f.id) from public.receipt_files f
               where f.transaction_id = t.id and f.uploaded_at <= v_q3_cutoff), '{}')
  from public.receipt_transactions t
  where t.transaction_date between date '2026-07-01' and date '2026-09-30'
    and t.created_at <= v_q3_cutoff;
end
$$;
