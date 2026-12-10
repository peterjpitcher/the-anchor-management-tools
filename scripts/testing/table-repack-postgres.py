#!/usr/bin/env python3
"""Run the table repack migrations in an isolated socket-only PostgreSQL database.

Part B of tasks/spec-2026-12-10-table-repack.md (owner decision, 10 December 2026): when a new table
booking finds no table, move other bookings to make room, and refuse only when no valid set of moves
exists.

The two migrations (20261210200218_table_repack_planner.sql, 20261210200405_table_repack_booking_paths.sql)
run against production's definitions as they stood on 10 December 2026. Those are rebuilt here from the
migrations that made them, the way christmas-online-26-postgres.py does (its file constants and helpers are
imported, not copied, so the two cannot drift): the real allocator (20260801000700 then 20261210191234),
the real liveness helpers and the real assignment-integrity trigger, create_table_booking_core_v06 and
check_table_availability_v06 as patched by every migration up to 20261110195056. Their
md5(pg_get_functiondef) is asserted against production's before anything is applied. The floor mirrors the
live one: Dining Room 4a, 4b, 6a, 6b, 6c all joined to each other; Main Bar Small Bay (5, not step-free),
Big Bay (6, minimum party 4), Low 4a and 4b (joined), High 4 (not standard height).

What it proves:
  * the wrapper returns identical rows to the old body across a 320 scenario sweep, and v2 with its two new
    arguments empty is the wrapper;
  * with table_repack_enabled off (the default) nothing changes: no plan, same booking and availability results;
  * the 6 December replay: two parties of 12 fill the Dining Room, small parties sit on Low 4a and Low 4b, a
    party of 8 books Low 4a + Low 4b, the small parties move to stand-alone tables, the moves are audited and
    the booking sits in the same state as any other;
  * pinned, seated, outside, event and within-the-hour bookings never move; an accessible party is never moved
    to Small Bay or High 4; more than three moves is no_table; a private block is respected;
  * availability and booking agree slot by slot; a failed move leaves nothing changed and answers no_table;
  * grants (anon and authenticated cannot execute any new or changed function), drift guards, a second run, and
    the rollback restoring every body byte for byte;
  * 20261210202620_table_repack_planner_search.sql (applied after the first two, which are in production): the
    planner backtracks over where each blocking booking can go, and tries joined sets when no single table can
    be freed. Both gaps are shown first against the planner as production holds it, then closed.
"""
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('christmas26', ROOT / 'scripts/testing/christmas-online-26-postgres.py')
x = importlib.util.module_from_spec(spec)
spec.loader.exec_module(x)

PG = x.PG
MIGRATIONS = x.MIGRATIONS
JOIN_PROTECT = MIGRATIONS / '20261210191234_table_join_protect.sql'
PLANNER = MIGRATIONS / '20261210200218_table_repack_planner.sql'
PATHS = MIGRATIONS / '20261210200405_table_repack_booking_paths.sql'
SEARCH = MIGRATIONS / '20261210202620_table_repack_planner_search.sql'
ROLLBACK = ROOT / 'tasks/table-repack/rollback.sql'
ROLLBACK_SEARCH = ROOT / 'tasks/table-repack/rollback-planner-search.sql'
# md5(pg_get_functiondef(plan_table_repack)) as 20261210200218 left it, which is what production holds.
PLANNER_V1_MD5 = '7e76c68fad70cebff8a79722c476bde5'
ALLOCATOR = MIGRATIONS / '20260801000700_allocation_candidates.sql'
LIVENESS = MIGRATIONS / '20260801000600_booking_liveness_helpers.sql'
TRIGGER = MIGRATIONS / '20260801001000_trigger_liveness_parity.sql'
# md5(pg_get_functiondef(...)) in production on 10 December 2026.
LIVE_MD5 = {
    'find_table_allocation_candidates': 'eed6f6f35c82c42b717645856211b7e4',
    'create_table_booking_core_v06': '1c2c635f3c2a742f04592818a21d8f03',
    'check_table_availability_v06': 'a324a23907f63ccfb35546d488e2cdb2',
}
ALLOCATOR_ARGS = ('timestamptz, timestamptz, integer, text, integer, boolean, uuid[], text, uuid, '
                  'public.table_allocation_overrides, timestamptz')
V2_ARGS = ALLOCATOR_ARGS + ', uuid[], uuid[]'
PLAN_ARGS = ('timestamptz, timestamptz, integer, text, integer, boolean, text, '
             'public.table_allocation_overrides, timestamptz')
CORE_ARGS = x.CORE_ARGS
CHECK_ARGS = 'date, integer, text, boolean, boolean, integer, text'

# (key, id, table_number, name, capacity, area, food priority, drinks priority, minimum party, step free, standard height)
FLOOR = [
    ('big', 'd0b22c8d-ac37-41b3-9c8b-45eb174f29c6', '2', 'Big Bay', 6, 'Main Bar', 70, 50, 4, True, True),
    ('small', '37d61f34-0eed-4a97-9e8c-aa868fdfe779', '3', 'Small Bay', 5, 'Main Bar', 60, 40, 1, False, True),
    ('low4a', 'ea61faf9-ebfc-4964-bd60-ef907af36848', '4', 'Low 4a', 4, 'Main Bar', 80, 10, 1, True, True),
    ('low4b', '8ff55f2a-86cb-4b2d-ae74-2d8cae44499b', '5', 'Low 4b', 4, 'Main Bar', 90, 20, 1, True, True),
    ('high4', '8f573b96-a337-4d6f-b21c-a7577471cec2', '6', 'High 4', 4, 'Main Bar', 100, 30, 1, True, False),
    ('dr4a', '39350c06-d5ea-4cea-a742-9ea78ebc0557', '8', 'Dining Room 4a', 4, 'Dining Room', 10, 60, 1, True, True),
    ('dr4b', 'f16044f7-8dcf-4403-8e89-02992fdc9532', '9', 'Dining Room 4b', 4, 'Dining Room', 20, 70, 1, True, True),
    ('dr6a', '5deb3b97-1f18-4ee7-97c9-887b47ff504e', '10', 'Dining Room 6a', 6, 'Dining Room', 30, 80, 1, True, True),
    ('dr6b', 'eca30e1a-9000-410a-97f3-c7bda2ed538b', '11', 'Dining Room 6b', 6, 'Dining Room', 40, 90, 1, True, True),
    ('dr6c', 'fc306a12-0cb2-4692-bf3f-cfb89466abb6', '12', 'Dining Room 6c', 6, 'Dining Room', 50, 100, 1, True, True),
]
KEYS = {row[0]: row[1] for row in FLOOR}
NAMES = {row[1]: row[3] for row in FLOOR}
DINING_ROOM = ['dr4a', 'dr4b', 'dr6a', 'dr6b', 'dr6c']
JOINS = [('dr4a', 'dr4b'), ('dr4a', 'dr6a'), ('dr4a', 'dr6b'), ('dr4a', 'dr6c'), ('dr4b', 'dr6a'),
         ('dr4b', 'dr6b'), ('dr4b', 'dr6c'), ('dr6a', 'dr6b'), ('dr6a', 'dr6c'), ('dr6b', 'dr6c'),
         ('low4a', 'low4b')]

CUSTOMER = '00000000-0000-0000-0000-00000000c001'
# The far future, so no slot is in the past and the online minimum party sizes are live. A Tuesday.
DAY = '2036-07-01'
NOW_FAR = '2036-06-01 00:00+00'

SETUP = """
-- Production's default privileges: a new function in public goes to authenticated and service_role, not to
-- PUBLIC (20260929120545). Set first, so every function below is created as production creates them.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DATABASE postgres SET timezone TO 'UTC';
SET timezone TO 'UTC';
CREATE TYPE public.table_booking_type AS ENUM ('regular', 'sunday_lunch', 'christmas');
CREATE TYPE public.table_booking_status AS ENUM ('pending_payment', 'confirmed', 'cancelled', 'no_show', 'completed',
  'pending_card_capture', 'visited_waiting_for_review', 'review_clicked');
CREATE TYPE public.payment_status AS ENUM ('pending', 'completed', 'failed', 'refunded', 'partial_refund');
CREATE TYPE public.table_booking_payment_method AS ENUM ('payment_link', 'cash', 'paypal');
CREATE TYPE public.table_allocation_overrides AS (
  ignore_minimum boolean, ignore_hold boolean, allow_unjoined boolean, ignore_accessibility boolean);

CREATE TABLE public.booking_periods(id uuid PRIMARY KEY, code text UNIQUE, name text, period_kind text, is_active boolean,
  archived_at timestamptz, starts_on date, ends_on date, preorder_cutoff_days integer, min_notice_hours integer,
  max_party_size integer, legacy_booking_type public.table_booking_type, requires_preorder boolean);
CREATE FUNCTION public.get_booking_period_for_date(p_date date) RETURNS public.booking_periods LANGUAGE sql STABLE
  SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT * FROM public.booking_periods WHERE is_active AND archived_at IS NULL AND p_date BETWEEN starts_on AND ends_on LIMIT 1 $$;

CREATE TABLE public.system_settings(key varchar(100) PRIMARY KEY, value jsonb, description text,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
-- Kitchen pacing is switched off here on purpose: it has its own harnesses, and two parties of 12 plus
-- a party of 8 in one window would trip it and hide what is being tested.
INSERT INTO system_settings(key, value) VALUES
  ('table_allocation_v06_enabled', '{"value": true}'), ('turn_times_enabled', '{"value": true}'),
  ('kitchen_pacing_enabled', '{"value": false}'), ('kitchen_pacing_window_minutes', '{"value": 30}'),
  ('drinks_arrivals_ceiling', '{"value": 40}'), ('table_booking_max_party_online', '{"value": 20}');
INSERT INTO system_settings VALUES
  ('christmas_staff_max_party', '{"value": 60}',
   'The largest Christmas party staff can book in the management app. The website stays at 20.',
   '2026-11-06T21:00:00+00:00', '2026-11-06T21:00:00+00:00'),
  ('table_booking_max_party_staff', '{"value": 40}', 'Largest party staff can accept.',
   '2026-07-29T06:28:55.110028+00:00', '2026-07-29T06:28:55.110028+00:00'),
  ('drinks_bump_enabled', '{"value": true}', 'A food booking may relocate a soft-assigned drinks booking.',
   '2026-07-29T06:28:55.110028+00:00', '2026-07-29T07:53:51.007574+00:00'),
  ('drinks_bump_protection_minutes', '{"value": 60}', 'A drinks booking starting within this many minutes is never moved.',
   '2026-07-29T06:28:55.110028+00:00', '2026-07-29T06:28:55.110028+00:00');

CREATE TABLE public.private_bookings(id uuid PRIMARY KEY, status text, event_date date, start_time time,
  guest_count integer, date_tbd boolean DEFAULT false, deposit_paid_date timestamptz, hold_expiry timestamptz);
CREATE TABLE public.catering_packages(id uuid PRIMARY KEY, name text, category text, pricing_model text,
  requires_waiver boolean DEFAULT false);
CREATE TABLE public.private_booking_items(booking_id uuid, item_type text, package_id uuid, quantity numeric);
CREATE TABLE public.events(id uuid PRIMARY KEY, name text, date date, time text, start_datetime timestamptz,
  event_status text);
CREATE TABLE public.bookings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event_id uuid, seats integer, status text,
  hold_expires_at timestamptz);
CREATE TABLE public.special_hours(date date PRIMARY KEY, opens time, closes time, kitchen_opens time, kitchen_closes time,
  is_closed boolean, is_kitchen_closed boolean, kitchen_pace_covers integer, kitchen_walk_in_reserve integer);
CREATE TABLE public.business_hours(day_of_week integer, opens time, closes time, kitchen_opens time, kitchen_closes time,
  is_closed boolean, is_kitchen_closed boolean);
INSERT INTO business_hours VALUES (0, '12:00', '23:00', '12:00', '21:00', false, false);

CREATE TABLE public.tables(id uuid PRIMARY KEY, table_number text NOT NULL, name text, capacity integer NOT NULL,
  is_bookable boolean NOT NULL DEFAULT true, area text, priority integer NOT NULL DEFAULT 100,
  bar_priority integer NOT NULL DEFAULT 100, min_party_size integer NOT NULL DEFAULT 1,
  step_free boolean NOT NULL DEFAULT true, standard_height boolean NOT NULL DEFAULT true,
  high_chair_capable boolean NOT NULL DEFAULT true);
CREATE TABLE public.table_join_links(table_id uuid NOT NULL REFERENCES public.tables(id),
  join_table_id uuid NOT NULL REFERENCES public.tables(id), PRIMARY KEY (table_id, join_table_id),
  CHECK (table_id <> join_table_id), CHECK (table_id < join_table_id));
CREATE TABLE public.table_holds(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scope text NOT NULL DEFAULT 'table',
  table_id uuid REFERENCES public.tables(id), hold_type text NOT NULL, status text NOT NULL DEFAULT 'active',
  starts_on date NOT NULL, ends_on date, day_of_week smallint, starts_at time NOT NULL DEFAULT '00:00',
  ends_at time NOT NULL DEFAULT '23:59');

-- The columns the booking function writes and the planner reads, with production's types and defaults.
CREATE TABLE public.table_bookings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid,
  booking_reference text, booking_date date, booking_time time, booking_type public.table_booking_type,
  status public.table_booking_status, party_size integer, committed_party_size integer,
  special_requirements text, duration_minutes integer, source text, confirmed_at timestamptz,
  booking_purpose text DEFAULT 'food', hold_expires_at timestamptz,
  payment_method public.table_booking_payment_method, payment_status public.payment_status,
  start_datetime timestamptz, end_datetime timestamptz, sunday_preorder_cutoff_at timestamptz,
  deposit_waived boolean NOT NULL DEFAULT false, high_chair_count integer NOT NULL DEFAULT 0,
  is_outside_seating boolean NOT NULL DEFAULT false, requires_accessible_table boolean NOT NULL DEFAULT false,
  table_pinned boolean NOT NULL DEFAULT false, assignment_soft boolean NOT NULL DEFAULT false,
  created_at timestamptz, updated_at timestamptz, left_at timestamptz, seated_at timestamptz,
  event_id uuid, event_booking_id uuid, is_venue_event boolean NOT NULL DEFAULT false,
  booking_period_id uuid, booking_period_code text, booking_period_name text, booking_period_answer boolean,
  booking_period_requires_preorder boolean, deposit_rule text, deposit_basis text, deposit_rate numeric,
  deposit_amount numeric, deposit_refund_cutoff_days integer, deposit_refund_policy text,
  christmas_course_counts integer[]);
COMMENT ON COLUMN public.table_bookings.assignment_soft IS
  'The booking holds a table but will yield it to a food booking that has nowhere else to go, provided it has a valid alternative itself. Drinks bookings only.';
CREATE TABLE public.booking_table_assignments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  table_booking_id uuid NOT NULL REFERENCES public.table_bookings(id),
  table_id uuid NOT NULL REFERENCES public.tables(id), start_datetime timestamptz NOT NULL,
  end_datetime timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.event_communal_seat_allocations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_booking_id uuid NOT NULL REFERENCES public.bookings(id), table_id uuid NOT NULL REFERENCES public.tables(id),
  start_datetime timestamptz NOT NULL, end_datetime timestamptz NOT NULL);
CREATE TABLE public.booking_holds(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), hold_type text, table_booking_id uuid,
  seats_or_covers_held integer, status text, scheduled_sms_send_time timestamptz, expires_at timestamptz,
  created_at timestamptz, updated_at timestamptz);
CREATE TABLE public.audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, user_email text,
  operation_type text NOT NULL, resource_type text NOT NULL, resource_id text, operation_status text NOT NULL,
  old_values jsonb, new_values jsonb, additional_info jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_logs_operation_status_check CHECK (operation_status IN ('success', 'failure')));
CREATE TABLE public.outside_reservations(table_booking_id uuid, tables_reserved integer, capacity_basis integer,
  starts_at timestamptz, ends_at timestamptz);
CREATE TABLE public.booking_period_menu_items(id uuid PRIMARY KEY, period_id uuid, course text, is_active boolean);

-- Helpers the functions call that are not under test: stubs with production's signatures. The private
-- block stub reads a fixture table so a test can block a table; the real trigger and the real allocator
-- both ask it.
CREATE TABLE fixture_private_blocks(table_id uuid, start_datetime timestamptz, end_datetime timestamptz);
CREATE FUNCTION public.is_table_blocked_by_private_booking_v05(p_table_id uuid, p_start timestamptz, p_end timestamptz, p_exclude uuid)
  RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM fixture_private_blocks b
                  WHERE b.table_id = p_table_id AND b.start_datetime < p_end AND b.end_datetime > p_start) $$;
CREATE FUNCTION public.is_active_event_booking_for_capacity_v01(p_status text, p_hold_expires_at timestamptz)
 RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT p_status = 'confirmed' OR (p_status = 'pending_payment' AND (p_hold_expires_at IS NULL OR p_hold_expires_at > now())); $$;
CREATE FUNCTION public.business_hours_for_date(p_date date) RETURNS SETOF public.business_hours LANGUAGE sql STABLE AS $$
  SELECT * FROM public.business_hours LIMIT 1 $$;
CREATE FUNCTION public.table_booking_within_service_window_v06(date, time, text, boolean) RETURNS boolean
  LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.count_high_chairs_in_window(timestamptz, timestamptz, uuid) RETURNS integer
  LANGUAGE sql AS $$ SELECT 0 $$;
CREATE FUNCTION public.outside_private_hire_windows(p_booking_id uuid DEFAULT NULL)
  RETURNS TABLE(booking_id uuid, blocked_start timestamptz, blocked_end timestamptz)
  LANGUAGE sql AS $$ SELECT NULL::uuid, NULL::timestamptz, NULL::timestamptz WHERE false $$;
CREATE FUNCTION public.christmas_course_policy_v01(p_booking_date date) RETURNS jsonb LANGUAGE sql AS $$
  SELECT '{"multiple_courses_available": true}'::jsonb $$;
-- Groups of 7 or more owe 10 pounds a head, as production's resolver does since 6 December 2026.
CREATE FUNCTION public.resolve_table_booking_deposit(p_party_size integer, p_date date, p_period uuid, p_accepted boolean,
  p_waived boolean) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('ok', true, 'required', p_party_size >= 7 AND NOT p_waived,
    'amount', CASE WHEN p_party_size >= 7 AND NOT p_waived THEN p_party_size * 10 ELSE 0 END,
    'rule', 'group', 'basis', 'per_head', 'rate', 10, 'refund_cutoff_days', 2, 'refund_policy', 'two_days',
    'reason', NULL) $$;
-- Runs a query and returns its single text value, or the error it raised.
CREATE FUNCTION fixture_try(p_query text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_out text;
BEGIN
  EXECUTE p_query INTO v_out;
  RETURN v_out;
EXCEPTION WHEN OTHERS THEN RETURN 'error: ' || SQLERRM;
END $$;
-- Runs a query that writes, returns its single text value, and undoes the writes.
CREATE FUNCTION fixture_probe(p_query text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_out text;
BEGIN
  BEGIN
    EXECUTE p_query INTO v_out;
    RAISE EXCEPTION 'probe' USING ERRCODE = 'P0001', DETAIL = v_out;
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    GET STACKED DIAGNOSTICS v_out = PG_EXCEPTION_DETAIL;
    RETURN v_out;
  END;
END $$;
"""

FAIL_TRIGGER = """
-- A trigger that refuses an insert onto High 4 while a fixture flag is set: a move that cannot be made.
CREATE TABLE fixture_flags(name text PRIMARY KEY);
CREATE FUNCTION fixture_refuse_high4() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM fixture_flags WHERE name = 'refuse_high4') AND NEW.table_id = '%s' THEN
    RAISE EXCEPTION 'fixture refuses this row' USING ERRCODE = '23P01';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zz_fixture_refuse BEFORE INSERT ON public.booking_table_assignments
  FOR EACH ROW EXECUTE FUNCTION fixture_refuse_high4();
""" % KEYS['high4']


def passages():
    """The (step, function, old, new) passages exactly as the second migration states them."""
    text = PATHS.read_text()
    start = text.index('DO $patch$')
    values = text[start:text.index(') AS t(step', start)]
    found = re.findall(r"\((\d+), '(\w+)',\n\$old\$(.*?)\$old\$,\n\$new\$(.*?)\$new\$\)", values, re.S)
    if len(found) != 7:
        raise RuntimeError(f'FAIL expected 7 passages in the migration, found {len(found)}')
    return [(int(step), name, old, new) for step, name, old, new in found]


def main():
    with tempfile.TemporaryDirectory(prefix='repack-') as tmp:
        work = Path(tmp)
        cluster, socket = work / 'data', work / 'socket'
        socket.mkdir()
        env = dict(os.environ)
        if sys.platform == 'darwin' and not env.get('LC_ALL'):
            # Homebrew's postmaster refuses to start on macOS without a valid locale in the environment.
            env['LC_ALL'] = 'en_US.UTF-8'
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True, capture_output=True, env=env)
        subprocess.run([
            str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'),
            '-o', f"-c listen_addresses='' -c unix_socket_directories='{socket}'", '-w', 'start',
        ], check=True, capture_output=True, env=env)
        command = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1']

        def sql(text):
            done = subprocess.run(command, input=text, text=True, capture_output=True, env=env)
            if done.returncode:
                raise RuntimeError(done.stderr)
            return done.stdout.strip()

        def check(expression, label):
            if sql(f'SELECT ({expression})::text;') != 'true':
                raise RuntimeError('FAIL ' + label)
            print('PASS ' + label)

        def expect(actual, wanted, label):
            if actual != wanted:
                raise RuntimeError(f'FAIL {label}: expected {wanted!r}, got {actual!r}')
            print(f'PASS {label}')

        def refused(text, fragment, label):
            try:
                sql(text)
            except RuntimeError as error:
                if fragment not in str(error):
                    raise
                print('PASS ' + label)
            else:
                raise RuntimeError('FAIL ' + label)

        def functiondef(name):
            return f"(SELECT pg_get_functiondef(oid) FROM pg_proc WHERE proname = '{name}')"

        def md5_of(name):
            return sql(f"SELECT md5(pg_get_functiondef(oid)) FROM pg_proc WHERE proname = '{name}';")

        def literal(value):
            return "'" + value.replace("'", "''") + "'"

        # ---- fixtures -----------------------------------------------------------------------------------
        def clear():
            sql('DELETE FROM audit_logs; DELETE FROM booking_holds; DELETE FROM booking_table_assignments; '
                'DELETE FROM table_bookings; DELETE FROM table_holds; DELETE FROM fixture_private_blocks;')

        def book(party, tables, start='19:00', minutes=165, purpose='food', status='confirmed', pinned=False,
                 seated=False, outside=False, accessible=False, event=False, high_chairs=0, day=DAY):
            """A live booking holding `tables`, written through the real integrity trigger."""
            ids = ', '.join(f"'{KEYS[t]}'::uuid" for t in tables)
            begin = f"('{day} {start}+00')::timestamptz"
            return sql(
                "WITH b AS (INSERT INTO table_bookings(customer_id, status, party_size, committed_party_size, booking_date, "
                "booking_time, booking_purpose, start_datetime, end_datetime, table_pinned, seated_at, is_outside_seating, "
                "requires_accessible_table, high_chair_count, event_id) VALUES "
                f"('{CUSTOMER}', '{status}', {party}, {party}, '{day}', '{start}', '{purpose}', {begin}, "
                f"{begin} + interval '{minutes} minutes', {str(pinned).lower()}, {'now()' if seated else 'NULL'}, "
                f"{str(outside).lower()}, {str(accessible).lower()}, {high_chairs}, "
                f"{'gen_random_uuid()' if event else 'NULL'}) RETURNING id, start_datetime, end_datetime) "
                "INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime) "
                f"SELECT b.id, t, b.start_datetime, b.end_datetime FROM b, unnest(ARRAY[{ids}]) AS t RETURNING table_booking_id;"
            ).splitlines()[0]

        def tables_of(booking_id):
            return sql("SELECT coalesce(string_agg(t.name, ' + ' ORDER BY t.name), '') FROM booking_table_assignments a "
                       f"JOIN tables t ON t.id = a.table_id WHERE a.table_booking_id = '{booking_id}';")

        def window_of(booking_id):
            return sql(f"SELECT min(start_datetime)::text || ' ' || max(end_datetime)::text FROM booking_table_assignments "
                       f"WHERE table_booking_id = '{booking_id}';")

        def set_repack(on):
            sql(f"UPDATE system_settings SET value = '{{\"value\": {str(on).lower()}}}' WHERE key = 'table_repack_enabled';")

        def plan(party, now=NOW_FAR, purpose='food', accessible=False, high_chairs=0, start='19:00', minutes=165,
                 channel='online', day=DAY):
            raw = sql(
                f"SELECT plan_table_repack('{day} {start}+00', ('{day} {start}+00')::timestamptz + interval '{minutes} minutes', "
                f"{party}, '{purpose}', {high_chairs}, {str(accessible).lower()}, '{channel}', NULL, '{now}')::text;")
            return json.loads(raw) if raw else None

        def core_call(party, purpose='food', time='19:00', day=DAY, channel='online', accessible=False):
            return (f"SELECT create_table_booking_core_v06('{CUSTOMER}', '{day}', '{time}', {party}, '{purpose}', NULL, false, "
                    f"'brand_site', false, false, false, 0, false, {str(accessible).lower()}, '{channel}', false, 20, NULL, "
                    f"NULL, NULL, NULL)::text")

        def core(party, **kw):
            return json.loads(sql(core_call(party, **kw) + ';'))

        def core_probe(party, **kw):
            raw = sql(f"SELECT fixture_probe({literal(core_call(party, **kw))});")
            return json.loads(raw)

        def availability(party, purpose='food', channel='online', day=DAY):
            raw = json.loads(sql(f"SELECT check_table_availability_v06('{day}', {party}, '{purpose}', false, false, 0, '{channel}')::text;"))
            if raw.get('calculation_state') != 'complete':
                raise RuntimeError(f'FAIL availability did not compute: {raw}')
            return {slot['time']: slot for slot in raw['slots']}

        def state(booking_ids=()):
            ids = ', '.join(f"'{i}'" for i in booking_ids) or "'00000000-0000-0000-0000-000000000000'"
            return sql("SELECT md5(coalesce((SELECT string_agg(concat_ws('|', table_booking_id, table_id, start_datetime, end_datetime), ';' "
                       "ORDER BY table_booking_id, table_id) FROM booking_table_assignments), '') || '#' || "
                       "coalesce((SELECT string_agg(concat_ws('|', id, status, table_pinned, party_size, start_datetime), ';' ORDER BY id) "
                       "FROM table_bookings), '') || '#' || (SELECT count(*) FROM audit_logs)::text || '#' || "
                       "(SELECT count(*) FROM booking_holds)::text);")

        def six_december():
            """Two parties of 12 fill the Dining Room; small parties sit on Low 4a and Low 4b."""
            clear()
            big_one = book(12, ['dr6a', 'dr6b'])
            big_two = book(12, ['dr4a', 'dr4b', 'dr6c'])
            small_a = book(2, ['low4a'])
            small_b = book(2, ['low4b'])
            return big_one, big_two, small_a, small_b

        # ---- the sweep (as table-join-protect-postgres.py does it) --------------------------------------
        def sweep_call(function, party, purpose, channel, extra=''):
            return (f"{function}('{DAY} 19:00+00', '{DAY} 21:00+00', {party}, '{purpose}', 0, false, NULL, '{channel}', NULL, NULL, "
                    f"'{NOW_FAR}'{extra})")

        def snapshot(function, party, purpose, channel, extra=''):
            return sql(f"SELECT coalesce(string_agg(concat_ws('|', table_ids::text, rank::text, coalesce(reason_code, 'valid'), "
                       f"total_capacity::text, worst_priority::text, table_count::text, table_names::text), E'\\n' "
                       f"ORDER BY table_ids::text), '') FROM {sweep_call(function, party, purpose, channel, extra)};")

        def occupy(*keys):
            for key in keys:
                book(2, [key], start='19:00', minutes=120)

        scenarios = []
        for purpose in ('food', 'drinks'):
            for channel in ('online', 'staff'):
                for occupied, held in (([], []), (DINING_ROOM, []), (DINING_ROOM, ['high4']),
                                       (DINING_ROOM + ['small'], ['high4']), (DINING_ROOM + ['small', 'high4'], []),
                                       (['low4a'], []), (['dr4a', 'dr4b'], ['low4a']),
                                       (DINING_ROOM + ['small', 'high4', 'big', 'low4b'], [])):
                    for party in (1, 2, 3, 4, 5, 6, 7, 8, 10, 12):
                        scenarios.append((occupied, held, party, purpose, channel))

        def capture(function='public.find_table_allocation_candidates', extra=''):
            out = []
            for occupied, held, party, purpose, channel in scenarios:
                clear()
                occupy(*occupied)
                for key in held:
                    sql(f"INSERT INTO table_holds(table_id, hold_type, starts_on) VALUES ('{KEYS[key]}', 'walk_in_hold', '2036-01-01');")
                out.append(snapshot(function, party, purpose, channel, extra))
            clear()
            return out

        try:
            sql(SETUP)
            sql("INSERT INTO tables(id, table_number, name, capacity, area, priority, bar_priority, min_party_size, step_free, standard_height) VALUES "
                + ', '.join(f"('{i}', '{n}', '{name}', {cap}, '{area}', {p}, {bp}, {mp}, {str(sf).lower()}, {str(sh).lower()})"
                            for _, i, n, name, cap, area, p, bp, mp, sf, sh in FLOOR) + ';')
            sql('INSERT INTO table_join_links(table_id, join_table_id) VALUES '
                + ', '.join(f"(LEAST('{KEYS[a]}'::uuid, '{KEYS[b]}'::uuid), GREATEST('{KEYS[a]}'::uuid, '{KEYS[b]}'::uuid))"
                            for a, b in JOINS) + ';')
            for name in ('table_booking_setting_type', 'get_setting_int', 'get_setting_bool'):
                sql(x.block(x.SETTINGS_RPC, name, '\n$$;'))
            sql(LIVENESS.read_text())
            sql(ALLOCATOR.read_text())
            sql(JOIN_PROTECT.read_text())
            # The real assignment-integrity trigger, attached the way 20260509000010 attached it.
            sql(TRIGGER.read_text())
            sql("CREATE TRIGGER trg_enforce_booking_table_assignment_integrity_v05 BEFORE INSERT OR UPDATE ON public.booking_table_assignments "
                "FOR EACH ROW EXECUTE FUNCTION public.enforce_booking_table_assignment_integrity_v05();")
            # The chain production went through, as christmas-online-26-postgres.py loads it.
            for name, source in x.SOURCES.items():
                sql(x.definition(source, name) + ';')
            sql(x.LONE_PARTY.read_text())
            sql(x.block(x.RELEASE_3, 'private_booking_occupies_space', '$function$;'))
            sql(x.KITCHEN_FOOD.read_text())
            sql(x.patch_block(x.TURNED_AWAY))
            sql(x.patch_block(x.DEPOSIT_LEDGER))
            sql(x.RULES_AGREE.read_text())
            sql(x.definition(x.FOOD_LINK, 'create_table_booking_staff_v06') + ';')
            sql(x.definition(x.SERVER_ONLY, 'create_table_booking_public_v06') + ';')
            sql(x.definition(x.CUTOFF_MESSAGE, 'create_table_booking_christmas_v01') + ';')
            sql(x.MIGRATION.read_text())
            for name in x.PRODUCTION_MD5:
                sql(f"REVOKE ALL ON FUNCTION public.{name} FROM PUBLIC, anon, authenticated;"
                    f"GRANT EXECUTE ON FUNCTION public.{name} TO service_role;")
            sql(FAIL_TRIGGER)

            for name, wanted in LIVE_MD5.items():
                expect(md5_of(name), wanted, f'{name} starts as production holds it (md5 of pg_get_functiondef)')
            check("(SELECT length(pg_get_functiondef(oid)) FROM pg_proc WHERE proname = 'create_table_booking_core_v06') = 32976 "
                  "AND (SELECT length(pg_get_functiondef(oid)) FROM pg_proc WHERE proname = 'check_table_availability_v06') = 13577",
                  'and both have production lengths (32976 and 13577)')
            sql('CREATE TABLE original AS SELECT proname::text AS name, pg_get_functiondef(oid) AS def, md5(pg_get_functiondef(oid)) AS sum '
                "FROM pg_proc WHERE proname IN ('find_table_allocation_candidates', 'create_table_booking_core_v06', "
                "'check_table_availability_v06', 'table_booking_settings_keys');")
            original_keys = sql("SELECT md5(pg_get_functiondef(oid)) FROM pg_proc WHERE proname = 'table_booking_settings_keys';")
            acl_before = sql("SELECT string_agg(proname || '=' || coalesce(proacl::text, 'null'), ' ' ORDER BY proname) FROM pg_proc "
                             "WHERE proname IN ('find_table_allocation_candidates', 'create_table_booking_core_v06', "
                             "'check_table_availability_v06', 'table_booking_settings_keys');")

            before = capture()

            def behaviour():
                """Everything a guest or a till can see, with the setting off, with ids and clocks removed."""
                out = []
                for floor in ('empty', 'six_december', 'dining_room_full'):
                    clear()
                    if floor == 'six_december':
                        six_december()
                    elif floor == 'dining_room_full':
                        for key in DINING_ROOM:
                            book(2, [key])
                    for party, purpose in ((2, 'food'), (4, 'food'), (8, 'food'), (3, 'drinks')):
                        raw = json.loads(sql(f"SELECT check_table_availability_v06('{DAY}', {party}, '{purpose}', false, false, 0, 'online')::text;"))
                        out.append(json.dumps(raw, sort_keys=True))
                        got = json.loads(sql(f"SELECT fixture_probe({literal(core_call(party, purpose=purpose))});"))
                        for volatile in ('table_booking_id', 'booking_reference', 'hold_expires_at'):
                            got.pop(volatile, None)
                        out.append(json.dumps(got, sort_keys=True))
                clear()
                return out

            behaviour_before = behaviour()

            # A migration rolled back changes nothing.
            sql('BEGIN;' + PLANNER.read_text().replace('\nBEGIN;\n', '\n', 1).replace('\nCOMMIT;\n', '\n') + 'ROLLBACK;')
            for name in ('find_table_allocation_candidates',):
                expect(md5_of(name), LIVE_MD5[name], f'a rolled-back run leaves {name} alone')
            check("NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname IN ('plan_table_repack', 'find_table_allocation_candidates_v2'))",
                  'and creates nothing')

            # ---- drift guards -----------------------------------------------------------------------------
            moved = sql("SELECT pg_get_functiondef(oid) FROM pg_proc WHERE proname = 'find_table_allocation_candidates';"
                        ).replace('v.capacity ASC, v.priority ASC', 'v.priority ASC, v.capacity ASC')
            original_allocator = sql(f"SELECT def FROM original WHERE name = 'find_table_allocation_candidates';")
            sql(moved + ';')
            refused(PLANNER.read_text(), 'has changed since this migration was written',
                    'a moved allocator makes the planner migration fail loudly')
            sql(original_allocator + ';')
            expect(md5_of('find_table_allocation_candidates'), LIVE_MD5['find_table_allocation_candidates'],
                   'the original allocator is back for the real run')
            refused(PATHS.read_text(), 'plan_table_repack is absent', 'the second migration refuses to run before the first')

            # ---- step 1: the planner ---------------------------------------------------------------------
            sql(PLANNER.read_text())
            wrapper_md5 = md5_of('find_table_allocation_candidates')
            if wrapper_md5 == LIVE_MD5['find_table_allocation_candidates']:
                raise RuntimeError('FAIL the planner migration did not turn the allocator into a wrapper')
            print('PASS the allocator is now a wrapper over v2')
            check("(SELECT count(*) FROM pg_proc WHERE proname = 'find_table_allocation_candidates') = 1 AND "
                  "(SELECT count(*) FROM pg_proc WHERE proname = 'find_table_allocation_candidates_v2') = 1 AND "
                  "(SELECT count(*) FROM pg_proc WHERE proname = 'plan_table_repack') = 1", 'one overload of each')
            check("(SELECT prosrc FROM pg_proc WHERE proname = 'find_table_allocation_candidates') NOT LIKE '%FROM public.tables%'",
                  'the wrapper holds no allocator logic')
            refused(PLANNER.read_text(), 'has changed since this migration was written', 'a second run of the planner migration is refused')

            after_wrapper = capture()
            if after_wrapper != before:
                for (occupied, held, party, purpose, channel), b, a in zip(scenarios, before, after_wrapper):
                    if b != a:
                        raise RuntimeError(f'FAIL the wrapper differs: {occupied} {held} {party} {purpose} {channel}\n{b}\n{a}')
            print(f'PASS the wrapper returns identical rows to the old body (every column, rank and rejected row) across {len(scenarios)} scenarios')
            via_v2 = capture('public.find_table_allocation_candidates_v2', ", NULL, NULL")
            if via_v2 != before:
                raise RuntimeError('FAIL v2 with both new arguments NULL differs from the old body')
            print('PASS v2 with both new arguments NULL returns the same rows as the old body')

            # v2's two arguments, on their own.
            clear()
            for key in DINING_ROOM:
                book(2, [key])
            occupant = book(4, ['low4a'])
            sql_names = ("SELECT coalesce(string_agg(array_to_string(table_names, '+'), ',' ORDER BY rank), '') "
                         "FROM public.find_table_allocation_candidates_v2('%s 19:00+00', '%s 21:00+00', 4, 'food', 0, false, NULL, 'staff', NULL, NULL, '%s'%s) WHERE rank = 1;")
            expect(sql(sql_names % (DAY, DAY, NOW_FAR, '')), 'High 4', 'v2 baseline: a party of 4, Dining Room and Low 4a taken: High 4 (join protect)')
            for key in ('small', 'big', 'high4', 'low4b'):
                book(2, [key])
            expect(sql(sql_names % (DAY, DAY, NOW_FAR, '')), '', 'v2 baseline: nothing is free for a party of 4 on a full floor')
            expect(sql(sql_names % (DAY, DAY, NOW_FAR, f", ARRAY['{occupant}']::uuid[], NULL")), 'Low 4a',
                   'p_ignore_booking_ids: ignoring the booking on Low 4a frees Low 4a')
            clear()
            expect(sql(sql_names % (DAY, DAY, NOW_FAR, f", NULL, ARRAY['{KEYS['low4a']}','{KEYS['high4']}','{KEYS['small']}','{KEYS['big']}']::uuid[]")),
                   'Dining Room 4a', 'p_virtual_occupied_table_ids: the named tables are occupied though nothing holds them (free floor: Dining Room 4a)')
            check(f"(SELECT reason_code FROM public.find_table_allocation_candidates_v2('{DAY} 19:00+00', '{DAY} 21:00+00', 4, 'food', 0, false, "
                  f"NULL, 'staff', NULL, NULL, '{NOW_FAR}', NULL, ARRAY['{KEYS['low4a']}']::uuid[]) WHERE table_names = ARRAY['Low 4a']) = 'table_occupied'",
                  'and they are reported as table_occupied')

            # Dormant: nothing calls the planner yet, and with the setting off it answers NULL.
            clear()
            six_december()
            expect(sql(f"SELECT (plan_table_repack('{DAY} 19:00+00', '{DAY} 21:45+00', 8, 'food', 0, false, 'online', NULL, '{NOW_FAR}') IS NULL)::text;"),
                   'true', 'with table_repack_enabled off the planner answers NULL (and the seeded value is false)')
            expect(sql("SELECT value ->> 'value' FROM system_settings WHERE key = 'table_repack_enabled';"), 'false', 'the setting is seeded false')
            early = core_probe(8)
            expect(f"{early['state']}:{early['reason']}", 'blocked:no_table',
                   'before the second migration the booking function still answers no_table for the 6 December party of 8')

            # ---- step 2: the booking paths --------------------------------------------------------------
            clear()
            refused(PATHS.read_text().replace('1c2c635f3c2a742f04592818a21d8f03', '00000000000000000000000000000000'),
                    'has changed since this migration was written', 'a booking function that has moved on makes the second migration fail loudly')
            expect(md5_of('create_table_booking_core_v06'), LIVE_MD5['create_table_booking_core_v06'], 'and the refused run left it alone')
            sql('BEGIN;' + PATHS.read_text().replace('\nBEGIN;\n', '\n', 1).replace('\nCOMMIT;\n', '\n') + 'ROLLBACK;')
            for name in ('create_table_booking_core_v06', 'check_table_availability_v06'):
                expect(md5_of(name), LIVE_MD5[name], f'a rolled-back run leaves {name} alone')

            sql(PATHS.read_text())
            patched = {name: md5_of(name) for name in ('create_table_booking_core_v06', 'check_table_availability_v06', 'table_booking_settings_keys')}
            for name in ('create_table_booking_core_v06', 'check_table_availability_v06'):
                if patched[name] == LIVE_MD5[name]:
                    raise RuntimeError(f'FAIL {name} did not change')

            # Each body differs from the original by exactly its passages.
            for name in ('create_table_booking_core_v06', 'check_table_availability_v06', 'table_booking_settings_keys'):
                rebuilt = sql(f"SELECT def FROM original WHERE name = '{name}';")
                for step, function, old, new in passages():
                    if function != name:
                        continue
                    if rebuilt.count(old) != 1:
                        raise RuntimeError(f'FAIL {name} step {step}: the old passage is not there exactly once')
                    rebuilt = rebuilt.replace(old, new)
                current = sql(f"SELECT pg_get_functiondef(oid) FROM pg_proc WHERE proname = '{name}';")
                if rebuilt != current:
                    raise RuntimeError(f'FAIL {name}: the definition changed outside its passages')
                print(f'PASS {name}: only the stated passages change')
            check("table_booking_settings_keys('holds') = ARRAY['hold_release_lead_hours','table_holds_enabled','table_repack_enabled']",
                  "the Settings registry: 'holds' now carries table_repack_enabled")
            check("validate_table_booking_settings('holds', '{\"table_repack_enabled\": {\"value\": true}}') IS NULL",
                  'and the validator accepts it as a boolean')
            check("validate_table_booking_settings('holds', '{\"table_repack_enabled\": {\"value\": 3}}') LIKE '%must be true or false'",
                  'and refuses a number')

            sql(PATHS.read_text())
            for name, wanted in patched.items():
                expect(md5_of(name), wanted, f'{name}: a second run of the booking paths migration is a no-op')

            # Grants, from production's default privileges.
            for name in ('find_table_allocation_candidates', 'find_table_allocation_candidates_v2', 'plan_table_repack',
                         'create_table_booking_core_v06', 'check_table_availability_v06', 'table_booking_settings_keys'):
                oid = f"(SELECT oid FROM pg_proc WHERE proname = '{name}')"
                check(f"has_function_privilege('service_role', {oid}, 'EXECUTE') AND NOT has_function_privilege('anon', {oid}, 'EXECUTE') "
                      f"AND NOT has_function_privilege('authenticated', {oid}, 'EXECUTE') AND NOT EXISTS (SELECT 1 FROM pg_proc q, aclexplode(q.proacl) a WHERE q.oid = {oid} AND a.grantee = 0)",
                      f'{name}: service_role only (no anon, no authenticated, no PUBLIC)')
            expect(sql("SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' "
                       "AND p.prosecdef AND p.proconfig IS NULL;"), '0', 'no SECURITY DEFINER function has lost its search_path')
            check(f"(SELECT prosecdef AND provolatile = 's' AND proconfig = ARRAY['search_path=public'] FROM pg_proc WHERE proname = 'plan_table_repack')",
                  'plan_table_repack is SECURITY DEFINER, STABLE, search_path public')
            check("(SELECT provolatile = 'v' AND prosecdef FROM pg_proc WHERE proname = 'create_table_booking_core_v06')",
                  'create_table_booking_core_v06 is still VOLATILE and SECURITY DEFINER')
            refused(f"SET ROLE authenticated; SELECT plan_table_repack('{DAY} 19:00+00', '{DAY} 21:45+00', 8, 'food', 0, false, 'online', NULL, now());",
                    'permission denied', 'a real call as authenticated is refused')
            refused(f"SET ROLE anon; SELECT * FROM find_table_allocation_candidates_v2('{DAY} 19:00+00', '{DAY} 21:45+00', 8);",
                    'permission denied', 'a real call to v2 as anon is refused')

            # ---- the planner as production holds it misses two valid plans ----------------------------------
            def scenario_a():
                """A flexible party of 3 on Low 4a, an accessible party of 2 on Low 4b; Dining Room 4a, High 4 and
                Small Bay free; every other table pinned and occupied."""
                clear()
                for key in ('dr4b', 'dr6a', 'dr6b', 'dr6c', 'big'):
                    book(2, [key], pinned=True)
                flexible = book(3, ['low4a'])
                accessible = book(2, ['low4b'], accessible=True)
                return flexible, accessible

            def scenario_b():
                """The Dining Room full and pinned; a party of 6 on Big Bay that has nowhere to go; parties of 2 on
                Low 4a and Low 4b; High 4 and Small Bay free."""
                clear()
                for key in DINING_ROOM:
                    book(2, [key], pinned=True)
                big_bay = book(6, ['big'])
                small_a = book(2, ['low4a'])
                small_b = book(2, ['low4b'])
                return big_bay, small_a, small_b

            set_repack(True)
            scenario_a()
            if plan(8) is not None:
                raise RuntimeError('FAIL scenario (a): the planner in production was expected to miss this plan')
            scenario_b()
            if plan(6) is not None:
                raise RuntimeError('FAIL scenario (b): the planner in production was expected to miss this plan')
            print('PASS before the search migration both reviewer scenarios (a: backtracking, b: joined sets) have no plan: the gaps are real')
            set_repack(False)

            # ---- the search migration -----------------------------------------------------------------------
            search_text = SEARCH.read_text()
            if re.search(r'\b(drop|delete)\b', search_text, re.I):
                raise RuntimeError('FAIL the search migration text contains DROP or DELETE')
            print('PASS the search migration text contains neither DROP nor DELETE')
            expect(md5_of('plan_table_repack'), PLANNER_V1_MD5, 'plan_table_repack starts as 20261210200218 left it (the guard value)')
            check(f"position('{PLANNER_V1_MD5}' in {literal(search_text)}) > 0", 'and the migration guards on exactly that md5')
            planner_v1_def = sql("SELECT pg_get_functiondef(oid) FROM pg_proc WHERE proname = 'plan_table_repack';")
            sql(planner_v1_def.replace('constant integer := 10', 'constant integer := 11') + ';')
            refused(search_text, 'has changed since this migration was written', 'a planner that has moved on makes the search migration fail loudly')
            check("NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'plan_table_repack_relocate')", 'and the refused run created nothing')
            sql(planner_v1_def + ';')
            expect(md5_of('plan_table_repack'), PLANNER_V1_MD5, 'the original planner is back for the real run')
            sql('BEGIN;' + search_text.replace('\nBEGIN;\n', '\n', 1).replace('\nCOMMIT;\n', '\n') + 'ROLLBACK;')
            expect(md5_of('plan_table_repack'), PLANNER_V1_MD5, 'a rolled-back run leaves the planner alone')

            sql(search_text)
            planner_v2_md5 = md5_of('plan_table_repack')
            if planner_v2_md5 == PLANNER_V1_MD5:
                raise RuntimeError('FAIL the search migration did not change the planner')
            print(f'INFO plan_table_repack md5 before {PLANNER_V1_MD5}, after {planner_v2_md5}')
            check("(SELECT count(*) FROM pg_proc WHERE proname = 'plan_table_repack') = 1 AND "
                  "(SELECT count(*) FROM pg_proc WHERE proname = 'plan_table_repack_relocate') = 1", 'one overload of the planner and of the helper')
            refused(search_text, 'has changed since this migration was written', 'a second run of the search migration is refused')
            for name in ('plan_table_repack', 'plan_table_repack_relocate'):
                oid = f"(SELECT oid FROM pg_proc WHERE proname = '{name}')"
                check(f"has_function_privilege('service_role', {oid}, 'EXECUTE') AND NOT has_function_privilege('anon', {oid}, 'EXECUTE') "
                      f"AND NOT has_function_privilege('authenticated', {oid}, 'EXECUTE') "
                      f"AND NOT EXISTS (SELECT 1 FROM pg_proc q, aclexplode(q.proacl) a WHERE q.oid = {oid} AND a.grantee = 0) "
                      f"AND (SELECT prosecdef AND provolatile = 's' AND proconfig = ARRAY['search_path=public'] FROM pg_proc WHERE oid = {oid})",
                      f'{name}: SECURITY DEFINER, STABLE, search_path public, service_role only')
            refused(f"SET ROLE authenticated; SELECT plan_table_repack_relocate('[]'::jsonb, 1, ARRAY[]::uuid[], '[]'::jsonb, ARRAY[]::uuid[], now(), 60);",
                    'permission denied', 'a real call to the helper as authenticated is refused')
            expect(sql("SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' "
                       "AND p.prosecdef AND p.proconfig IS NULL;"), '0', 'no SECURITY DEFINER function has lost its search_path')

            # The rollback of this migration alone, then the migration again.
            sql(ROLLBACK_SEARCH.read_text())
            if sql("SELECT pg_get_functiondef(oid) FROM pg_proc WHERE proname = 'plan_table_repack';") != planner_v1_def:
                raise RuntimeError('FAIL the search rollback did not restore the planner byte for byte')
            expect(md5_of('plan_table_repack'), PLANNER_V1_MD5, 'the search rollback restores the planner byte for byte (md5 matches)')
            check("NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'plan_table_repack_relocate')", 'and removes the helper')
            check("has_function_privilege('service_role', 'plan_table_repack(timestamptz, timestamptz, integer, text, integer, boolean, text, public.table_allocation_overrides, timestamptz)'::regprocedure, 'EXECUTE') "
                  "AND NOT has_function_privilege('anon', 'plan_table_repack(timestamptz, timestamptz, integer, text, integer, boolean, text, public.table_allocation_overrides, timestamptz)'::regprocedure, 'EXECUTE') "
                  "AND NOT has_function_privilege('authenticated', 'plan_table_repack(timestamptz, timestamptz, integer, text, integer, boolean, text, public.table_allocation_overrides, timestamptz)'::regprocedure, 'EXECUTE')",
                  'and the planner is still service_role only')
            sql(search_text)
            expect(md5_of('plan_table_repack'), planner_v2_md5, 'the search migration applies again after its rollback and gives the same planner')

            # ---- the two reviewer scenarios, now planned ---------------------------------------------------
            set_repack(True)
            flexible, accessible = scenario_a()
            started = time.perf_counter()
            found = plan(8)
            spent = time.perf_counter() - started
            if not found:
                raise RuntimeError('FAIL scenario (a): backtracking should find a plan')
            expect(' + '.join(found['table_names']), 'Low 4a + Low 4b', 'scenario (a): the party of 8 takes Low 4a + Low 4b')
            by_booking = {m['booking_id']: m for m in found['moves']}
            expect(' '.join(by_booking[flexible]['to_table_names']), 'High 4', 'scenario (a): the flexible party of 3 goes to High 4, leaving Dining Room 4a')
            expect(' '.join(by_booking[accessible]['to_table_names']), 'Dining Room 4a', 'scenario (a): the accessible party of 2 goes to Dining Room 4a')
            print(f'INFO scenario (a) plan: {spent * 1000:.0f} ms through psql')
            booked_a = core(8)
            expect(booked_a['state'], 'pending_payment', 'scenario (a): the party of 8 books through the booking function')
            expect(tables_of(accessible), 'Dining Room 4a', 'and the accessible party really sits on Dining Room 4a')
            expect(tables_of(flexible), 'High 4', 'and the flexible party on High 4')
            expect(tables_of(booked_a['table_booking_id']), 'Low 4a + Low 4b', 'and the new booking on Low 4a + Low 4b')

            big_bay, small_a, small_b = scenario_b()
            started = time.perf_counter()
            found = plan(6)
            spent = time.perf_counter() - started
            if not found:
                raise RuntimeError('FAIL scenario (b): the joined pass should find a plan')
            expect(' + '.join(found['table_names']), 'Low 4a + Low 4b', 'scenario (b): the party of 6 takes Low 4a + Low 4b')
            expect(','.join(sorted(m['booking_id'] for m in found['moves'])), ','.join(sorted([small_a, small_b])),
                   'scenario (b): the two small parties move, the party on Big Bay does not')
            expect(','.join(sorted(NAMES[t] for m in found['moves'] for t in m['to_table_ids'])), 'High 4,Small Bay',
                   'scenario (b): to High 4 and Small Bay')
            print(f'INFO scenario (b) plan: {spent * 1000:.0f} ms through psql')
            booked_b = core(6)
            expect(booked_b['state'], 'confirmed', 'scenario (b): the party of 6 books through the booking function')
            expect(tables_of(big_bay), 'Big Bay', 'and the party on Big Bay stayed')
            set_repack(False)

            # The search is bounded: a day of parties with nowhere to go still answers fast.
            clear()
            for key in DINING_ROOM + ['small', 'big', 'low4a', 'low4b', 'high4']:
                book(2, [key])
            set_repack(True)
            started = time.perf_counter()
            none = plan(12)
            spent = time.perf_counter() - started
            print(f'INFO an impossible party of 12 on a floor of ten single bookings: {"no plan" if none is None else "a plan"} in {spent * 1000:.0f} ms')
            set_repack(False)

            # ---- setting OFF: identical behaviour ---------------------------------------------------------
            if behaviour() != behaviour_before:
                raise RuntimeError('FAIL with the setting off, availability or the booking function answers differently from before')
            print('PASS setting off: the full availability JSON and the booking function result are identical to before the migrations '
                  '(3 floors, 4 party and purpose pairs, every slot)')
            big_one, big_two, small_a, small_b = six_december()
            reference = state()
            off_core = core_probe(8)
            expect(f"{off_core['state']}:{off_core['reason']}", 'blocked:no_table', 'setting off: the 6 December party of 8 is refused no_table, as before')
            expect(state(), reference, 'setting off: the refused booking left nothing changed')
            off_slots = availability(8)
            if off_slots['19:00']['state'] != 'unavailable' or off_slots['19:00']['public_reason'] != 'tables_full':
                raise RuntimeError(f"FAIL setting off: 19:00 should be tables_full for 8: {off_slots['19:00']}")
            print('PASS setting off: 19:00 is tables_full for a party of 8')
            if plan(8) is not None:
                raise RuntimeError('FAIL setting off: the planner returned a plan')
            print('PASS setting off: the planner answers NULL')
            # A booking that needs no room is untouched by any of this, setting on or off.
            clear()
            plain = core(2)
            expect(plain['state'], 'confirmed', 'setting off: an ordinary booking still confirms')
            if 'repacked_moves' in plain:
                raise RuntimeError('FAIL an ordinary booking carries repacked_moves')
            print('PASS and its result has no repacked_moves key')

            # ---- setting ON: the 6 December replay -------------------------------------------------------
            set_repack(True)
            big_one, big_two, small_a, small_b = six_december()
            started = time.perf_counter()
            planned = plan(8)
            plan_seconds = time.perf_counter() - started
            baseline_started = time.perf_counter()
            sql('SELECT 1;')
            baseline_seconds = time.perf_counter() - baseline_started
            if not planned:
                raise RuntimeError('FAIL no plan for the 6 December party of 8')
            expect(' + '.join(planned['table_names']), 'Low 4a + Low 4b', 'the plan seats the party of 8 on Low 4a + Low 4b')
            moves = {m['booking_id']: m for m in planned['moves']}
            if set(moves) != {small_a, small_b}:
                raise RuntimeError(f'FAIL the plan should move exactly the two small parties: {planned}')
            landed = sorted(NAMES[t] for m in planned['moves'] for t in m['to_table_ids'])
            expect(','.join(landed), 'High 4,Small Bay', 'the two small parties land on stand-alone tables (High 4 and Small Bay)')
            print(f'INFO plan_table_repack on the 6 December fixture: {plan_seconds * 1000:.0f} ms through psql (a bare SELECT 1 costs {baseline_seconds * 1000:.0f} ms)')

            # Availability agrees: 19:00 is open.
            on_slots = availability(8)
            expect(on_slots['19:00']['state'], 'available', 'setting on: 19:00 is available for 8')

            started = time.perf_counter()
            availability(8)
            day_seconds = time.perf_counter() - started
            print(f'INFO check_table_availability_v06 for the whole 6 December day (party of 8, setting on): {day_seconds * 1000:.0f} ms')

            before_state = state()
            booked = core(8)
            expect(booked['state'], 'pending_payment', 'the party of 8 books (a deposit is owed from 7, so pending_payment)')
            expect(' + '.join(booked['table_names']), 'Low 4a + Low 4b', 'on Low 4a + Low 4b')
            check_moves = booked.get('repacked_moves') or []
            if sorted(m['booking_id'] for m in check_moves) != sorted([small_a, small_b]):
                raise RuntimeError(f'FAIL repacked_moves: {check_moves}')
            print('PASS the result carries repacked_moves for exactly the two moved bookings')
            new_id = booked['table_booking_id']
            expect(tables_of(new_id), 'Low 4a + Low 4b', 'the booking holds Low 4a + Low 4b in the table')
            for moved_id, before_window in ((small_a, '2036-07-01 19:00:00+00 2036-07-01 21:45:00+00'),
                                            (small_b, '2036-07-01 19:00:00+00 2036-07-01 21:45:00+00')):
                expect(window_of(moved_id), before_window, 'a moved booking keeps its own start and end')
                if tables_of(moved_id) not in ('High 4', 'Small Bay'):
                    raise RuntimeError(f'FAIL moved booking is on {tables_of(moved_id)}')
            expect(tables_of(big_one), 'Dining Room 6a + Dining Room 6b', 'the first party of 12 did not move')
            expect(tables_of(big_two), 'Dining Room 4a + Dining Room 4b + Dining Room 6c', 'the second party of 12 did not move')
            expect(sql(f"SELECT count(*) FROM table_bookings WHERE id IN ('{small_a}', '{small_b}') AND table_pinned = false AND status = 'confirmed' AND party_size = 2;"),
                   '2', 'the moved bookings are not pinned and their status and party are unchanged')
            audit = json.loads(sql("SELECT coalesce(json_agg(json_build_object('res', resource_id, 'op', operation_type, 'type', resource_type, "
                                   "'status', operation_status, 'user', user_id, 'old', old_values, 'new', new_values, 'info', additional_info) ORDER BY resource_id), '[]') "
                                   "FROM audit_logs;"))
            expect(str(len(audit)), '2', 'two audit rows, one per moved booking')
            for row in audit:
                if row['op'] != 'system_table_move' or row['type'] != 'table_booking' or row['status'] != 'success' or row['user'] is not None:
                    raise RuntimeError(f'FAIL audit row: {row}')
                if row['info']['made_room_for_booking_id'] != new_id:
                    raise RuntimeError(f'FAIL the audit row does not name the new booking: {row}')
                if row['old']['table_names'] not in (['Low 4a'], ['Low 4b']) or row['new']['table_names'] not in (['High 4'], ['Small Bay']):
                    raise RuntimeError(f'FAIL audit tables: {row}')
            print('PASS each audit row is system_table_move on the moved booking, names the old and new table and the booking that needed room')
            expect(sql(f"SELECT count(*) FROM booking_holds WHERE table_booking_id = '{new_id}';"), '1', 'the deposit hold was written as for any booking')
            expect(sql("SELECT count(*) FROM table_bookings;"), '5', 'no other booking row was written')

            # Same booking again: the floor is now full for 8, nothing movable helps.
            second = core(8)
            expect(f"{second['state']}:{second.get('reason')}", 'blocked:no_table',
                   'a second party of 8 is refused: the freed tables are gone and the rest is full')

            # The planner's worst case: a day on which every slot is full and no plan exists.
            clear()
            for block in ('12:00', '14:45', '17:30', '20:15'):
                for key, cap in (('dr4a', 4), ('dr4b', 4), ('dr6a', 6), ('dr6b', 6), ('dr6c', 6), ('small', 5), ('big', 6), ('low4a', 4), ('low4b', 4), ('high4', 4)):
                    book(cap, [key], start=block)
            for party in (2, 4, 8):
                started = time.perf_counter()
                full_day = availability(party)
                spent = time.perf_counter() - started
                if any(slot['state'] == 'available' for slot in full_day.values()):
                    raise RuntimeError(f'FAIL a saturated day offered a slot to a party of {party}')
                print(f'INFO saturated day, party of {party}, setting on: every slot refused, whole day in {spent * 1000:.0f} ms')
            clear()

            # ---- never moved ----------------------------------------------------------------------------
            def blocked_by(label, **flags):
                clear()
                book(12, ['dr6a', 'dr6b'])
                book(12, ['dr4a', 'dr4b', 'dr6c'])
                book(2, ['low4a'], **flags)
                book(2, ['low4b'])
                result = plan(8)
                if result is not None:
                    raise RuntimeError(f'FAIL {label}: a plan was made')
                print(f'PASS {label}: no plan, so no_table')

            blocked_by('a pinned booking is never moved', pinned=True)
            blocked_by('a seated booking is never moved', seated=True)
            blocked_by('an outside booking is never moved', outside=True)
            blocked_by('an event table booking is never moved', event=True)
            six_december()
            if plan(8, now='2036-07-01 18:30+00') is not None:
                raise RuntimeError('FAIL a booking starting in 30 minutes was moved')
            print('PASS a booking starting within 60 minutes never moves (30 minutes)')
            if plan(8, now='2036-07-01 18:00+00') is not None:
                raise RuntimeError('FAIL a booking starting in exactly 60 minutes was moved')
            print('PASS exactly 60 minutes does not move either (more than 60 is needed)')
            if plan(8, now='2036-07-01 17:59+00') is None:
                raise RuntimeError('FAIL a booking starting in 61 minutes should move (same day is allowed)')
            print('PASS 61 minutes before, the same day, a booking may move')
            # A cancelled or no-show booking holds nothing, so it is neither moved nor in the way.
            clear()
            book(12, ['dr6a', 'dr6b']); book(12, ['dr4a', 'dr4b', 'dr6c'])
            book(2, ['low4a'], status='cancelled'); book(2, ['low4b'], status='no_show')
            direct = core_probe(8)
            expect(direct['state'], 'pending_payment', 'cancelled and no-show bookings hold no table: the party of 8 books on Low 4a + Low 4b with no move')
            if 'repacked_moves' in direct:
                raise RuntimeError('FAIL a booking that needed no room carries repacked_moves')
            print('PASS and its result has no repacked_moves')

            # ---- accessible needs ------------------------------------------------------------------------
            clear()
            book(12, ['dr6a', 'dr6b']); book(12, ['dr4a', 'dr4b', 'dr6c'])
            book(2, ['low4a'], accessible=True); book(2, ['low4b'])
            if plan(8) is not None:
                raise RuntimeError('FAIL an accessible party was moved to a table that is not step-free and standard height')
            print('PASS an accessible-needs booking is never moved to Small Bay or High 4 (the only free tables): no plan')

            # ---- more than three moves --------------------------------------------------------------------
            clear()
            for key in DINING_ROOM:
                book(2, [key])
            if plan(20) is not None:
                raise RuntimeError('FAIL a party of 20 needs four or more bookings moved, but a plan was made')
            print('PASS a plan needing more than 3 moves (a party of 20 across a Dining Room of five single bookings) is no plan')
            clear()
            for key in ('dr4a', 'dr6a', 'dr6b', 'dr6c'):
                book(2, [key])
            planned = plan(20)
            if not planned or len(planned['moves']) != 3:
                raise RuntimeError(f'FAIL three moves should be allowed: {planned}')
            print('PASS exactly 3 moves is allowed (every set of tables that seats 20 holds three of the four bookings)')
            refused_core = core_probe(20)
            expect(refused_core['state'], 'pending_payment', 'and the party of 20 books across the Dining Room with three moves')

            # ---- private block ---------------------------------------------------------------------------
            six_december()
            for key in ('small', 'high4', 'big'):
                sql(f"INSERT INTO fixture_private_blocks VALUES ('{KEYS[key]}', '{DAY} 18:00+00', '{DAY} 23:00+00');")
            if plan(8) is not None:
                raise RuntimeError('FAIL the small parties were moved onto privately blocked tables')
            print('PASS private blocks are respected: with Small Bay, High 4 and Big Bay blocked, the small parties have nowhere to go')
            sql('DELETE FROM fixture_private_blocks;')
            sql(f"INSERT INTO fixture_private_blocks VALUES ('{KEYS['low4a']}', '{DAY} 18:00+00', '{DAY} 23:00+00');")
            if plan(8) is not None:
                raise RuntimeError('FAIL the party of 8 was seated on a blocked table')
            print('PASS and a blocked target table is never used for the new booking')
            sql('DELETE FROM fixture_private_blocks;')

            # ---- a failed move -----------------------------------------------------------------------------
            six_december()
            sql("INSERT INTO fixture_flags VALUES ('refuse_high4');")
            reference = state()
            failed = core(8)
            expect(f"{failed['state']}:{failed.get('reason')}", 'blocked:no_table', 'a move the database refuses falls back to no_table')
            expect(state(), reference, 'and nothing changed: assignments, bookings, holds and audit rows are identical')
            sql('DELETE FROM fixture_flags;')

            # ---- availability and booking agree slot by slot ------------------------------------------------
            checked = 0
            for party in (2, 4, 8):
                six_december()
                set_repack(True)
                on = availability(party)
                for time_of_day, slot in on.items():
                    result = core_probe(party, time=time_of_day)
                    booked_ok = result['state'] in ('confirmed', 'pending_payment')
                    offered = slot['state'] == 'available'
                    if booked_ok != offered:
                        raise RuntimeError(f'FAIL {party} at {time_of_day}: availability says {slot["state"]}, the booking says {result}')
                    checked += 1
            print(f'PASS availability and the booking function agree on {checked} slot and party combinations (setting on)')
            set_repack(False)
            checked = 0
            for party in (2, 8):
                six_december()
                off = availability(party)
                for time_of_day, slot in off.items():
                    result = core_probe(party, time=time_of_day)
                    if (result['state'] in ('confirmed', 'pending_payment')) != (slot['state'] == 'available'):
                        raise RuntimeError(f'FAIL {party} at {time_of_day} (setting off): {slot} vs {result}')
                    checked += 1
            print(f'PASS and they agree on {checked} more with the setting off')
            set_repack(True)

            # ---- rollback ---------------------------------------------------------------------------------
            clear()
            sql(ROLLBACK.read_text())
            for name in ('find_table_allocation_candidates', 'create_table_booking_core_v06', 'check_table_availability_v06', 'table_booking_settings_keys'):
                current = sql(f"SELECT pg_get_functiondef(oid) FROM pg_proc WHERE proname = '{name}';")
                if current != sql(f"SELECT def FROM original WHERE name = '{name}';"):
                    raise RuntimeError(f'FAIL the rollback did not restore {name} byte for byte')
                expect(md5_of(name), sql(f"SELECT sum FROM original WHERE name = '{name}';"), f'the rollback restores {name} byte for byte (md5 matches)')
            check("NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname IN ('plan_table_repack', 'plan_table_repack_relocate', 'find_table_allocation_candidates_v2')) "
                  "AND NOT EXISTS (SELECT 1 FROM system_settings WHERE key = 'table_repack_enabled')",
                  'the rollback removes both new functions and the setting')
            expect(sql("SELECT string_agg(proname || '=' || coalesce(proacl::text, 'null'), ' ' ORDER BY proname) FROM pg_proc "
                       "WHERE proname IN ('find_table_allocation_candidates', 'create_table_booking_core_v06', "
                       "'check_table_availability_v06', 'table_booking_settings_keys');"), acl_before, 'and the ACLs are exactly as before')
            if capture() != before:
                raise RuntimeError('FAIL after the rollback the allocator sweep does not match the original behaviour')
            print('PASS after the rollback the allocator sweep matches the original behaviour')
            sql("DELETE FROM system_settings WHERE key = 'table_repack_enabled';")

            # Both migrations apply again after a rollback, to the same definitions.
            sql(PLANNER.read_text())
            sql(PATHS.read_text())
            sql(SEARCH.read_text())
            expect(md5_of('plan_table_repack'), planner_v2_md5, 'plan_table_repack: all three migrations apply again after a rollback and give the same planner')
            for name, wanted in patched.items():
                expect(md5_of(name), wanted, f'{name}: applying again after a rollback gives the same definition')
            expect(md5_of('find_table_allocation_candidates'), wrapper_md5, 'and the same wrapper')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', 'stop'], capture_output=True, env=env)


if __name__ == '__main__':
    main()
