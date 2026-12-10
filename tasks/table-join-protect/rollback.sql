-- Rollback for 20261210185449_table_join_protect.sql. Restores find_table_allocation_candidates exactly as
-- 20260801000700_allocation_candidates.sql defined it (md5(pg_get_functiondef) 9c3fdc510989515e14c6fe7317bd8d03).

BEGIN;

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
          v.capacity ASC, v.priority ASC, v.number_sort ASC
      )::integer AS rnk
    FROM valid_for_single v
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

COMMIT;
