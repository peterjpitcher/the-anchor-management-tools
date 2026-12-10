-- Rollback for 20261210202620_table_repack_planner_search.sql. Puts plan_table_repack back to the body of
-- 20261210200218_table_repack_planner.sql (md5(pg_get_functiondef) 7e76c68fad70cebff8a79722c476bde5) and removes
-- the relocation helper. Nothing else changes: the setting, the allocator and the booking functions stay as they are.

BEGIN;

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
  -- Table sets for the new booking that are tried, best rank first.
  c_max_targets     constant integer := 10;

  v_movable   uuid[];
  v_target    record;
  v_member    record;
  v_moves     jsonb;
  v_placed    jsonb;
  v_ignore    uuid[];
  v_virtual   uuid[];
  v_new_ids   uuid[];
  v_new_names text[];
  v_failed    boolean;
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

  -- Table sets the new booking would fit if every movable booking were out of the way, then the
  -- bookings each one would need moved. Fewest moves first, then the allocator's own rank.
  FOR v_target IN
    WITH cand AS (
      SELECT c.table_ids, c.table_names, c.rank
        FROM public.find_table_allocation_candidates_v2(
               p_start_at, p_end_at, p_party_size, p_purpose, COALESCE(p_high_chair_count, 0),
               COALESCE(p_requires_accessible_table, false), NULL, COALESCE(p_channel, 'online'), NULL,
               p_overrides, p_now, v_movable, NULL) c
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
    v_moves  := '[]'::jsonb;
    v_placed := '[]'::jsonb;
    v_ignore := ARRAY[]::uuid[];
    v_failed := false;

    -- Largest party first: the hardest to place gets the pick of the free tables.
    FOR v_member IN
      SELECT tb.id, tb.party_size, tb.booking_purpose, tb.high_chair_count, tb.requires_accessible_table,
             w.s, w.e, w.ids
        FROM public.table_bookings tb
        CROSS JOIN LATERAL (
          SELECT min(a.start_datetime) AS s, max(a.end_datetime) AS e,
                 array_agg(a.table_id ORDER BY a.table_id) AS ids
            FROM public.booking_table_assignments a
           WHERE a.table_booking_id = tb.id
        ) w
       WHERE tb.id = ANY (v_target.blockers)
       ORDER BY tb.party_size DESC, tb.id
    LOOP
      -- The new booking's tables, plus the tables already promised to members placed before this one
      -- whose windows overlap this one's.
      SELECT COALESCE(array_agg(DISTINCT t.id::uuid), ARRAY[]::uuid[])
        INTO v_virtual
        FROM jsonb_array_elements(v_placed) pl
        CROSS JOIN LATERAL jsonb_array_elements_text(pl -> 'to_table_ids') AS t(id)
       WHERE public.windows_overlap((pl ->> 'start')::timestamptz, (pl ->> 'end')::timestamptz, v_member.s, v_member.e);
      v_virtual := v_virtual || v_target.table_ids;

      v_new_ids := NULL;
      v_new_names := NULL;
      SELECT c.table_ids, c.table_names
        INTO v_new_ids, v_new_names
        FROM public.find_table_allocation_candidates_v2(
               v_member.s, v_member.e, v_member.party_size, COALESCE(v_member.booking_purpose, 'food'),
               COALESCE(v_member.high_chair_count, 0), COALESCE(v_member.requires_accessible_table, false),
               NULL, 'online', v_member.id, NULL, p_now, v_ignore, v_virtual) c
       WHERE c.rank = 1;

      IF v_new_ids IS NULL OR cardinality(v_new_ids) = 0 THEN
        v_failed := true;
        EXIT;
      END IF;

      v_moves := v_moves || jsonb_build_object(
        'booking_id', v_member.id,
        'from_table_ids', to_jsonb(v_member.ids),
        'from_table_names', to_jsonb(public.table_names_in_order(v_member.ids)),
        'to_table_ids', to_jsonb(v_new_ids),
        'to_table_names', to_jsonb(v_new_names),
        'start', v_member.s,
        'end', v_member.e);
      v_placed := v_placed || jsonb_build_object(
        'to_table_ids', to_jsonb(v_new_ids), 'start', v_member.s, 'end', v_member.e);
      v_ignore := v_ignore || v_member.id;
    END LOOP;

    IF NOT v_failed THEN
      RETURN jsonb_build_object(
        'table_ids', to_jsonb(v_target.table_ids),
        'table_names', to_jsonb(v_target.table_names),
        'moves', v_moves);
    END IF;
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

DROP FUNCTION IF EXISTS public.plan_table_repack_relocate(
  jsonb, integer, uuid[], jsonb, uuid[], timestamptz, integer);

COMMIT;
