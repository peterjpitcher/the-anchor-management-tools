-- E7 (finance review): enforce the MGD submitted/paid lock in the database, not only in the app.
--
-- src/app/actions/mgd.ts refuses to create, edit, move or delete a collection whose date falls in a
-- return marked 'submitted' or 'paid', but it checks first and writes after, and nothing below it
-- holds the line: a direct write (row level security lets a super admin write mgd_collections),
-- a script, or a status change landing between the check and the write would change a filed
-- return, because mgd_collection_sync_return() (20260405130000) recalculates the return's totals
-- whatever its status.
--
-- mgd_collection_return_lock (BEFORE INSERT OR UPDATE OR DELETE on mgd_collections, every caller):
--   * INSERT: refused when NEW.collection_date falls inside a submitted or paid return;
--   * UPDATE: refused when OLD.collection_date or NEW.collection_date does (so a locked row can be
--     neither edited nor moved out, and no row can be moved in);
--   * DELETE: refused when OLD.collection_date does.
-- A return's period is its own period_start..period_end (inclusive), the same rows the sync
-- trigger sums. A date with no return yet is never locked (the sync trigger creates it as 'open').
-- The matching return rows are locked FOR NO KEY UPDATE, the same lock the sync trigger's UPDATE
-- and the app's status change take, so a collection write and a status change on the same return
-- run one after the other and the check always sees the committed status.
-- Refusal: MGD_RETURN_LOCKED (the app shows its own wording for it).
--
-- Not affected: reopening, submitting or paying a return (updates mgd_returns only), the machine
-- count, and the sync trigger's own total recalculation (it writes mgd_returns, not collections).
--
-- SECURITY DEFINER with search_path = public, so row level security can never hide the return it
-- looks up; EXECUTE revoked from PUBLIC, anon and authenticated (a trigger does not need it).
-- Additive: one function and one trigger, no data change.
-- Tested by scripts/testing/mgd-return-lock-postgres.py.

create or replace function public.mgd_collection_return_lock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_dates date[];
  v_locked record;
begin
  if tg_op = 'INSERT' then
    v_dates := array[new.collection_date];
  elsif tg_op = 'UPDATE' then
    v_dates := array[old.collection_date, new.collection_date];
  else
    v_dates := array[old.collection_date];
  end if;

  for v_locked in
    select r.period_start, r.period_end, r.status
      from public.mgd_returns r
     where exists (select 1 from unnest(v_dates) d where d between r.period_start and r.period_end)
     order by r.period_start
     for no key update
  loop
    if v_locked.status in ('submitted', 'paid') then
      raise exception 'MGD_RETURN_LOCKED: the MGD return for % to % is %; reopen it before changing its collections.',
        v_locked.period_start, v_locked.period_end, v_locked.status
        using errcode = 'P0001';
    end if;
  end loop;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke execute on function public.mgd_collection_return_lock() from public, anon, authenticated;

drop trigger if exists trg_mgd_collection_return_lock on public.mgd_collections;
create trigger trg_mgd_collection_return_lock
  before insert or update or delete on public.mgd_collections
  for each row execute function public.mgd_collection_return_lock();
