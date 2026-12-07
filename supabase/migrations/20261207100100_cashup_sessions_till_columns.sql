-- Mark the cash-ups the new till (OJ-EPOS) writes. Spec part 2 section 15.8 item 3, plus the till's
-- service charge (slice L07, sent later), kept apart from sales. Additive only: six nullable or
-- defaulted columns and two checks. Every existing row, and every hand entry, reads source = 'manual'.
-- No grant changes: the columns inherit the table's grants and RLS.

alter table public.cashup_sessions
  add column if not exists source text not null default 'manual',
  add column if not exists till_reference text,
  add column if not exists till_close_no integer,
  add column if not exists till_closed_by_employee_id uuid,
  add column if not exists till_float_amount numeric(12,2),
  add column if not exists till_service_charge_amount numeric(12,2);

alter table public.cashup_sessions drop constraint if exists cashup_sessions_source_check;
alter table public.cashup_sessions add constraint cashup_sessions_source_check
  check (source in ('manual', 'oj_epos'));

-- A CHECK passes on NULL, so every till field is tested "is not null" for a till-sent row.
alter table public.cashup_sessions drop constraint if exists cashup_sessions_till_fields_check;
alter table public.cashup_sessions add constraint cashup_sessions_till_fields_check
  check (
    source = 'manual'
    or (till_reference is not null
        and till_close_no is not null and till_close_no >= 1
        and till_closed_by_employee_id is not null
        and till_float_amount is not null
        and till_service_charge_amount is not null and till_service_charge_amount >= 0)
  );

comment on column public.cashup_sessions.source is
  'Who wrote the cash-up: manual (the daily screen or an import) or oj_epos (the till, read-only here).';
comment on column public.cashup_sessions.till_service_charge_amount is
  'The till''s discretionary service charge for the day, in pounds. Never part of sales or takings.';
