-- Table repack planner: search, not first choice. Follow-up to 20261210200218_table_repack_planner.sql after
-- an independent review (10 December 2026). Two valid plans were being missed; nothing the planner returned was
-- ever unsafe, and the setting table_repack_enabled is still off. Only plan_table_repack changes, plus one new
-- helper. Every rule is as before: a booking moves only when it is live, overlaps the new booking, is not
-- pinned, not seated, not outside, not tied to an event, and starts more than 60 minutes after now; at most
-- three bookings move for one new booking; times never change; fewest moves first, then the allocator's rank.
--
-- 1. Backtracking. Each blocking booking used to take its rank 1 destination, so an earlier member could
--    take the only table a later one (an accessible party, say) could use, and the target was given up. Now
--    plan_table_repack_relocate searches depth first over the blocking bookings, largest party first, trying
--    each one's first five ranked destinations (same virtual occupancy and ignore lists as before) and going
--    back a step when a later booking has nowhere to go. At most 60 allocator calls per target set.
-- 2. Joined sets. The allocator hides every joined set while any single table fits, so when the only single
--    tables could not be freed, joined sets were never tried. After the single table pass finds no plan, a
--    second pass asks the allocator again with every bookable table that could seat the party alone marked
--    occupied, which brings the joined sets back. At most ten sets, fewest blockers first, then rank, the
--    same relocation search, and sets already tried in the first pass are skipped.
--
-- Live definition this was written against (md5(pg_get_functiondef), production, 10 December 2026):
--   plan_table_repack   7e76c68fad70cebff8a79722c476bde5   (the body in 20261210200218_table_repack_planner.sql)
--
-- Rollback: tasks/table-repack/rollback-planner-search.sql. Harness: scripts/testing/table-repack-postgres.py.

BEGIN;

-- ---------------------------------------------------------------------------
-- Drift guard. Refuse to run if the live planner is not the one this was written against.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_md5      text;
  v_expected text := '7e76c68fad70cebff8a79722c476bde5';
BEGIN
  SELECT md5(pg_get_functiondef(p.oid)) INTO v_md5
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'plan_table_repack';

  IF v_md5 IS NULL THEN
    RAISE EXCEPTION 'plan_table_repack is absent: apply 20261210200218_table_repack_planner.sql first.';
  ELSIF v_md5 <> v_expected THEN
    RAISE EXCEPTION USING
      MESSAGE = 'plan_table_repack has changed since this migration was written.',
      DETAIL  = format('Expected %s, found %s.', v_expected, v_md5),
      HINT    = 'Re-derive this migration from the current live definition before applying it.';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- The relocation search. Places the blocking bookings p_index onwards, one at a time, trying each one's
-- first five ranked destinations and going back a step when a later booking cannot be placed.
-- Returns {"ok": true, "moves": [...], "used": n} or {"ok": false, "used": n}, where used is the number of
-- allocator calls spent. Pure: it reads, it never writes.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.plan_table_repack_relocate(
  p_members    jsonb,
  p_index      integer,
  p_target_ids uuid[],
  p_placed     jsonb,
  p_ignore     uuid[],
  p_now        timestamptz,
  p_budget     integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
DECLARE
  -- How many ranked destinations each booking tries before the search goes back a step.
  c_branch constant integer := 5;

  v_member  jsonb;
  v_start   timestamptz;
  v_end     timestamptz;
  v_virtual uuid[];
  v_cand    record;
  v_move    jsonb;
  v_sub     jsonb;
  v_used    integer := 0;
BEGIN
  IF p_index > jsonb_array_length(p_members) THEN
    RETURN jsonb_build_object('ok', true, 'moves', p_placed, 'used', 0);
  END IF;
  IF p_budget < 1 THEN
    RETURN jsonb_build_object('ok', false, 'used', 0);
  END IF;

  v_member := p_members -> (p_index - 1);
  v_start  := (v_member ->> 'start')::timestamptz;
  v_end    := (v_member ->> 'end')::timestamptz;

  -- The new booking's tables, plus the tables already promised to members placed before this one whose
  -- windows overlap this one's.
  SELECT COALESCE(array_agg(DISTINCT t.id::uuid), ARRAY[]::uuid[])
    INTO v_virtual
    FROM jsonb_array_elements(p_placed) pl
    CROSS JOIN LATERAL jsonb_array_elements_text(pl -> 'to_table_ids') AS t(id)
   WHERE public.windows_overlap((pl ->> 'start')::timestamptz, (pl ->> 'end')::timestamptz, v_start, v_end);
  v_virtual := v_virtual || p_target_ids;

  v_used := 1;
  FOR v_cand IN
    SELECT c.table_ids, c.table_names
      FROM public.find_table_allocation_candidates_v2(
             v_start, v_end, (v_member ->> 'party')::integer, v_member ->> 'purpose',
             (v_member ->> 'high_chairs')::integer, (v_member ->> 'accessible')::boolean,
             NULL, 'online', (v_member ->> 'booking_id')::uuid, NULL, p_now, p_ignore, v_virtual) c
     WHERE c.rank IS NOT NULL
     ORDER BY c.rank
     LIMIT c_branch
  LOOP
    v_move := jsonb_build_object(
      'booking_id', v_member -> 'booking_id',
      'from_table_ids', v_member -> 'from_table_ids',
      'from_table_names', v_member -> 'from_table_names',
      'to_table_ids', to_jsonb(v_cand.table_ids),
      'to_table_names', to_jsonb(v_cand.table_names),
      'start', v_member -> 'start',
      'end', v_member -> 'end');

    v_sub := public.plan_table_repack_relocate(
      p_members, p_index + 1, p_target_ids, p_placed || v_move,
      p_ignore || (v_member ->> 'booking_id')::uuid, p_now, p_budget - v_used);
    v_used := v_used + (v_sub ->> 'used')::integer;

    IF (v_sub ->> 'ok')::boolean THEN
      RETURN jsonb_build_object('ok', true, 'moves', v_sub -> 'moves', 'used', v_used);
    END IF;
    IF v_used >= p_budget THEN
      EXIT;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', false, 'used', v_used);
END;
$$;

REVOKE ALL ON FUNCTION public.plan_table_repack_relocate(
  jsonb, integer, uuid[], jsonb, uuid[], timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plan_table_repack_relocate(
  jsonb, integer, uuid[], jsonb, uuid[], timestamptz, integer) TO service_role;

-- ---------------------------------------------------------------------------
-- The planner. Same signature, same output shape, same movable rules; the target search is new.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.plan_table_repack(
  p_start_at                  timestamptz,
  p_end_at                    timestamptz,
  p_party_size                integer,
  p_purpose                   text    DEFAULT 'food',
  p_high_chair_count          integer DEFAULT 0,
  p_requires_accessible_table boolean DEFAULT false,
  p_channel                   text    DEFAULT 'online',
  p_overrides                 public.table_allocation_overrides DEFAULT NULL,
  p_now                       timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
DECLARE
  -- Bookings that may be moved to make room (owner decision, 10 December 2026: up to an hour before
  -- they are booked in, same day allowed).
  c_protect_minutes constant integer := 60;
  -- At most three bookings move for one new booking, each at most once.
  c_max_moves       constant integer := 3;
  -- Table sets for the new booking that are tried in each pass, best rank first.
  c_max_targets     constant integer := 10;
  -- Allocator calls the relocation search may spend on one table set.
  c_search_budget   constant integer := 60;

  v_movable uuid[];
  v_big     uuid[];
  v_virtual uuid[];
  v_pass    integer;
  v_target  record;
  v_members jsonb;
  v_result  jsonb;
  v_tried   text[] := ARRAY[]::text[];
  v_key     text;
BEGIN
  IF NOT public.get_setting_bool('table_repack_enabled', false) THEN
    RETURN NULL;
  END IF;

  IF p_start_at IS NULL OR p_end_at IS NULL OR p_end_at <= p_start_at
     OR p_party_size IS NULL OR p_party_size < 1 THEN
    RETURN NULL;
  END IF;

  -- M: every booking that may move and that holds a table in the new booking's window.
  SELECT COALESCE(array_agg(tb.id ORDER BY tb.id), ARRAY[]::uuid[])
    INTO v_movable
    FROM public.table_bookings tb
   WHERE public.is_booking_live(tb.status, tb.left_at, tb.hold_expires_at, tb.payment_status, p_now)
     AND tb.table_pinned = false
     AND tb.seated_at IS NULL
     AND COALESCE(tb.is_outside_seating, false) = false
     -- Event table reservations (and the venue's own events) belong to the event, not to the floor plan.
     AND tb.event_id IS NULL
     AND tb.event_booking_id IS NULL
     AND COALESCE(tb.is_venue_event, false) = false
     AND COALESCE(tb.start_datetime,
                  (SELECT min(a.start_datetime) FROM public.booking_table_assignments a WHERE a.table_booking_id = tb.id))
         > p_now + make_interval(mins => c_protect_minutes)
     AND EXISTS (
           SELECT 1 FROM public.booking_table_assignments bta
            WHERE bta.table_booking_id = tb.id
              AND public.windows_overlap(bta.start_datetime, bta.end_datetime, p_start_at, p_end_at));

  -- Nothing movable: no plan, and no allocator call spent finding that out.
  IF cardinality(v_movable) = 0 THEN
    RETURN NULL;
  END IF;

  -- Pass 1 asks for the table sets the allocator offers with every movable booking out of the way. The
  -- allocator hides joined sets while any single table fits, so pass 2 asks again with every table that
  -- could seat the party alone marked occupied, which brings the joined sets back.
  FOR v_pass IN 1..2 LOOP
    IF v_pass = 2 THEN
      SELECT array_agg(t.id ORDER BY t.id)
        INTO v_big
        FROM public.tables t
       WHERE t.capacity >= p_party_size
         AND COALESCE(t.is_bookable, true);
      IF v_big IS NULL THEN
        EXIT;
      END IF;
      v_virtual := v_big;
    ELSE
      v_virtual := NULL;
    END IF;

    -- Fewest moves first, then the allocator's own rank.
    FOR v_target IN
      WITH cand AS (
        SELECT c.table_ids, c.table_names, c.rank
          FROM public.find_table_allocation_candidates_v2(
                 p_start_at, p_end_at, p_party_size, p_purpose, COALESCE(p_high_chair_count, 0),
                 COALESCE(p_requires_accessible_table, false), NULL, COALESCE(p_channel, 'online'), NULL,
                 p_overrides, p_now, v_movable, v_virtual) c
         WHERE c.rank IS NOT NULL
         ORDER BY c.rank
         LIMIT c_max_targets
      ), held AS (
        SELECT cand.table_ids, cand.table_names, cand.rank,
               ARRAY(SELECT DISTINCT a.table_booking_id
                       FROM public.booking_table_assignments a
                      WHERE a.table_id = ANY (cand.table_ids)
                        AND a.table_booking_id = ANY (v_movable)
                        AND public.windows_overlap(a.start_datetime, a.end_datetime, p_start_at, p_end_at)) AS blockers
          FROM cand
      )
      SELECT h.table_ids, h.table_names, h.rank, h.blockers
        FROM held h
       WHERE cardinality(h.blockers) BETWEEN 1 AND c_max_moves
       ORDER BY cardinality(h.blockers), h.rank
    LOOP
      -- A set tried in pass 1 is not searched again in pass 2.
      v_key := array_to_string(v_target.table_ids, ',');
      CONTINUE WHEN v_key = ANY (v_tried);
      v_tried := v_tried || v_key;

      -- The blocking bookings, largest party first: the hardest to place gets the first pick.
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'booking_id', tb.id,
               'party', tb.party_size,
               'purpose', COALESCE(tb.booking_purpose, 'food'),
               'high_chairs', COALESCE(tb.high_chair_count, 0),
               'accessible', COALESCE(tb.requires_accessible_table, false),
               'start', w.s,
               'end', w.e,
               'from_table_ids', to_jsonb(w.ids),
               'from_table_names', to_jsonb(public.table_names_in_order(w.ids)))
             ORDER BY tb.party_size DESC, tb.id), '[]'::jsonb)
        INTO v_members
        FROM public.table_bookings tb
        CROSS JOIN LATERAL (
          SELECT min(a.start_datetime) AS s, max(a.end_datetime) AS e,
                 array_agg(a.table_id ORDER BY a.table_id) AS ids
            FROM public.booking_table_assignments a
           WHERE a.table_booking_id = tb.id
        ) w
       WHERE tb.id = ANY (v_target.blockers);

      v_result := public.plan_table_repack_relocate(
        v_members, 1, v_target.table_ids, '[]'::jsonb, ARRAY[]::uuid[], p_now, c_search_budget);

      IF (v_result ->> 'ok')::boolean THEN
        RETURN jsonb_build_object(
          'table_ids', to_jsonb(v_target.table_ids),
          'table_names', to_jsonb(v_target.table_names),
          'moves', v_result -> 'moves');
      END IF;
    END LOOP;
  END LOOP;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.plan_table_repack(
  timestamptz, timestamptz, integer, text, integer, boolean, text,
  public.table_allocation_overrides, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plan_table_repack(
  timestamptz, timestamptz, integer, text, integer, boolean, text,
  public.table_allocation_overrides, timestamptz) TO service_role;

-- ---------------------------------------------------------------------------
-- Attributes and grants, proved before commit: SECURITY DEFINER, STABLE, search_path pinned, service_role only.
-- ---------------------------------------------------------------------------
DO $check$
DECLARE
  v_row record;
BEGIN
  FOR v_row IN
    SELECT p.proname, p.prosecdef, p.provolatile, p.proconfig, p.oid
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('plan_table_repack', 'plan_table_repack_relocate')
  LOOP
    IF NOT v_row.prosecdef OR v_row.provolatile <> 's' OR v_row.proconfig IS DISTINCT FROM ARRAY['search_path=public'] THEN
      RAISE EXCEPTION 'table_repack_planner_search: % lost its security settings', v_row.proname;
    END IF;
    IF has_function_privilege('anon', v_row.oid, 'EXECUTE') OR has_function_privilege('authenticated', v_row.oid, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_row.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'table_repack_planner_search: % is not service_role only', v_row.proname;
    END IF;
  END LOOP;
END;
$check$;

COMMIT;
