#!/usr/bin/env python3
"""Backtest: replay real table bookings against the new allocation rules, in a throwaway local Postgres.

Usage:  python3 scripts/testing/table-repack-backtest.py <data-folder> [--today YYYY-MM-DD]

The data folder holds JSON exported read-only from production (never committed, never customer data):
tables.json, table_join_links.json, table_holds.json, table_bookings.json, booking_table_assignments.json,
system_settings.json. Only structural columns are used (see the column lists in load_data).

Three scenarios replay the same event stream, each in its own database cloned from one base:
  A  the old ranking (20260801000700_allocation_candidates.sql, md5 9c3fdc510989515e14c6fe7317bd8d03), no repack
  B  the R1 ranking (20261210191234_table_join_protect.sql), no repack
  C  R1 ranking plus the repack planner (20261210200218 and its search, 20261210202620), table_repack_enabled on

The functions are production's own bodies, loaded from the migrations the way table-repack-postgres.py loads
them (its SETUP and file constants are imported, not copied). Stubbed, and the report says so:
  * is_table_blocked_by_private_booking_v05 is false (no private hire blocks)
  * event communal seat allocations are empty (events block tables only through their own real assignments,
    replayed as fixed occupancy)
  * kitchen pacing, service windows and cut-offs are not replayed: this is about tables only.

Event stream. Each indoor, non-event booking arrives at created_at (p_now = created_at; channel staff for source
walk-in, admin or phone, else online) and, if cancelled_at is set, is cancelled at cancelled_at. Its window is its
real assignment window (booking start plus turn time and turnaround gap if it had none). no_show and completed
bookings stay live through their window, and left_at is ignored (the brief asks for this: they occupied the
table). seated_at only becomes visible once the stream passes it. Event and pinned bookings that had real
assignments are replayed as 'fixed' occupancy on their real tables and are never counted as refusals.
Per arrival: take rank 1; if none and the scenario repacks, ask plan_table_repack and apply its moves exactly as
create_table_booking_core_v06 does (stale-plan lock check, delete not in target, insert missing); if still none,
count 'would refuse' and seat the booking on its real historical tables anyway ('forced', trigger bypassed
only if the real trigger refuses it), so the replay carries on as reality did.

Safety checks run after every arrival in every scenario (scenario C is the gate): no double booking between
allocator, repack and moved placements; every multi-table placement connected through table_join_links;
capacity >= party; accessibility respected; table bookable. Rules on every move are evaluated from booking rows
read before the move: not pinned, not seated, not outside, not event, not within 60 minutes of the move,
live, window unchanged, at most 3 moves, nobody moved twice for one booking. The checker is proved able to fail
first: four faults are injected into a rolled-back transaction and all four must be flagged.

Capacity probe. For each date with a booking, at p_now 09:00 London on that date, using the state at that moment,
each half hour 12:00 to 20:30 London: could a food party of 7, 8, 10 and 12 get a table (window = turn time,
Sunday uplift and turnaround gap)? In C a slot is open when rank 1 exists or the planner has a plan.
"""
import argparse
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
from collections import Counter, defaultdict
from datetime import date, datetime, time as dtime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('repack_harness', ROOT / 'scripts/testing/table-repack-postgres.py')
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)

LONDON = ZoneInfo('Europe/London')
OLD_ALLOCATOR_MD5 = '9c3fdc510989515e14c6fe7317bd8d03'
R1_ALLOCATOR_MD5 = h.LIVE_MD5['find_table_allocation_candidates']  # eed6f6..., the body 20261210200218 wraps
SIZES = (7, 8, 10, 12)
SLOTS = [f'{hh:02d}:{mm:02d}' for hh in range(12, 21) for mm in (0, 30) if (hh, mm) <= (20, 30)]
SIX_DEC = '2026-12-06'
STAFF_SOURCES = {'walk-in', 'walkin', 'admin', 'phone'}
SETTING_PREFIXES = ('turn_time', 'turnaround', 'table_', 'hold_', 'kitchen_pacing', 'drinks_', 'outside_')
SETTING_KEYS = {'accessibility_filter_enabled', 'high_chair_inventory'}

# The replay layer: bookkeeping tables and the functions the stream calls. Everything the allocator and the
# planner run is production's; these only place, move, check and probe.
BT_SQL = r"""
CREATE TABLE bt_real(id uuid PRIMARY KEY, kind text, created_at timestamptz, cancelled_at timestamptz,
  seated_at timestamptz, start_at timestamptz, end_at timestamptz, party integer, purpose text, channel text,
  hc integer, accessible boolean, pinned boolean, event_id uuid, event_booking_id uuid, is_venue_event boolean,
  real_tables uuid[], booking_date date, booking_time time, source text);
CREATE TABLE bt_tag(id uuid PRIMARY KEY, tag text NOT NULL, forced_overlap boolean NOT NULL DEFAULT false);
CREATE VIEW bt_edges AS SELECT table_id AS a, join_table_id AS b FROM table_join_links
  UNION ALL SELECT join_table_id, table_id FROM table_join_links;

CREATE FUNCTION bt_sync(p_now timestamptz) RETURNS void LANGUAGE sql AS $$
  UPDATE table_bookings tb SET seated_at = r.seated_at FROM bt_real r
   WHERE r.id = tb.id AND tb.seated_at IS NULL AND r.seated_at IS NOT NULL AND r.seated_at <= p_now $$;

CREATE FUNCTION bt_turn(p_party integer, p_day date) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_party <= 2 THEN get_setting_int('turn_time_minutes_1_2', 90)
              WHEN p_party <= 4 THEN get_setting_int('turn_time_minutes_3_4', 105)
              WHEN p_party <= 6 THEN get_setting_int('turn_time_minutes_5_6', 120)
              ELSE get_setting_int('turn_time_minutes_7_plus', 150) END
         + CASE WHEN extract(dow FROM p_day) = 0 THEN get_setting_int('turn_time_sunday_uplift_minutes', 15) ELSE 0 END $$;

-- Writes a booking's assignments. 'forced' and 'fixed' placements may bypass the integrity trigger when it
-- refuses them (the replay has diverged from history); that is recorded as forced_overlap and reported apart.
CREATE FUNCTION bt_place(p_id uuid, p_tables uuid[], p_tag text, p_start timestamptz, p_end timestamptz)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v_overlap boolean := false;
BEGIN
  BEGIN
    INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime)
      SELECT p_id, t, p_start, p_end FROM unnest(p_tables) AS t;
  EXCEPTION WHEN OTHERS THEN
    IF p_tag NOT IN ('forced', 'fixed') THEN RAISE; END IF;
    PERFORM set_config('session_replication_role', 'replica', true);
    INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime)
      SELECT p_id, t, p_start, p_end FROM unnest(p_tables) AS t;
    PERFORM set_config('session_replication_role', 'origin', true);
    v_overlap := true;
  END;
  INSERT INTO bt_tag(id, tag, forced_overlap) VALUES (p_id, p_tag, v_overlap)
    ON CONFLICT (id) DO UPDATE SET tag = EXCLUDED.tag, forced_overlap = EXCLUDED.forced_overlap;
  RETURN v_overlap;
END $$;

CREATE FUNCTION bt_arrive(p_id uuid, p_now timestamptz, p_repack boolean) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  r bt_real;
  v_ids uuid[];
  v_plan jsonb;
  v_move jsonb;
  v_pre table_bookings;
  v_viol jsonb := '[]';
  v_moves jsonb := '[]';
  v_outcome text;
  v_overlap boolean := false;
  v_to uuid[];
  v_n integer;
  v_distinct integer;
  v_err text;
BEGIN
  PERFORM bt_sync(p_now);
  SELECT * INTO r FROM bt_real WHERE id = p_id;
  INSERT INTO table_bookings(id, status, party_size, committed_party_size, booking_date, booking_time,
      booking_purpose, source, start_datetime, end_datetime, high_chair_count, requires_accessible_table,
      is_outside_seating, table_pinned, event_id, event_booking_id, is_venue_event, created_at)
    VALUES (r.id, 'confirmed', r.party, r.party, r.booking_date, r.booking_time, r.purpose, r.source,
      r.start_at, r.end_at, r.hc, r.accessible, false, r.pinned, r.event_id, r.event_booking_id,
      COALESCE(r.is_venue_event, false), r.created_at);
  PERFORM bt_sync(p_now);

  IF r.kind = 'fixed' THEN
    v_overlap := bt_place(r.id, r.real_tables, 'fixed', r.start_at, r.end_at);
    RETURN jsonb_build_object('outcome', 'fixed', 'forced_overlap', v_overlap);
  END IF;

  SELECT c.table_ids INTO v_ids
    FROM find_table_allocation_candidates(r.start_at, r.end_at, r.party, r.purpose, r.hc, r.accessible,
                                          NULL, r.channel, NULL, NULL, p_now) c
   WHERE c.rank = 1 ORDER BY c.table_names LIMIT 1;
  IF v_ids IS NOT NULL THEN
    BEGIN
      PERFORM bt_place(r.id, v_ids, 'allocator', r.start_at, r.end_at);
      v_outcome := 'allocator';
    EXCEPTION WHEN OTHERS THEN
      v_ids := NULL;
      v_viol := v_viol || to_jsonb('allocator_pick_refused_by_trigger:' || r.id);
    END;
  END IF;

  IF v_ids IS NULL AND p_repack THEN
    v_plan := plan_table_repack(r.start_at, r.end_at, r.party, r.purpose, r.hc, r.accessible, r.channel, NULL, p_now);
    IF v_plan IS NOT NULL THEN
      -- The move rules, judged from the rows as they stand before any move.
      FOR v_move IN SELECT value FROM jsonb_array_elements(v_plan -> 'moves') LOOP
        SELECT * INTO v_pre FROM table_bookings WHERE id = (v_move ->> 'booking_id')::uuid;
        IF v_pre.table_pinned THEN v_viol := v_viol || to_jsonb('moved_pinned:' || v_pre.id); END IF;
        IF v_pre.seated_at IS NOT NULL THEN v_viol := v_viol || to_jsonb('moved_seated:' || v_pre.id); END IF;
        IF v_pre.is_outside_seating THEN v_viol := v_viol || to_jsonb('moved_outside:' || v_pre.id); END IF;
        IF v_pre.event_id IS NOT NULL OR v_pre.event_booking_id IS NOT NULL OR v_pre.is_venue_event THEN
          v_viol := v_viol || to_jsonb('moved_event:' || v_pre.id); END IF;
        IF v_pre.start_datetime <= p_now + interval '60 minutes' THEN
          v_viol := v_viol || to_jsonb('moved_within_hour:' || v_pre.id); END IF;
        IF v_pre.status IN ('cancelled', 'no_show') THEN v_viol := v_viol || to_jsonb('moved_not_live:' || v_pre.id); END IF;
        IF (v_move ->> 'start')::timestamptz <> (SELECT min(start_datetime) FROM booking_table_assignments WHERE table_booking_id = v_pre.id)
           OR (v_move ->> 'end')::timestamptz <> (SELECT max(end_datetime) FROM booking_table_assignments WHERE table_booking_id = v_pre.id) THEN
          v_viol := v_viol || to_jsonb('moved_window_changed:' || v_pre.id); END IF;
      END LOOP;
      v_n := jsonb_array_length(v_plan -> 'moves');
      SELECT count(DISTINCT m ->> 'booking_id') INTO v_distinct FROM jsonb_array_elements(v_plan -> 'moves') m;
      IF v_n > 3 THEN v_viol := v_viol || to_jsonb('more_than_3_moves:' || r.id); END IF;
      IF v_distinct <> v_n THEN v_viol := v_viol || to_jsonb('moved_twice_for_one_booking:' || r.id); END IF;

      BEGIN
        FOR v_move IN SELECT m.value FROM jsonb_array_elements(v_plan -> 'moves') WITH ORDINALITY AS m(value, n) ORDER BY m.n LOOP
          PERFORM 1 FROM table_bookings tb
           WHERE tb.id = (v_move ->> 'booking_id')::uuid AND tb.table_pinned = false AND tb.seated_at IS NULL
             AND is_booking_live(tb.status, tb.left_at, tb.hold_expires_at, tb.payment_status, p_now)
             AND (SELECT array_agg(a.table_id ORDER BY a.table_id) FROM booking_table_assignments a WHERE a.table_booking_id = tb.id)
                 = ARRAY(SELECT x.value::uuid FROM jsonb_array_elements_text(v_move -> 'from_table_ids') AS x(value) ORDER BY x.value::uuid)
             FOR UPDATE;
          IF NOT FOUND THEN RAISE EXCEPTION 'table_repack_stale_plan' USING ERRCODE = '23P01'; END IF;
          v_to := ARRAY(SELECT x.value::uuid FROM jsonb_array_elements_text(v_move -> 'to_table_ids') AS x(value));
          DELETE FROM booking_table_assignments WHERE table_booking_id = (v_move ->> 'booking_id')::uuid AND NOT (table_id = ANY (v_to));
          INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime, created_at)
            SELECT (v_move ->> 'booking_id')::uuid, t.table_id, (v_move ->> 'start')::timestamptz, (v_move ->> 'end')::timestamptz, p_now
              FROM unnest(v_to) AS t(table_id)
             WHERE NOT EXISTS (SELECT 1 FROM booking_table_assignments a
                                WHERE a.table_booking_id = (v_move ->> 'booking_id')::uuid AND a.table_id = t.table_id);
          UPDATE bt_tag SET tag = 'moved' WHERE id = (v_move ->> 'booking_id')::uuid;
        END LOOP;
        v_ids := ARRAY(SELECT x.value::uuid FROM jsonb_array_elements_text(v_plan -> 'table_ids') WITH ORDINALITY AS x(value, n) ORDER BY x.n);
        PERFORM bt_place(r.id, v_ids, 'repack', r.start_at, r.end_at);
        v_outcome := 'repack';
        v_moves := v_plan -> 'moves';
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
        v_ids := NULL;
        v_moves := '[]';
        v_outcome := NULL;
        v_viol := v_viol || to_jsonb('repack_apply_failed:' || r.id || ':' || v_err);
      END;
    END IF;
  END IF;

  IF v_ids IS NULL THEN
    v_outcome := 'refuse';
    IF r.real_tables IS NOT NULL AND cardinality(r.real_tables) > 0 THEN
      v_overlap := bt_place(r.id, r.real_tables, 'forced', r.start_at, r.end_at);
    END IF;
  END IF;
  RETURN jsonb_build_object('outcome', v_outcome, 'party', r.party, 'purpose', r.purpose, 'channel', r.channel,
    'moves', v_moves, 'violations', v_viol, 'forced_overlap', v_overlap);
END $$;

CREATE FUNCTION bt_cancel(p_id uuid, p_now timestamptz) RETURNS void LANGUAGE sql AS $$
  SELECT bt_sync(p_now);
  UPDATE table_bookings SET status = 'cancelled' WHERE id = p_id $$;

-- Independent invariants over every live placement. Only allocator, repack and moved placements are held to
-- capacity, connection and accessibility: forced and fixed ones are history, not the rules' output.
CREATE FUNCTION bt_check() RETURNS text[] LANGUAGE sql AS $$
  SELECT coalesce(array_agg(k ORDER BY k), '{}') FROM (
    SELECT (CASE WHEN ga.tag IN ('forced', 'fixed') OR gb.tag IN ('forced', 'fixed') OR ga.tag IS NULL OR gb.tag IS NULL
                 THEN 'forced_overlap' ELSE 'double_booking' END)
           || ':' || a.table_booking_id || ':' || b.table_booking_id || ':' || a.table_id AS k
      FROM booking_table_assignments a
      JOIN booking_table_assignments b ON b.table_id = a.table_id AND a.table_booking_id < b.table_booking_id
           AND a.start_datetime < b.end_datetime AND a.end_datetime > b.start_datetime
      JOIN table_bookings xa ON xa.id = a.table_booking_id AND xa.status <> 'cancelled'
      JOIN table_bookings xb ON xb.id = b.table_booking_id AND xb.status <> 'cancelled'
      LEFT JOIN bt_tag ga ON ga.id = a.table_booking_id
      LEFT JOIN bt_tag gb ON gb.id = b.table_booking_id
    UNION ALL
    SELECT 'not_connected:' || g.id
      FROM (SELECT a.table_booking_id AS id, array_agg(a.table_id) AS ids
              FROM booking_table_assignments a
              JOIN table_bookings x ON x.id = a.table_booking_id AND x.status <> 'cancelled'
              JOIN bt_tag t ON t.id = x.id AND t.tag IN ('allocator', 'repack', 'moved')
             GROUP BY a.table_booking_id HAVING count(*) >= 2) g
     WHERE (WITH RECURSIVE reach(t) AS (
              SELECT g.ids[1]
              UNION
              SELECT e.b FROM reach JOIN bt_edges e ON e.a = reach.t WHERE e.b = ANY (g.ids))
            SELECT count(*) FROM reach) <> cardinality(g.ids)
    UNION ALL
    SELECT 'capacity:' || s.id
      FROM (SELECT x.id, x.party_size, sum(t.capacity) AS cap
              FROM booking_table_assignments a
              JOIN table_bookings x ON x.id = a.table_booking_id AND x.status <> 'cancelled'
              JOIN bt_tag g ON g.id = x.id AND g.tag IN ('allocator', 'repack', 'moved')
              JOIN tables t ON t.id = a.table_id
             GROUP BY x.id, x.party_size) s
     WHERE s.cap < s.party_size
    UNION ALL
    SELECT 'accessibility:' || x.id || ':' || a.table_id
      FROM booking_table_assignments a
      JOIN table_bookings x ON x.id = a.table_booking_id AND x.status <> 'cancelled' AND x.requires_accessible_table
      JOIN bt_tag g ON g.id = x.id AND g.tag IN ('allocator', 'repack', 'moved')
      JOIN tables t ON t.id = a.table_id
     WHERE NOT t.step_free OR NOT t.standard_height
    UNION ALL
    SELECT 'not_bookable:' || x.id || ':' || a.table_id
      FROM booking_table_assignments a
      JOIN table_bookings x ON x.id = a.table_booking_id AND x.status <> 'cancelled'
      JOIN bt_tag g ON g.id = x.id AND g.tag IN ('allocator', 'repack', 'moved')
      JOIN tables t ON t.id = a.table_id
     WHERE NOT t.is_bookable
  ) q $$;

CREATE FUNCTION bt_can(p_party integer, p_start timestamptz, p_now timestamptz, p_channel text, p_repack boolean)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v_end timestamptz;
BEGIN
  v_end := p_start + make_interval(mins => bt_turn(p_party, (p_start AT TIME ZONE 'Europe/London')::date)
                                          + get_setting_int('turnaround_gap_minutes', 15));
  IF EXISTS (SELECT 1 FROM find_table_allocation_candidates(p_start, v_end, p_party, 'food', 0, false, NULL,
                                                            p_channel, NULL, NULL, p_now) c WHERE c.rank = 1) THEN
    RETURN true;
  END IF;
  IF p_repack THEN
    RETURN plan_table_repack(p_start, v_end, p_party, 'food', 0, false, p_channel, NULL, p_now) IS NOT NULL;
  END IF;
  RETURN false;
END $$;

CREATE FUNCTION bt_probe(p_day date, p_repack boolean) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_now timestamptz := (p_day + time '09:00') AT TIME ZONE 'Europe/London';
  v_out jsonb := '{}';
  v_size integer;
  v_slot text;
  v_open text[];
BEGIN
  PERFORM bt_sync(v_now);
  FOREACH v_size IN ARRAY ARRAY[7, 8, 10, 12] LOOP
    v_open := '{}';
    FOR v_slot IN SELECT to_char(g, 'HH24:MI') FROM generate_series(timestamp '2000-01-01 12:00', timestamp '2000-01-01 20:30', interval '30 minutes') g LOOP
      IF bt_can(v_size, (p_day + v_slot::time) AT TIME ZONE 'Europe/London', v_now, 'online', p_repack) THEN
        v_open := v_open || v_slot;
      END IF;
    END LOOP;
    v_out := v_out || jsonb_build_object(v_size::text, to_jsonb(v_open));
  END LOOP;
  RETURN v_out;
END $$;

-- The floor between two London times as it stands at p_now, and whether a party of 8 fits at 16:00 and 17:00.
CREATE FUNCTION bt_snap(p_day date, p_now timestamptz, p_repack boolean) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_from timestamptz := (p_day + time '15:00') AT TIME ZONE 'Europe/London';
  v_to timestamptz := (p_day + time '18:00') AT TIME ZONE 'Europe/London';
  v_floor jsonb;
  v_can jsonb := '{}';
  v_chan text;
  v_slot text;
BEGIN
  PERFORM bt_sync(p_now);
  SELECT coalesce(jsonb_agg(jsonb_build_object('table', t.name, 'party', x.party_size, 'purpose', x.booking_purpose,
           'from', to_char(a.start_datetime AT TIME ZONE 'Europe/London', 'HH24:MI'),
           'to', to_char(a.end_datetime AT TIME ZONE 'Europe/London', 'HH24:MI'),
           'tag', coalesce(g.tag, '?')) ORDER BY t.name, a.start_datetime), '[]')
    INTO v_floor
    FROM booking_table_assignments a
    JOIN table_bookings x ON x.id = a.table_booking_id AND x.status <> 'cancelled'
    JOIN tables t ON t.id = a.table_id
    LEFT JOIN bt_tag g ON g.id = x.id
   WHERE a.start_datetime < v_to AND a.end_datetime > v_from;
  FOREACH v_chan IN ARRAY ARRAY['online', 'staff'] LOOP
    FOREACH v_slot IN ARRAY ARRAY['16:00', '17:00'] LOOP
      v_can := v_can || jsonb_build_object(v_chan || ' ' || v_slot,
        bt_can(8, (p_day + v_slot::time) AT TIME ZONE 'Europe/London', p_now, v_chan, p_repack));
    END LOOP;
  END LOOP;
  RETURN jsonb_build_object('floor', v_floor, 'party_of_8', v_can);
END $$;
"""

SELF_TEST = r"""
BEGIN;
-- Four injected faults. The checker must flag every one.
SELECT set_config('session_replication_role', 'replica', true);
INSERT INTO table_bookings(id, status, party_size, committed_party_size, start_datetime, end_datetime, requires_accessible_table)
  VALUES ('00000000-0000-0000-0000-0000000000a1', 'confirmed', 2, 2, '2030-01-01 18:00+00', '2030-01-01 20:00+00', false),
         ('00000000-0000-0000-0000-0000000000a2', 'confirmed', 2, 2, '2030-01-01 19:00+00', '2030-01-01 21:00+00', false),
         ('00000000-0000-0000-0000-0000000000a3', 'confirmed', 4, 4, '2030-01-01 18:00+00', '2030-01-01 20:00+00', false),
         ('00000000-0000-0000-0000-0000000000a4', 'confirmed', 20, 20, '2030-01-02 18:00+00', '2030-01-02 20:00+00', false),
         ('00000000-0000-0000-0000-0000000000a5', 'confirmed', 2, 2, '2030-01-03 18:00+00', '2030-01-03 20:00+00', true);
INSERT INTO bt_tag SELECT id, 'allocator' FROM table_bookings WHERE id::text LIKE '00000000-0000-0000-0000-0000000000a%';
-- a1 and a2 overlap on Big Bay (double booking)
INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime)
  SELECT b.id, t.id, b.start_datetime, b.end_datetime FROM table_bookings b, tables t
   WHERE b.id IN ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a2') AND t.name = 'Big Bay';
-- a3 holds Big Bay and Small Bay, which are not joined (not connected)
INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime)
  SELECT b.id, t.id, b.start_datetime, b.end_datetime FROM table_bookings b, tables t
   WHERE b.id = '00000000-0000-0000-0000-0000000000a3' AND t.name IN ('Dining Room 4a', 'Small Bay');
-- a4: 20 people on one 4 seat table (capacity)
INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime)
  SELECT b.id, t.id, b.start_datetime, b.end_datetime FROM table_bookings b, tables t
   WHERE b.id = '00000000-0000-0000-0000-0000000000a4' AND t.name = 'Low 4b';
-- a5: an accessible party on High 4 (not standard height)
INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime)
  SELECT b.id, t.id, b.start_datetime, b.end_datetime FROM table_bookings b, tables t
   WHERE b.id = '00000000-0000-0000-0000-0000000000a5' AND t.name = 'High 4';
SELECT 'SELFTEST|' || array_to_string(bt_check(), ',');
ROLLBACK;
"""


def london_iso(day, hhmm):
    """The UTC instant of a London local date and time, as an ISO string."""
    hh, mm = map(int, hhmm.split(':'))
    return datetime.combine(date.fromisoformat(day), dtime(hh, mm), LONDON).astimezone(timezone.utc).isoformat()


def parse_ts(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(timezone.utc)


def load_data(folder):
    data = {}
    for name in ('tables', 'table_join_links', 'table_holds', 'table_bookings', 'booking_table_assignments', 'system_settings'):
        data[name] = json.loads((Path(folder) / f'{name}.json').read_text())
    return data


def settings_map(data):
    out = {}
    for row in data['system_settings']:
        value = row['value']
        out[row['key']] = value.get('value') if isinstance(value, dict) else value
    return out


def build_rows(data):
    """The replay's booking rows and the stream bookkeeping. No customer field is ever read."""
    settings = settings_map(data)
    assigned = defaultdict(list)
    for row in data['booking_table_assignments']:
        assigned[row['table_booking_id']].append(row)

    def turn(party, start):
        if party <= 2:
            mins = settings.get('turn_time_minutes_1_2', 90)
        elif party <= 4:
            mins = settings.get('turn_time_minutes_3_4', 105)
        elif party <= 6:
            mins = settings.get('turn_time_minutes_5_6', 120)
        else:
            mins = settings.get('turn_time_minutes_7_plus', 150)
        if start.astimezone(LONDON).weekday() == 6:
            mins += settings.get('turn_time_sunday_uplift_minutes', 15)
        return mins + settings.get('turnaround_gap_minutes', 15)

    rows, counts = [], Counter()
    for b in data['table_bookings']:
        is_event = bool(b['event_id'] or b['event_booking_id'] or b['is_venue_event'])
        real = assigned.get(b['id'], [])
        if b['is_outside_seating'] and not real:
            counts['skipped_outside'] += 1
            continue
        if is_event and not real:
            counts['skipped_event_without_tables'] += 1
            continue
        if real:
            start = min(parse_ts(a['start_datetime']) for a in real)
            end = max(parse_ts(a['end_datetime']) for a in real)
        else:
            start = parse_ts(b['start_datetime'])
            end = start + timedelta(minutes=turn(b['party_size'], start))
            counts['window_from_turn_time'] += 1
        kind = 'fixed' if (is_event or b['table_pinned'] or b['is_outside_seating']) else 'normal'
        counts['fixed_' + ('event' if is_event else 'pinned' if b['table_pinned'] else 'outside')
               if kind == 'fixed' else 'normal'] += 1
        local = start.astimezone(LONDON)
        rows.append({
            'id': b['id'], 'kind': kind, 'created_at': b['created_at'], 'cancelled_at': b['cancelled_at'],
            'seated_at': b['seated_at'], 'start_at': start.isoformat(), 'end_at': end.isoformat(),
            'party': b['party_size'], 'purpose': b['booking_purpose'] or 'food',
            'channel': 'staff' if (b['source'] or '').lower() in STAFF_SOURCES else 'online',
            'hc': b['high_chair_count'] or 0, 'accessible': bool(b['requires_accessible_table']),
            'pinned': bool(b['table_pinned']), 'event_id': b['event_id'], 'event_booking_id': b['event_booking_id'],
            'is_venue_event': bool(b['is_venue_event']), 'real_tables': sorted({a['table_id'] for a in real}),
            'booking_date': local.date().isoformat(), 'booking_time': local.strftime('%H:%M'), 'source': b['source'],
            'status': b['status'],
        })
        counts['status_' + b['status']] += 1
    return rows, counts, settings


def build_stream(rows, data, today):
    """Chronological events: (instant, order, kind, payload). Cancels first, then arrivals, probes, snapshots."""
    stream = []
    for r in rows:
        stream.append((parse_ts(r['created_at']), 1, 'arrive', r['id']))
        if r['cancelled_at']:
            stream.append((parse_ts(r['cancelled_at']), 0, 'cancel', r['id']))
    days = sorted({r['booking_date'] for r in rows if r['status'] != 'cancelled' and r['booking_date'] <= today})
    for day in days:
        stream.append((parse_ts(london_iso(day, '09:00')), 2, 'probe', day))
    if SIX_DEC in days or any(r['booking_date'] == SIX_DEC for r in rows):
        stream.append((parse_ts(london_iso(SIX_DEC, '14:00')), 3, 'snap', (SIX_DEC, '14:00')))
        stream.append((parse_ts(london_iso(SIX_DEC, '23:59')), 3, 'snap', (SIX_DEC, '23:59')))
    stream.sort(key=lambda e: (e[0], e[1], str(e[3])))
    return stream, days


class Cluster:
    def __init__(self, work):
        self.work = Path(work)
        self.socket = self.work / 'socket'
        self.socket.mkdir()
        self.env = dict(os.environ)
        if sys.platform == 'darwin' and not self.env.get('LC_ALL'):
            self.env['LC_ALL'] = 'en_US.UTF-8'
        subprocess.run([str(h.PG / 'initdb'), '-D', str(self.work / 'data'), '-A', 'trust', '--no-locale'],
                       check=True, capture_output=True, env=self.env)
        subprocess.run([str(h.PG / 'pg_ctl'), '-D', str(self.work / 'data'), '-l', str(self.work / 'log'),
                        '-o', f"-c listen_addresses='' -c unix_socket_directories='{self.socket}' -c fsync=off",
                        '-w', 'start'], check=True, capture_output=True, env=self.env)

    def sql(self, db, text):
        command = [str(h.PG / 'psql'), '-h', str(self.socket), '-d', db, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1']
        done = subprocess.run(command, input=text, text=True, capture_output=True, env=self.env)
        if done.returncode:
            raise RuntimeError(done.stderr[-2000:])
        return done.stdout.strip()

    def create(self, name, template=None):
        self.sql('postgres', f'CREATE DATABASE {name}' + (f' TEMPLATE {template}' if template else '') + ';')
        self.sql('postgres', f"ALTER DATABASE {name} SET timezone TO 'UTC';")

    def stop(self):
        subprocess.run([str(h.PG / 'pg_ctl'), '-D', str(self.work / 'data'), '-m', 'immediate', 'stop'],
                       capture_output=True, env=self.env)


def literal(obj):
    return "$bt$" + json.dumps(obj) + "$bt$"


def build_databases(cluster, data, rows, settings):
    """base (old allocator), a (= base), b (R1 + planner, repack off), c (= b, repack on)."""
    cluster.create('base')
    cluster.sql('base', h.SETUP)
    for name in ('table_booking_setting_type', 'get_setting_int', 'get_setting_bool'):
        cluster.sql('base', h.x.block(h.x.SETTINGS_RPC, name, '\n$$;'))
    cluster.sql('base', h.LIVENESS.read_text())
    cluster.sql('base', h.ALLOCATOR.read_text())
    cluster.sql('base', h.TRIGGER.read_text())
    cluster.sql('base', 'CREATE TRIGGER trg_enforce_booking_table_assignment_integrity_v05 BEFORE INSERT OR UPDATE '
                        'ON public.booking_table_assignments FOR EACH ROW '
                        'EXECUTE FUNCTION public.enforce_booking_table_assignment_integrity_v05();')
    probe = ("SELECT md5(pg_get_functiondef(oid)) || ' ' || md5(prosrc) FROM pg_proc "
             "WHERE proname = 'find_table_allocation_candidates';")
    got = cluster.sql('base', probe).split()
    if OLD_ALLOCATOR_MD5 not in got:
        raise RuntimeError(f'FAIL old allocator md5 {got} does not include {OLD_ALLOCATOR_MD5}')
    print(f'PASS old allocator pinned: md5 {OLD_ALLOCATOR_MD5} is the md5 of '
          + ('pg_get_functiondef' if got[0] == OLD_ALLOCATOR_MD5 else 'prosrc'))

    # Production's floor, structure only.
    cluster.sql('base', 'DELETE FROM system_settings WHERE key = ' + "'table_booking_max_party_online';")
    cluster.sql('base', f"INSERT INTO tables SELECT * FROM jsonb_populate_recordset(null::public.tables, {literal(data['tables'])}::jsonb);")
    cluster.sql('base', "INSERT INTO table_join_links SELECT DISTINCT least(table_id, join_table_id), greatest(table_id, join_table_id) "
                        f"FROM jsonb_to_recordset({literal(data['table_join_links'])}::jsonb) AS j(table_id uuid, join_table_id uuid);")
    cluster.sql('base', f"INSERT INTO table_holds SELECT * FROM jsonb_populate_recordset(null::public.table_holds, {literal(data['table_holds'])}::jsonb);")
    keep = {k: v for k, v in settings.items() if k.startswith(SETTING_PREFIXES) or k in SETTING_KEYS}
    cluster.sql('base', 'DELETE FROM system_settings WHERE key IN (' + ', '.join("'" + k + "'" for k in keep) + ');')
    cluster.sql('base', "INSERT INTO system_settings(key, value) SELECT key, value FROM jsonb_to_recordset("
                        + literal([{'key': k, 'value': {'value': v}} for k, v in keep.items()]) + "::jsonb) AS s(key text, value jsonb);")
    cluster.sql('base', "UPDATE system_settings SET value = '{\"value\": false}' WHERE key = 'kitchen_pacing_enabled';")
    cluster.sql('base', BT_SQL)
    keys = ['id', 'kind', 'created_at', 'cancelled_at', 'seated_at', 'start_at', 'end_at', 'party', 'purpose', 'channel', 'hc',
            'accessible', 'pinned', 'event_id', 'event_booking_id', 'is_venue_event', 'real_tables', 'booking_date',
            'booking_time', 'source']
    cluster.sql('base', "INSERT INTO bt_real SELECT * FROM jsonb_populate_recordset(null::bt_real, "
                        + literal([{k: r[k] for k in keys} for r in rows]) + "::jsonb);")

    cluster.create('a', 'base')
    cluster.create('b', 'base')
    cluster.sql('b', h.JOIN_PROTECT.read_text())
    got = cluster.sql('b', "SELECT md5(pg_get_functiondef(oid)) FROM pg_proc WHERE proname = 'find_table_allocation_candidates';")
    if got != R1_ALLOCATOR_MD5:
        raise RuntimeError(f'FAIL R1 allocator md5 {got} is not {R1_ALLOCATOR_MD5}')
    print(f'PASS R1 allocator pinned: md5(pg_get_functiondef) {R1_ALLOCATOR_MD5}')
    cluster.sql('b', h.PLANNER.read_text())
    cluster.sql('b', h.SEARCH.read_text())
    cluster.sql('b', "UPDATE system_settings SET value = '{\"value\": false}' WHERE key = 'table_repack_enabled';")
    cluster.create('c', 'b')
    cluster.sql('c', "UPDATE system_settings SET value = '{\"value\": true}' WHERE key = 'table_repack_enabled';")
    cluster.create('selftest', 'c')


def run_scenario(cluster, db, stream, repack):
    """Replays the stream in one psql session; returns the parsed result lines."""
    flag = 'true' if repack else 'false'
    lines = ['SET timezone TO \'UTC\';']
    for i, (instant, _, kind, payload) in enumerate(stream):
        ts = instant.isoformat()
        if kind == 'arrive':
            lines.append(f"SELECT 'ARR|{i}|' || bt_arrive('{payload}', '{ts}', {flag})::text;")
            lines.append(f"SELECT 'CHK|{i}|' || array_to_string(bt_check(), ',');")
        elif kind == 'cancel':
            lines.append(f"SELECT bt_cancel('{payload}', '{ts}');")
        elif kind == 'probe':
            lines.append(f"SELECT 'PRB|{payload}|' || bt_probe('{payload}', {flag})::text;")
        elif kind == 'snap':
            day, hhmm = payload
            lines.append(f"SELECT 'SNP|{hhmm}|' || bt_snap('{day}', '{ts}', {flag})::text;")
    out = cluster.sql(db, '\n'.join(lines))
    return [line for line in out.splitlines() if line[:3] in ('ARR', 'CHK', 'PRB', 'SNP')]


def summarise(lines, rows_by_id, stream):
    res = {'outcomes': Counter(), 'refused': [], 'moves': 0, 'moved': set(), 'per_arrival_moves': Counter(),
           'violations': defaultdict(set), 'forced_overlap': set(), 'probe': {}, 'snap': {}, 'fixed_collisions': 0}
    for line in lines:
        kind, key, body = line.split('|', 2)
        if kind == 'ARR':
            r = json.loads(body)
            booking = stream[int(key)][3]
            res['outcomes'][r['outcome']] += 1
            if r['outcome'] == 'refuse':
                res['refused'].append(rows_by_id[booking])
            if r['outcome'] == 'fixed' and r['forced_overlap']:
                res['fixed_collisions'] += 1
            if r.get('forced_overlap') and r['outcome'] == 'refuse':
                res['forced_overlap'].add(booking)
            n = len(r.get('moves') or [])
            if n:
                res['moves'] += n
                res['per_arrival_moves'][n] += 1
                res['moved'].update(m['booking_id'] for m in r['moves'])
            for v in r.get('violations') or []:
                res['violations'][v.split(':')[0]].add(v)
        elif kind == 'CHK' and body:
            for v in body.split(','):
                res['violations'][v.split(':')[0]].add(v)
        elif kind == 'PRB':
            res['probe'][key] = json.loads(body)
        elif kind == 'SNP':
            res['snap'][key] = json.loads(body)
    return res


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('data_folder')
    parser.add_argument('--today', default=datetime.now(LONDON).date().isoformat())
    args = parser.parse_args()
    started = time.time()
    data = load_data(args.data_folder)
    rows, counts, settings = build_rows(data)
    rows_by_id = {r['id']: r for r in rows}
    stream, probe_days = build_stream(rows, data, args.today)
    print(f"DATA tables={len(data['tables'])} joins={len(data['table_join_links'])} holds={len(data['table_holds'])} "
          f"bookings={len(data['table_bookings'])} assignments={len(data['booking_table_assignments'])}")
    print('DATA replayed rows: ' + ', '.join(f'{k}={v}' for k, v in sorted(counts.items())))
    print(f'DATA stream events={len(stream)}, probe dates={len(probe_days)} ({probe_days[0]} to {probe_days[-1]})')

    with tempfile.TemporaryDirectory(prefix='repack-backtest-') as tmp:
        cluster = Cluster(tmp)
        try:
            build_databases(cluster, data, rows, settings)
            selftest = cluster.sql('selftest', SELF_TEST)
            flagged = {v.split(':')[0] for v in selftest.split('SELFTEST|', 1)[1].split(',')}
            wanted = {'double_booking', 'not_connected', 'capacity', 'accessibility'}
            if not wanted <= flagged:
                raise RuntimeError(f'FAIL the checker missed injected faults: {sorted(wanted - flagged)}')
            print(f'PASS the checker flags all four injected faults ({sorted(wanted)})')

            results = {}
            for label, db, repack in (('A', 'a', False), ('B', 'b', False), ('C', 'c', True)):
                t0 = time.time()
                results[label] = summarise(run_scenario(cluster, db, stream, repack), rows_by_id, stream)
                print(f'RUN scenario {label} done in {time.time() - t0:.0f}s')
        finally:
            cluster.stop()

    print('\n== Results ==')
    for label, res in results.items():
        o = res['outcomes']
        print(f"[{label}] arrivals={sum(o.values())} " + ' '.join(f'{k}={v}' for k, v in sorted(o.items(), key=lambda kv: str(kv[0]))))
        print(f"[{label}] would refuse={o.get('refuse', 0)} (distinct; forced onto real tables with a trigger refusal: {len(res['forced_overlap'])}); "
              f"fixed event/pinned placements that collided with the replay: {res['fixed_collisions']}")
        sizes = Counter(r['party'] for r in res['refused'])
        print(f"[{label}] refused party sizes: {dict(sorted(sizes.items()))}")
        print(f"[{label}] safety: " + (', '.join(f'{k}={len(v)}' for k, v in sorted(res['violations'].items())) or 'no violations'))
    c = results['C']
    print(f"[C] repack moves={c['moves']} across {len(c['moved'])} distinct bookings; "
          f"arrivals that needed moves by move count: {dict(sorted(c['per_arrival_moves'].items()))}")
    hard = {k: v for k, v in c['violations'].items() if k != 'forced_overlap'}
    print('[C] GATE: ' + ('CLEAN, zero safety failures' if not hard else 'FAILED ' + str({k: len(v) for k, v in hard.items()})))
    print(f"[C] forced_overlap (history forced onto a diverged floor, reported apart): {len(c['violations'].get('forced_overlap', []))}")

    print('\n== Capacity probe: open (date, half-hour) slots, 12:00 to 20:30 London, at 09:00 that day ==')
    totals = {}
    for label, res in results.items():
        totals[label] = {s: sum(len(day.get(str(s), [])) for day in res['probe'].values()) for s in SIZES}
        print(f'[{label}] ' + ' '.join(f'{s}:{totals[label][s]}' for s in SIZES))
    for s in SIZES:
        dates_gain = sum(1 for d in probe_days
                         if len(results['C']['probe'][d][str(s)]) > len(results['B']['probe'][d][str(s)]))
        print(f"party {s}: B vs A {totals['B'][s] - totals['A'][s]:+d}, C vs B {totals['C'][s] - totals['B'][s]:+d} slots "
              f"(of {len(probe_days) * len(SLOTS)}); C beats B on {dates_gain} dates")
    lost = sum(1 for lab_hi, lab_lo in (('B', 'A'), ('C', 'B')) for d in probe_days for s in SIZES
               if set(results[lab_lo]['probe'][d][str(s)]) - set(results[lab_hi]['probe'][d][str(s)]))
    print(f'date and size cases where a later scenario lost a slot an earlier one had: {lost}')

    print('\n== 6 December 2026 (Sunday), floor 15:00 to 18:00 London ==')
    for label, res in results.items():
        for moment in ('14:00', '23:59'):
            snap = res['snap'].get(moment)
            if not snap:
                continue
            print(f'[{label}] state at {moment} London; party of 8: ' + json.dumps(snap['party_of_8']))
            for f in snap['floor']:
                print(f"    {f['table']:<16} {f['from']}-{f['to']} party {f['party']} {f['purpose']} ({f['tag']})")
    print(f'\nRUN total {time.time() - started:.0f}s')
    return 0 if not hard else 1


if __name__ == '__main__':
    sys.exit(main())
