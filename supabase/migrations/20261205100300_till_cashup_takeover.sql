-- A16: a manager can take a cash-up day the till sent over by hand (Peter, 3 December 2026: "Yes.").
--
-- Adds four columns recording who took the day over, when, why and what the till had sent, one check
-- that keeps the four all set or all empty, and till_cashup_take_over(): in one transaction under a
-- row lock it turns a till-sent day (source 'oj_epos') into a manual draft on the same row, clearing
-- any void and the approver, and keeps the till's figures once in till_snapshot. The till columns of
-- 20261205100100 stay as they were. After that the till's own write is refused by the existing
-- till_upsert_cashup_session (TILL_CASHUP_NOT_WRITABLE:manual_session), so the till can never
-- overwrite the hand entry.
--
-- Additive: four nullable columns, one check, one function. No data changes.
-- SECURITY DEFINER with search_path = public; EXECUTE to service_role only.

alter table public.cashup_sessions
  add column if not exists till_taken_over_at timestamptz,
  add column if not exists till_taken_over_by uuid,
  add column if not exists till_takeover_reason text,
  add column if not exists till_snapshot jsonb;

alter table public.cashup_sessions drop constraint if exists cashup_sessions_till_takeover_check;
alter table public.cashup_sessions add constraint cashup_sessions_till_takeover_check
  check (
    (till_taken_over_at is null and till_taken_over_by is null and till_takeover_reason is null and till_snapshot is null)
    or (till_taken_over_at is not null and till_taken_over_by is not null
        and till_takeover_reason is not null and length(btrim(till_takeover_reason)) > 0
        and till_snapshot is not null and jsonb_typeof(till_snapshot) = 'object'
        and source = 'manual')
  );

comment on column public.cashup_sessions.till_snapshot is
  'What the till sent, kept when a manager took the day over by hand (A16). Written once, never changed.';

create or replace function public.till_cashup_take_over(
  p_session_id uuid,
  p_user_id uuid,
  p_reason text,
  p_expected_status text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reason text;
  v_session public.cashup_sessions%rowtype;
  v_snapshot jsonb;
  v_updated integer;
begin
  v_reason := btrim(coalesce(p_reason, ''));
  if v_reason = '' then
    raise exception 'TILL_CASHUP_TAKEOVER:reason_required';
  end if;

  select * into v_session
    from public.cashup_sessions
   where id = p_session_id
     for update;

  if not found then
    raise exception 'Session not found';
  end if;
  if v_session.source is distinct from 'oj_epos' then
    raise exception 'TILL_CASHUP_TAKEOVER:not_till_sent';
  end if;
  if v_session.status = 'locked' then
    raise exception 'TILL_CASHUP_TAKEOVER:locked';
  end if;
  if v_session.status is distinct from p_expected_status then
    raise exception 'TILL_CASHUP_TAKEOVER:changed';
  end if;

  v_snapshot := jsonb_build_object(
    'taken_at_status', v_session.status,
    'notes', v_session.notes,
    'total_expected_amount', v_session.total_expected_amount,
    'total_counted_amount', v_session.total_counted_amount,
    'total_variance_amount', v_session.total_variance_amount,
    'approved_by_user_id', v_session.approved_by_user_id,
    'voided_at', v_session.voided_at,
    'voided_by', v_session.voided_by,
    'void_reason', v_session.void_reason,
    'payment_breakdowns', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'payment_type_code', b.payment_type_code,
        'payment_type_label', b.payment_type_label,
        'expected_amount', b.expected_amount,
        'counted_amount', b.counted_amount,
        'variance_amount', b.variance_amount
      ) order by b.payment_type_code), '[]'::jsonb)
        from public.cashup_payment_breakdowns b
       where b.cashup_session_id = p_session_id
    ),
    'cash_counts', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'denomination', c.denomination,
        'quantity', c.quantity,
        'total_amount', c.total_amount
      ) order by c.denomination desc), '[]'::jsonb)
        from public.cashup_cash_counts c
       where c.cashup_session_id = p_session_id
    ),
    'sales_breakdowns', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'sales_category', s.sales_category,
        'amount', s.amount
      ) order by s.sales_category), '[]'::jsonb)
        from public.cashup_sales_breakdowns s
       where s.cashup_session_id = p_session_id
    )
  );

  update public.cashup_sessions
     set source = 'manual',
         status = 'draft',
         approved_by_user_id = null,
         voided_at = null,
         voided_by = null,
         void_reason = null,
         till_taken_over_at = now(),
         till_taken_over_by = p_user_id,
         till_takeover_reason = v_reason,
         till_snapshot = v_snapshot,
         updated_by_user_id = p_user_id,
         updated_at = now()
   where id = p_session_id;
  get diagnostics v_updated = row_count;

  if v_updated <> 1 then
    raise exception 'Could not take the cash-up over by hand';
  end if;

  return p_session_id;
end;
$$;

revoke all on function public.till_cashup_take_over(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.till_cashup_take_over(uuid, uuid, text, text) to service_role;
comment on function public.till_cashup_take_over(uuid, uuid, text, text) is
  'A manager takes a till-sent cash-up day over by hand (A16): the till''s figures kept in till_snapshot, the day a manual draft. Service role only.';
