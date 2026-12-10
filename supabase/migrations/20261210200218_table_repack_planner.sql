-- Table repack, step 1 of 2: the planner. Part B of tasks/spec-2026-12-10-table-repack.md (owner decision,
-- 10 December 2026). Nothing calls the planner yet: step 2 (20261210193100_table_repack_booking_paths.sql)
-- wires it into the booking and the availability functions, and the whole feature ships OFF.
--
-- What this adds:
--   * find_table_allocation_candidates_v2: the body of find_table_allocation_candidates (as 20261210191234
--     left it) with two more optional arguments. p_ignore_booking_ids makes the occupancy check skip those
--     bookings (they are about to move), p_virtual_occupied_table_ids treats those tables as occupied
--     (a table a move has already been promised to).
--   * find_table_allocation_candidates becomes a thin wrapper over v2 with both arguments NULL, so every
--     existing caller is unchanged. Same signature, same grants, same rows (proved by the harness).
--   * plan_table_repack: pure (no writes) and STABLE. When a new booking finds no table it works out which
--     other bookings can move, and where, so the new booking is seated. Returns NULL when the setting
--     table_repack_enabled is off, or no valid set of moves exists.
--   * the setting table_repack_enabled, seeded false.
--
-- A booking may be moved only when it is live, overlaps the new booking's window, is not pinned, not seated,
-- not outside seating, not tied to an event, and starts more than 60 minutes after now. Every move has to pass
-- the same rules as a new booking (joins, capacity, minimum party, step-free and standard height, high chairs,
-- private hire and maintenance blocks, walk-in holds), keeps its own start and end, and at most three bookings
-- move for one new booking. Fewest moves wins, then the new booking's best-ranked table set.
--
-- Live definition this was written against (md5(pg_get_functiondef), production, 10 December 2026):
--   find_table_allocation_candidates   eed6f6f35c82c42b717645856211b7e4
--
-- Rollback: tasks/table-repack/rollback.sql. Harness: scripts/testing/table-repack-postgres.py.

BEGIN;

-- ---------------------------------------------------------------------------
-- Drift guard. Refuse to run if the live definition is not the one this was written against.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_md5      text;
  v_expected text := 'eed6f6f35c82c42b717645856211b7e4';
BEGIN
  SELECT md5(pg_get_functiondef(p.oid)) INTO v_md5
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'find_table_allocation_candidates';

  IF v_md5 IS NULL THEN
    RAISE EXCEPTION 'find_table_allocation_candidates is absent; nothing to wrap.';
  ELSIF v_md5 <> v_expected THEN
    RAISE EXCEPTION USING
      MESSAGE = 'find_table_allocation_candidates has changed since this migration was written.',
      DETAIL  = format('Expected %s, found %s.', v_expected, v_md5),
      HINT    = 'Re-derive this migration from the current live definition before applying it.';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND p.proname IN ('find_table_allocation_candidates_v2', 'plan_table_repack')) THEN
    RAISE EXCEPTION 'find_table_allocation_candidates_v2 or plan_table_repack already exists; this migration has run.';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- v2: the allocator, with two optional arguments. The body is the live one with three changes, each
-- marked: the two new parameters, the virtual-occupancy test, the ignored-bookings test.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.find_table_allocation_candidates_v2(
  p_start_at                  timestamptz,
  p_end_at                    timestamptz,
  p_party_size                integer,
  p_purpose                   text    DEFAULT 'food',
  p_high_chair_count          integer DEFAULT 0,
  p_requires_accessible_table boolean DEFAULT false,
  p_preferred_table_ids       uuid[]  DEFAULT NULL,
  p_channel                   text    DEFAULT 'online',
  p_exclude_booking           uuid    DEFAULT NULL,
  p_overrides                 public.table_allocation_overrides DEFAULT NULL,
  p_now                       timestamptz DEFAULT now(),
  p_ignore_booking_ids        uuid[]  DEFAULT NULL,
  p_virtual_occupied_table_ids uuid[] DEFAULT NULL
)
RETURNS TABLE (
  table_ids        uuid[],
  table_names      text[],
  total_capacity   integer,
  table_count      integer,
  worst_priority   integer,
  rank             integer,
  reason_code      text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
DECLARE
  v_release_lead   integer;
  v_ignore_min     boolean := COALESCE((p_overrides).ignore_minimum, false);
  v_ignore_hold    boolean := COALESCE((p_overrides).ignore_hold, false);
  v_allow_unjoined boolean := COALESCE((p_overrides).allow_unjoined, false);
  v_ignore_access  boolean := COALESCE((p_overrides).ignore_accessibility, false);
  v_minimums_live  boolean;
BEGIN
  -- Guarded read (review finding F1). This used to be an unguarded
  -- (value ->> 'value')::integer, so a manager saving 24.5 took every booking in
  -- the pub down until the row was repaired by hand. A malformed value now falls
  -- back to the coded default and warns.
  v_release_lead := public.get_setting_int('hold_release_lead_hours', 24);

  -- Minimum party sizes are an online-only lever, and they lapse close to the sitting for exactly the
  -- reason a hard minimum is dangerous: it is Wednesday evening, every four-top has gone, three
  -- six-tops are empty, and a couple should not be turned away to protect a large party who is not
  -- coming.
  v_minimums_live := (p_channel = 'online')
                     AND NOT v_ignore_min
                     AND p_now < (p_start_at - make_interval(hours => GREATEST(0, v_release_lead)));

  RETURN QUERY
  WITH scored AS (
    SELECT
      t.id,
      COALESCE(t.name, t.table_number) AS name,
      t.capacity,
      CASE WHEN p_purpose = 'drinks' THEN t.bar_priority ELSE t.priority END AS priority,
      t.min_party_size,
      COALESCE(NULLIF(regexp_replace(t.table_number, '\D', '', 'g'), '')::integer, 9999) AS number_sort,
      -- HARD failures. A table failing any of these is unusable, alone or in a join.
      CASE
        WHEN COALESCE(t.is_bookable, true) = false
          THEN 'table_not_bookable'
        WHEN p_requires_accessible_table AND NOT v_ignore_access
             AND (t.step_free = false OR t.standard_height = false)
          THEN 'not_accessible'
        WHEN COALESCE(p_high_chair_count, 0) > 0 AND t.high_chair_capable = false
          THEN 'no_high_chair_here'
        -- A table this plan has already promised to a booking that is being moved (or to the new
        -- booking itself) is occupied for the window being asked about, though no row says so yet.
        WHEN p_virtual_occupied_table_ids IS NOT NULL AND t.id = ANY (p_virtual_occupied_table_ids)
          THEN 'table_occupied'
        WHEN EXISTS (
              SELECT 1
              FROM public.booking_table_assignments bta
              JOIN public.table_bookings tb ON tb.id = bta.table_booking_id
              WHERE bta.table_id = t.id
                AND (p_exclude_booking IS NULL OR tb.id <> p_exclude_booking)
                AND (p_ignore_booking_ids IS NULL OR tb.id <> ALL (p_ignore_booking_ids))
                AND public.is_booking_live(tb.status, tb.left_at, tb.hold_expires_at, tb.payment_status, p_now)
                AND public.windows_overlap(bta.start_datetime, bta.end_datetime, p_start_at, p_end_at)
             )
          THEN 'table_occupied'
        -- Review finding F7: a communal row whose parent event booking is cancelled, or whose
        -- payment hold has expired, is not live. Joining to `bookings` stops a dead event
        -- holding a table hostage.
        WHEN EXISTS (
              SELECT 1
              FROM public.event_communal_seat_allocations eca
              JOIN public.bookings b ON b.id = eca.event_booking_id
              WHERE eca.table_id = t.id
                AND public.is_active_event_booking_for_capacity_v01(b.status, b.hold_expires_at)
                AND public.windows_overlap(eca.start_datetime, eca.end_datetime, p_start_at, p_end_at)
             )
          THEN 'table_communal'
        -- The check that went missing on 9 May 2026.
        WHEN public.is_table_blocked_by_private_booking_v05(t.id, p_start_at, p_end_at, NULL)
          THEN 'table_private_block'
        -- Maintenance bites on every channel. Checked with the full window (F2).
        WHEN public.table_is_held(t.id, p_start_at, p_end_at, 'staff', v_release_lead, true, p_now)
          THEN 'table_blocked'
        ELSE NULL
      END AS hard_reason
    FROM public.tables t
  ),
  -- Review finding F4: a walk-in hold withholds a table from ONLINE SINGLE-TABLE sale.
  -- It must NOT remove the table from joined combinations, or holding Low 4a pushes every
  -- online party of seven into the Dining Room, undoing the fix this release exists for.
  -- So eligibility splits in two. Maintenance stays in `hard_reason` and is excluded from both.
  usable AS (
    SELECT sc.*,
           public.table_is_held(sc.id, p_start_at, p_end_at, p_channel, v_release_lead, v_ignore_hold, p_now)
             AS walk_in_held
    FROM scored sc
    WHERE sc.hard_reason IS NULL
  ),
  valid_for_single AS (
    SELECT * FROM usable u
    WHERE NOT u.walk_in_held
      AND u.capacity >= p_party_size
      AND NOT (v_minimums_live AND p_party_size < u.min_party_size)
  ),
  valid_for_combination AS (
    SELECT * FROM usable    -- held tables ARE allowed here
  ),
  singles AS (
    SELECT
      ARRAY[v.id] AS ids, v.capacity AS cap, 1 AS cnt, v.priority AS worst_prio,
      ROW_NUMBER() OVER (
        ORDER BY
          CASE WHEN p_preferred_table_ids IS NOT NULL
                AND cardinality(p_preferred_table_ids) = 1
                AND v.id = ANY (p_preferred_table_ids) THEN 0 ELSE 1 END,
          -- Owner decision, 10 December 2026 (tasks/spec-2026-12-10-table-repack.md, Part A): a
          -- stand-alone table with at most two spare seats takes the place in the queue of the
          -- joinable tables (in table_join_links, either column) in its own area, so a party of
          -- four takes High 4 or a bay and leaves Low 4a + 4b free to join for seven or eight.
          -- It is lifted to the best (capacity, priority) of those joinable tables, and the joinable
          -- ones rank after it on a tie. Other areas, and areas with no joinable table (the Dining
          -- Room has no stand-alone one), keep their own order, so drinks do not spill out of the bar.
          COALESCE(jm.cap, v.capacity) ASC, COALESCE(jm.prio, v.priority) ASC,
          pen.penalty ASC,
          v.capacity ASC, v.priority ASC, v.number_sort ASC
      )::integer AS rnk
    FROM valid_for_single v
    CROSS JOIN LATERAL (
      SELECT NOT EXISTS (SELECT 1 FROM public.table_join_links l WHERE v.id IN (l.table_id, l.join_table_id))
             AND v.capacity <= p_party_size + 2 AS qualifying,
             EXISTS (SELECT 1 FROM public.table_join_links l WHERE v.id IN (l.table_id, l.join_table_id)) AS joinable
    ) q
    LEFT JOIN LATERAL (
      SELECT j.capacity AS cap, j.priority AS prio
        FROM valid_for_single j
        JOIN public.tables tj ON tj.id = j.id
        JOIN public.tables tv ON tv.id = v.id
       WHERE q.qualifying
         AND tj.area = tv.area
         AND EXISTS (SELECT 1 FROM public.table_join_links l WHERE j.id IN (l.table_id, l.join_table_id))
         AND (j.capacity, j.priority) < (v.capacity, v.priority)
       ORDER BY j.capacity, j.priority
       LIMIT 1
    ) jm ON true
    CROSS JOIN LATERAL (
      SELECT CASE WHEN q.joinable AND EXISTS (
               SELECT 1
                 FROM valid_for_single s
                 JOIN public.tables ts ON ts.id = s.id
                 JOIN public.tables tv ON tv.id = v.id
                WHERE ts.area = tv.area
                  AND s.capacity <= p_party_size + 2
                  AND NOT EXISTS (SELECT 1 FROM public.table_join_links l WHERE s.id IN (l.table_id, l.join_table_id)))
             THEN 1 ELSE 0 END AS penalty
    ) pen
  ),
  -- Review finding F6: enumerate subsets completely, then test connectivity, rather than
  -- pruning growth by adjacency (which could never build a valid A-C-B run).
  -- Review finding F5: no hard eight-table cap. The bound is the number of usable tables,
  -- so a staff party of 40 across nine free tables is reachable.
  combos AS (
    WITH RECURSIVE walk AS (
      SELECT ARRAY[v.id] AS ids, v.capacity AS cap, 1 AS cnt, v.priority AS worst_prio, v.id AS last_id
      FROM valid_for_combination v
      UNION ALL
      SELECT w.ids || v.id, w.cap + v.capacity, w.cnt + 1,
             GREATEST(w.worst_prio, v.priority), v.id
      FROM walk w
      JOIN valid_for_combination v ON v.id > w.last_id   -- ascending uuid: each subset once
      WHERE w.cnt < (SELECT count(*) FROM valid_for_combination)
    )
    SELECT
      w.ids, w.cap, w.cnt, w.worst_prio,
      ROW_NUMBER() OVER (
        ORDER BY
          -- An exactly-matching staff selection wins outright (F10).
          CASE WHEN p_preferred_table_ids IS NOT NULL
                AND w.ids @> p_preferred_table_ids
                AND w.ids <@ p_preferred_table_ids THEN 0 ELSE 1 END,
          w.cnt ASC,          -- fewest tables
          w.cap ASC,          -- then waste the fewest seats
          w.worst_prio ASC,   -- then the house order: Low 4a+4b beats Dining Room 4a+4b at 7 and 8
          w.ids ASC           -- deterministic
      )::integer AS rnk
    FROM walk w
    WHERE w.cnt >= 2
      AND w.cap >= p_party_size
      AND (v_allow_unjoined OR public.tables_are_connected(w.ids))
  )
  SELECT s.ids, public.table_names_in_order(s.ids), s.cap, s.cnt, s.worst_prio, s.rnk, NULL::text
    FROM singles s
  UNION ALL
  SELECT c.ids, public.table_names_in_order(c.ids), c.cap, c.cnt, c.worst_prio,
         c.rnk + (SELECT COUNT(*) FROM singles)::integer, NULL::text
    FROM combos c
   WHERE NOT EXISTS (SELECT 1 FROM singles)
  UNION ALL
  -- Rejected tables, with the reason, so availability and the staff screens can explain
  -- themselves. Review finding F14: capacity and minimum-party rejections are reported for
  -- SINGLE-table suitability, having been excluded from the hard filters so that a small
  -- table is still usable inside a join.
  SELECT ARRAY[sc.id], ARRAY[sc.name], sc.capacity, 1, sc.priority, NULL::integer,
         COALESCE(
           sc.hard_reason,
           CASE
             WHEN sc.capacity < p_party_size THEN 'too_large_for_table'
             WHEN v_minimums_live AND p_party_size < sc.min_party_size THEN 'below_table_minimum'
             WHEN public.table_is_held(sc.id, p_start_at, p_end_at, p_channel, v_release_lead, v_ignore_hold, p_now)
               THEN 'table_held'
           END)
    FROM scored sc
   WHERE sc.hard_reason IS NOT NULL
      OR sc.capacity < p_party_size
      OR (v_minimums_live AND p_party_size < sc.min_party_size)
      OR public.table_is_held(sc.id, p_start_at, p_end_at, p_channel, v_release_lead, v_ignore_hold, p_now);
END;
$$;

REVOKE ALL ON FUNCTION public.find_table_allocation_candidates_v2(
  timestamptz, timestamptz, integer, text, integer, boolean, uuid[], text, uuid,
  public.table_allocation_overrides, timestamptz, uuid[], uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_table_allocation_candidates_v2(
  timestamptz, timestamptz, integer, text, integer, boolean, uuid[], text, uuid,
  public.table_allocation_overrides, timestamptz, uuid[], uuid[]) TO service_role;

-- ---------------------------------------------------------------------------
-- The old entry point, now a wrapper. Same arguments, same result columns, same attributes and grants.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.find_table_allocation_candidates(
  p_start_at                  timestamptz,
  p_end_at                    timestamptz,
  p_party_size                integer,
  p_purpose                   text    DEFAULT 'food',
  p_high_chair_count          integer DEFAULT 0,
  p_requires_accessible_table boolean DEFAULT false,
  p_preferred_table_ids       uuid[]  DEFAULT NULL,
  p_channel                   text    DEFAULT 'online',
  p_exclude_booking           uuid    DEFAULT NULL,
  p_overrides                 public.table_allocation_overrides DEFAULT NULL,
  p_now                       timestamptz DEFAULT now()
)
RETURNS TABLE (
  table_ids        uuid[],
  table_names      text[],
  total_capacity   integer,
  table_count      integer,
  worst_priority   integer,
  rank             integer,
  reason_code      text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  SELECT v.table_ids, v.table_names, v.total_capacity, v.table_count, v.worst_priority, v.rank, v.reason_code
    FROM public.find_table_allocation_candidates_v2(
           p_start_at, p_end_at, p_party_size, p_purpose, p_high_chair_count, p_requires_accessible_table,
           p_preferred_table_ids, p_channel, p_exclude_booking, p_overrides, p_now, NULL, NULL) v;
$$;

REVOKE ALL ON FUNCTION public.find_table_allocation_candidates(
  timestamptz, timestamptz, integer, text, integer, boolean, uuid[], text, uuid,
  public.table_allocation_overrides, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_table_allocation_candidates(
  timestamptz, timestamptz, integer, text, integer, boolean, uuid[], text, uuid,
  public.table_allocation_overrides, timestamptz) TO service_role;

-- ---------------------------------------------------------------------------
-- The planner. Pure: it reads, it never writes.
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

COMMENT ON FUNCTION public.plan_table_repack(timestamptz, timestamptz, integer, text, integer, boolean, text,
  public.table_allocation_overrides, timestamptz) IS
  'Pure planner: the table set and the moves of other bookings that would seat a new booking that found no table, or NULL (setting table_repack_enabled off, or no valid set of moves). Never writes.';

REVOKE ALL ON FUNCTION public.plan_table_repack(
  timestamptz, timestamptz, integer, text, integer, boolean, text,
  public.table_allocation_overrides, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plan_table_repack(
  timestamptz, timestamptz, integer, text, integer, boolean, text,
  public.table_allocation_overrides, timestamptz) TO service_role;

-- ---------------------------------------------------------------------------
-- The setting. Ships OFF; the Settings page shows it under Holds once step 2 is in.
-- ---------------------------------------------------------------------------
INSERT INTO public.system_settings (key, value, description)
VALUES ('table_repack_enabled', '{"value": false}'::jsonb,
        'When a new table booking finds no table, move other bookings to make room, if a valid set of moves exists. Never moves a booking that is pinned, seated, outside, tied to an event, or due within the hour.')
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Attributes and grants, proved before commit: SECURITY DEFINER, search_path pinned, service_role only.
-- ---------------------------------------------------------------------------
DO $check$
DECLARE
  v_row record;
BEGIN
  FOR v_row IN
    SELECT p.proname, p.prosecdef, p.proconfig, p.oid
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('find_table_allocation_candidates', 'find_table_allocation_candidates_v2', 'plan_table_repack')
  LOOP
    IF NOT v_row.prosecdef OR v_row.proconfig IS DISTINCT FROM ARRAY['search_path=public'] THEN
      RAISE EXCEPTION 'table_repack: % lost its security settings', v_row.proname;
    END IF;
    IF has_function_privilege('anon', v_row.oid, 'EXECUTE') OR has_function_privilege('authenticated', v_row.oid, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_row.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'table_repack: % is not service_role only', v_row.proname;
    END IF;
  END LOOP;
END;
$check$;

COMMIT;
