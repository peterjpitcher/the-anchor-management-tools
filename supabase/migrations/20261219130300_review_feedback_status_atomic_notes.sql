-- update_review_feedback_status: change a feedback item's status and append a
-- staff note in one statement.
--
-- src/app/actions/feedback.ts read staff_notes, appended the new line in
-- JavaScript and wrote the whole text back. Two managers saving notes at the same
-- moment could each overwrite the other's line, although the code comment says
-- notes are append-only so that cannot happen. Doing the append inside the UPDATE
-- reads the current value under the row lock, so concurrent saves both land.
--
-- handled_by and handled_at are stamped only on the first move away from 'new',
-- exactly as before; the CASE reads the row's value before the update.
--
-- SECURITY INVOKER and callable by service_role only: the action checks
-- feedback:manage and then calls it through the admin client, as it already did
-- for the plain update. review_feedback has RLS with no staff policies, so an
-- authenticated caller would match no rows anyway; EXECUTE is revoked from them
-- so the function is not part of the browser-key surface at all.
--
-- Returns NULL when no row has that id.

create or replace function public.update_review_feedback_status(
  p_feedback_id uuid,
  p_status text,
  p_handled_by uuid,
  p_note_line text default null
)
returns jsonb
language plpgsql
security invoker
set search_path to 'public', 'pg_catalog'
as $function$
declare
  v_result jsonb;
  v_note text := nullif(btrim(coalesce(p_note_line, '')), '');
begin
  update public.review_feedback rf
  set
    status = p_status,
    handled_by = case when rf.status = 'new' and p_status <> 'new' then p_handled_by else rf.handled_by end,
    handled_at = case when rf.status = 'new' and p_status <> 'new' then now() else rf.handled_at end,
    staff_notes = case
      when v_note is null then rf.staff_notes
      else coalesce(nullif(rf.staff_notes, '') || E'\n', '') || v_note
    end
  where rf.id = p_feedback_id
  returning jsonb_build_object('status', rf.status, 'staff_notes', rf.staff_notes) into v_result;

  return v_result;
end;
$function$;

revoke all on function public.update_review_feedback_status(uuid, text, uuid, text) from public, anon, authenticated;
grant execute on function public.update_review_feedback_status(uuid, text, uuid, text) to service_role;
