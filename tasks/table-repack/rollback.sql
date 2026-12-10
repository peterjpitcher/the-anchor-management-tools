-- Rollback for 20261210200218_table_repack_planner.sql and 20261210200405_table_repack_booking_paths.sql.
-- Restores create_table_booking_core_v06, check_table_availability_v06 and table_booking_settings_keys to
-- what production held on 10 December 2026 (md5(pg_get_functiondef) 1c2c635f3c2a742f04592818a21d8f03,
-- a324a23907f63ccfb35546d488e2cdb2), and find_table_allocation_candidates to what 20261210191234 left
-- (eed6f6f35c82c42b717645856211b7e4); drops find_table_allocation_candidates_v2 and plan_table_repack;
-- removes the table_repack_enabled setting. Bookings already moved stay where they are (they are valid
-- assignments); their audit rows stay.
--
-- Run it with table_repack_enabled switched off first if you can: it is not needed for safety.

BEGIN;

-- 1. The three patched functions, passage by passage in reverse. Each new passage must be there exactly once.
DO $unpatch$
DECLARE
  v_target record;
  v_oid oid;
  v_count integer;
  v_def text;
  v_hits integer;
BEGIN
  FOR v_target IN
    SELECT * FROM (VALUES
      (7, 'table_booking_settings_keys',
$old$    WHEN 'holds' THEN ARRAY['hold_release_lead_hours','table_holds_enabled']
$old$,
$new$    WHEN 'holds' THEN ARRAY['hold_release_lead_hours','table_holds_enabled','table_repack_enabled']
$new$),
      (6, 'check_table_availability_v06',
$old$        WHERE c.rank = 1
      ) THEN
        v_reason := 'no_table';
      END IF;
$old$,
$new$        WHERE c.rank = 1
      ) THEN
        -- No table as things stand: the slot stays open when moving other bookings would make room, as
        -- create_table_booking_core_v06 would (table_repack_enabled; NULL when off).
        IF public.plan_table_repack(
             v_start, v_end, p_party_size, p_purpose,
             COALESCE(p_high_chair_count, 0), COALESCE(p_requires_accessible_table, false),
             COALESCE(p_channel, 'online'), v_overrides, v_now) IS NULL THEN
          v_reason := 'no_table';
        END IF;
      END IF;
$new$),
      (5, 'create_table_booking_core_v06',
$old$    'booking_period_requires_preorder',
      CASE WHEN v_period_accepted THEN v_period.requires_preorder ELSE NULL END
  );
END;$old$,
$new$    'booking_period_requires_preorder',
      CASE WHEN v_period_accepted THEN v_period.requires_preorder ELSE NULL END
  ) || CASE
    -- Only when other bookings were moved to make room, so a booking that needed none answers as before.
    WHEN v_repack IS NOT NULL THEN jsonb_build_object('repacked_moves', v_repack -> 'moves')
    ELSE '{}'::jsonb
  END;
END;$new$),
      (4, 'create_table_booking_core_v06',
$old$  -- Audit any override actually used, with the actor the trusted route supplied.
$old$,
$new$  -- One audit row per booking moved to make room, on the moved booking, naming the booking that
  -- needed the room. No guest is told: guests are never given table names.
  IF v_repack IS NOT NULL THEN
    INSERT INTO public.audit_logs
      (user_id, operation_type, resource_type, resource_id, operation_status, old_values, new_values, additional_info)
    SELECT NULL, 'system_table_move', 'table_booking', m.value ->> 'booking_id', 'success',
           jsonb_build_object('table_ids', m.value -> 'from_table_ids', 'table_names', m.value -> 'from_table_names'),
           jsonb_build_object('table_ids', m.value -> 'to_table_ids', 'table_names', m.value -> 'to_table_names'),
           jsonb_build_object('made_room_for_booking_id', v_table_booking_id,
                              'start', m.value -> 'start', 'end', m.value -> 'end',
                              'requested_by', p_actor_id, 'channel', p_channel)
      FROM jsonb_array_elements(v_repack -> 'moves') AS m(value);
  END IF;

  -- Audit any override actually used, with the actor the trusted route supplied.
$new$),
      (3, 'create_table_booking_core_v06',
$old$  v_deposit_amount := ROUND(COALESCE((v_deposit ->> 'amount')::numeric, 0), 2);
$old$,
$new$  v_deposit_amount := ROUND(COALESCE((v_deposit ->> 'amount')::numeric, 0), 2);

  -- Making room: write the planned moves now. Every check that can still refuse this booking has
  -- passed, so a refusal never leaves a move behind. They run in their own sub-transaction: if any
  -- move cannot be made (a booking changed, seated or pinned since the plan was made, a table taken, a
  -- trigger refusing a row) none of them is kept and the booking answers no_table, as it did before.
  -- Same writes as move_table_booking_assignments_v05, which is not called: that is the staff move, and
  -- a staff move pins the booking. A system move never pins.
  IF v_repack IS NOT NULL THEN
    BEGIN
      FOR v_move IN
        SELECT m.value FROM jsonb_array_elements(v_repack -> 'moves') WITH ORDINALITY AS m(value, n) ORDER BY m.n
      LOOP
        -- Lock the booking and check it is still as planned.
        PERFORM 1
          FROM public.table_bookings tb
         WHERE tb.id = (v_move ->> 'booking_id')::uuid
           AND tb.table_pinned = false
           AND tb.seated_at IS NULL
           AND public.is_booking_live(tb.status, tb.left_at, tb.hold_expires_at, tb.payment_status, v_now)
           AND (SELECT array_agg(a.table_id ORDER BY a.table_id)
                  FROM public.booking_table_assignments a
                 WHERE a.table_booking_id = tb.id)
               = ARRAY(SELECT x.value::uuid FROM jsonb_array_elements_text(v_move -> 'from_table_ids') AS x(value) ORDER BY x.value::uuid)
           FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'table_repack_stale_plan' USING ERRCODE = '23P01';
        END IF;

        v_move_to := ARRAY(SELECT x.value::uuid FROM jsonb_array_elements_text(v_move -> 'to_table_ids') AS x(value));

        DELETE FROM public.booking_table_assignments
         WHERE table_booking_id = (v_move ->> 'booking_id')::uuid
           AND NOT (table_id = ANY (v_move_to));

        INSERT INTO public.booking_table_assignments (
          table_booking_id, table_id, start_datetime, end_datetime, created_at
        )
        SELECT (v_move ->> 'booking_id')::uuid, target.table_id,
               (v_move ->> 'start')::timestamptz, (v_move ->> 'end')::timestamptz, v_now
          FROM unnest(v_move_to) AS target(table_id)
         WHERE NOT EXISTS (
                 SELECT 1 FROM public.booking_table_assignments a
                  WHERE a.table_booking_id = (v_move ->> 'booking_id')::uuid
                    AND a.table_id = target.table_id);
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'create_table_booking_core_v06: repack moves failed (% %), booking refused as no_table', SQLSTATE, SQLERRM;
      RETURN jsonb_build_object('state', 'blocked', 'reason', 'no_table');
    END;
  END IF;
$new$),
      (2, 'create_table_booking_core_v06',
$old$    IF v_selected_table_ids IS NULL OR cardinality(v_selected_table_ids) = 0 THEN
      RETURN jsonb_build_object('state', 'blocked', 'reason', 'no_table');
    END IF;
$old$,
$new$    IF v_selected_table_ids IS NULL OR cardinality(v_selected_table_ids) = 0 THEN
      -- No table as things stand. With table_repack_enabled on, plan_table_repack may find a set of
      -- moves of other bookings that leaves room (owner decision, 10 December 2026). It writes nothing:
      -- the moves are applied further down, once nothing can refuse this booking any more.
      v_repack := public.plan_table_repack(
        v_booking_start, v_occupancy_end, p_party_size, v_purpose,
        COALESCE(p_high_chair_count, 0), COALESCE(p_requires_accessible_table, false),
        COALESCE(p_channel, 'online'), p_overrides, v_now);

      IF v_repack IS NULL THEN
        RETURN jsonb_build_object('state', 'blocked', 'reason', 'no_table');
      END IF;

      v_selected_table_ids := ARRAY(
        SELECT x.value::uuid FROM jsonb_array_elements_text(v_repack -> 'table_ids') WITH ORDINALITY AS x(value, n) ORDER BY x.n);
      v_selected_table_names := ARRAY(
        SELECT x.value FROM jsonb_array_elements_text(v_repack -> 'table_names') WITH ORDINALITY AS x(value, n) ORDER BY x.n);
    END IF;
$new$),
      (1, 'create_table_booking_core_v06',
$old$  v_deposit_refund_policy text;
BEGIN
$old$,
$new$  v_deposit_refund_policy text;
  -- Making room (table_repack_enabled): the plan that seats this booking by moving others, if any.
  v_repack jsonb;
  v_move jsonb;
  v_move_to uuid[];
BEGIN
$new$)
    ) AS t(step, proname, old_text, new_text)
    ORDER BY step DESC
  LOOP
    SELECT count(*), min(p.oid) INTO v_count, v_oid
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = v_target.proname;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'table_repack rollback: expected one %, found %', v_target.proname, v_count;
    END IF;

    v_def := pg_get_functiondef(v_oid);
    v_hits := (length(v_def) - length(replace(v_def, v_target.new_text, ''))) / length(v_target.new_text);
    IF v_hits = 0 THEN
      RAISE NOTICE 'table_repack rollback: % step % not applied, skipped', v_target.proname, v_target.step;
      CONTINUE;
    END IF;
    IF v_hits <> 1 THEN
      RAISE EXCEPTION 'table_repack rollback: % step % found % passages, expected 1', v_target.proname, v_target.step, v_hits;
    END IF;
    EXECUTE replace(v_def, v_target.new_text, v_target.old_text);
  END LOOP;
END
$unpatch$;

REVOKE ALL ON FUNCTION public.create_table_booking_core_v06(
  uuid, date, time without time zone, integer, text, text, boolean, text, boolean, boolean,
  boolean, integer, boolean, boolean, text, boolean, integer,
  public.table_allocation_overrides, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_table_booking_core_v06(
  uuid, date, time without time zone, integer, text, text, boolean, text, boolean, boolean,
  boolean, integer, boolean, boolean, text, boolean, integer,
  public.table_allocation_overrides, uuid, uuid, boolean) TO service_role;
REVOKE ALL ON FUNCTION public.check_table_availability_v06(
  date, integer, text, boolean, boolean, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_table_availability_v06(
  date, integer, text, boolean, boolean, integer, text) TO service_role;
REVOKE ALL ON FUNCTION public.table_booking_settings_keys(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.table_booking_settings_keys(text) TO service_role;

-- 2a. The relocation helper added by 20261210202620_table_repack_planner_search.sql, if it is there.
DROP FUNCTION IF EXISTS public.plan_table_repack_relocate(
  jsonb, integer, uuid[], jsonb, uuid[], timestamptz, integer);

-- 2. Nothing calls the planner any more: drop it, then put the allocator's own body back and drop v2.
DROP FUNCTION IF EXISTS public.plan_table_repack(
  timestamptz, timestamptz, integer, text, integer, boolean, text,
  public.table_allocation_overrides, timestamptz);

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
        WHEN EXISTS (
              SELECT 1
              FROM public.booking_table_assignments bta
              JOIN public.table_bookings tb ON tb.id = bta.table_booking_id
              WHERE bta.table_id = t.id
                AND (p_exclude_booking IS NULL OR tb.id <> p_exclude_booking)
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

REVOKE ALL ON FUNCTION public.find_table_allocation_candidates(
  timestamptz, timestamptz, integer, text, integer, boolean, uuid[], text, uuid,
  public.table_allocation_overrides, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_table_allocation_candidates(
  timestamptz, timestamptz, integer, text, integer, boolean, uuid[], text, uuid,
  public.table_allocation_overrides, timestamptz) TO service_role;

DROP FUNCTION IF EXISTS public.find_table_allocation_candidates_v2(
  timestamptz, timestamptz, integer, text, integer, boolean, uuid[], text, uuid,
  public.table_allocation_overrides, timestamptz, uuid[], uuid[]);

-- 3. The setting.
DELETE FROM public.system_settings WHERE key = 'table_repack_enabled';

COMMIT;
