#!/usr/bin/env python3
"""Run the table join protect migration in an isolated socket-only PostgreSQL database.

Part A of tasks/spec-2026-12-10-table-repack.md (owner decision, 10 December 2026).

The real find_table_allocation_candidates, table_is_held, tables_are_connected and
table_names_in_order are loaded from 20260801000700_allocation_candidates.sql, and the real
is_booking_live and windows_overlap from 20260801000600_booking_liveness_helpers.sql. The floor
is built to mirror production on 10 December 2026: Dining Room 4a/4b/6a/6b/6c joined to each
other, Low 4a and Low 4b joined to each other, Small Bay, Big Bay (minimum party 4) and High 4
stand-alone in the Main Bar, plus a non-bookable stand-alone table. The previous definition is
checked against production's md5(pg_get_functiondef). Before the migration a party of four with
the Dining Room full lands on Low 4a; after it, on a stand-alone bar table. The output of the
function is compared before and after for every scenario: only the order of single tables may
move, never the set of rows, the rejected rows or the combinations. A second run is refused by the
guard, a moved definition is refused, grants stay service_role only, and the rollback restores the
previous definition (and md5) exactly.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATIONS = ROOT / 'supabase/migrations'
MIGRATION = MIGRATIONS / '20261210191234_table_join_protect.sql'
ROLLBACK = ROOT / 'tasks/table-join-protect/rollback.sql'
ALLOCATOR = MIGRATIONS / '20260801000700_allocation_candidates.sql'
LIVENESS = MIGRATIONS / '20260801000600_booking_liveness_helpers.sql'
# md5(pg_get_functiondef(...)) of find_table_allocation_candidates in production on 10 December 2026.
PRODUCTION_MD5 = '9c3fdc510989515e14c6fe7317bd8d03'
FUNCTION = 'public.find_table_allocation_candidates'
ARGS = ('timestamptz, timestamptz, integer, text, integer, boolean, uuid[], text, uuid, '
        'public.table_allocation_overrides, timestamptz')

# (key, id, table_number, name, capacity, bookable, area, food priority, drinks priority, minimum party)
FLOOR = [
    ('big', 'd0b22c8d-ac37-41b3-9c8b-45eb174f29c6', '2', 'Big Bay', 6, True, 'Main Bar', 70, 50, 4),
    ('small', '37d61f34-0eed-4a97-9e8c-aa868fdfe779', '3', 'Small Bay', 5, True, 'Main Bar', 60, 40, 1),
    ('low4a', 'ea61faf9-ebfc-4964-bd60-ef907af36848', '4', 'Low 4a', 4, True, 'Main Bar', 80, 10, 1),
    ('low4b', '8ff55f2a-86cb-4b2d-ae74-2d8cae44499b', '5', 'Low 4b', 4, True, 'Main Bar', 90, 20, 1),
    ('high4', '8f573b96-a337-4d6f-b21c-a7577471cec2', '6', 'High 4', 4, True, 'Main Bar', 100, 30, 1),
    ('high2', 'ce917bec-36e8-472c-acfd-87f0d58f7d32', '7', 'High 2', 4, False, 'Main Bar', 100, 100, 1),
    ('dr4a', '39350c06-d5ea-4cea-a742-9ea78ebc0557', '8', 'Dining Room 4a', 4, True, 'Dining Room', 10, 60, 1),
    ('dr4b', 'f16044f7-8dcf-4403-8e89-02992fdc9532', '9', 'Dining Room 4b', 4, True, 'Dining Room', 20, 70, 1),
    ('dr6a', '5deb3b97-1f18-4ee7-97c9-887b47ff504e', '10', 'Dining Room 6a', 6, True, 'Dining Room', 30, 80, 1),
    ('dr6b', 'eca30e1a-9000-410a-97f3-c7bda2ed538b', '11', 'Dining Room 6b', 6, True, 'Dining Room', 40, 90, 1),
    ('dr6c', 'fc306a12-0cb2-4692-bf3f-cfb89466abb6', '12', 'Dining Room 6c', 6, True, 'Dining Room', 50, 100, 1),
]
KEYS = {row[0]: row[1] for row in FLOOR}
DINING_ROOM = ['dr4a', 'dr4b', 'dr6a', 'dr6b', 'dr6c']
JOINS = [('dr4a', 'dr4b'), ('dr4a', 'dr6a'), ('dr4a', 'dr6b'), ('dr4a', 'dr6c'), ('dr4b', 'dr6a'),
         ('dr4b', 'dr6b'), ('dr4b', 'dr6c'), ('dr6a', 'dr6b'), ('dr6a', 'dr6c'), ('dr6b', 'dr6c'),
         ('low4a', 'low4b')]

SETUP = """
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
ALTER DATABASE postgres SET timezone TO 'UTC';
CREATE TYPE public.table_booking_status AS ENUM ('pending_payment', 'confirmed', 'cancelled', 'no_show', 'completed',
  'pending_card_capture', 'visited_waiting_for_review', 'review_clicked');
CREATE TYPE public.payment_status AS ENUM ('pending', 'completed', 'failed', 'refunded', 'partial_refund');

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
CREATE TABLE public.table_bookings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status public.table_booking_status, left_at timestamptz, hold_expires_at timestamptz,
  payment_status public.payment_status);
CREATE TABLE public.booking_table_assignments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  table_booking_id uuid NOT NULL REFERENCES public.table_bookings(id),
  table_id uuid NOT NULL REFERENCES public.tables(id), start_datetime timestamptz NOT NULL,
  end_datetime timestamptz NOT NULL);
CREATE TABLE public.bookings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text, hold_expires_at timestamptz);
CREATE TABLE public.event_communal_seat_allocations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_booking_id uuid NOT NULL REFERENCES public.bookings(id), table_id uuid NOT NULL REFERENCES public.tables(id),
  start_datetime timestamptz NOT NULL, end_datetime timestamptz NOT NULL);

-- Helpers this function calls that are not under test: stubs with production's signatures.
CREATE FUNCTION public.get_setting_int(p_key text, p_default integer) RETURNS integer LANGUAGE sql STABLE
  AS $$ SELECT p_default $$;
CREATE FUNCTION public.is_active_event_booking_for_capacity_v01(p_status text, p_hold_expires_at timestamptz)
  RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_status = 'confirmed' $$;
CREATE FUNCTION public.is_table_blocked_by_private_booking_v05(uuid, timestamptz, timestamptz, uuid)
  RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
"""

START = '2036-07-01 19:00+00'
END = '2036-07-01 21:00+00'
NOW = '2036-06-01 00:00+00'   # a month out, so online minimum party sizes and walk-in holds both bite


def main():
    with tempfile.TemporaryDirectory(prefix='join-protect-') as tmp:
        work = Path(tmp)
        cluster, socket = work / 'data', work / 'socket'
        socket.mkdir()
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([
            str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'),
            '-o', f"-c listen_addresses='' -c unix_socket_directories='{socket}'", '-w', 'start',
        ], check=True, capture_output=True)
        command = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1']

        def sql(text):
            done = subprocess.run(command, input=text, text=True, capture_output=True)
            if done.returncode:
                raise RuntimeError(done.stderr)
            return done.stdout.strip()

        def check(expression, label):
            if sql(f'SELECT ({expression})::text;') != 'true':
                raise RuntimeError('FAIL ' + label)
            print('PASS ' + label)

        oid = f"'{FUNCTION}({ARGS})'::regprocedure"

        def func_md5():
            return sql(f'SELECT md5(pg_get_functiondef({oid}));')

        def call(party, purpose='food', channel='online', preferred=None):
            wanted = 'NULL' if not preferred else "ARRAY[" + ', '.join(f"'{KEYS[k]}'::uuid" for k in preferred) + "]"
            return f"{FUNCTION}('{START}', '{END}', {party}, '{purpose}', 0, false, {wanted}, '{channel}', NULL, NULL, '{NOW}')"

        def pick(party, purpose='food', channel='online', preferred=None):
            return sql(f"SELECT array_to_string(table_names, ' + ') FROM {call(party, purpose, channel, preferred)} WHERE rank = 1;")

        def snapshot(party, purpose, channel):
            return sql(f"SELECT coalesce(string_agg(concat_ws('|', table_ids::text, rank::text, coalesce(reason_code, 'valid'), "
                       f"total_capacity::text, worst_priority::text), E'\\n' ORDER BY table_ids::text), '') "
                       f"FROM {call(party, purpose, channel)};")

        def without_rank(text):
            return [line.split('|')[0] + '|' + '|'.join(line.split('|')[2:]) for line in text.splitlines()]

        def first_choice(text):
            for line in text.splitlines():
                parts = line.split('|')
                if parts[1] == '1':
                    return parts[0]
            return None

        def clear():
            sql('DELETE FROM booking_table_assignments; DELETE FROM table_bookings; DELETE FROM table_holds;')

        def occupy(*keys):
            for key in keys:
                sql("WITH b AS (INSERT INTO table_bookings(status) VALUES ('confirmed') RETURNING id) "
                    "INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime) "
                    f"SELECT id, '{KEYS[key]}', '{START}', '{END}' FROM b;")

        def hold(key):
            sql(f"INSERT INTO table_holds(table_id, hold_type, starts_on) VALUES ('{KEYS[key]}', 'walk_in_hold', '2036-01-01');")

        def expect(actual, wanted, label):
            if actual != wanted:
                raise RuntimeError(f'FAIL {label}: expected {wanted!r}, got {actual!r}')
            print(f'PASS {label}: {actual}')

        # Every combination of occupied tables, held tables, party size, purpose and channel.
        scenarios = []
        for purpose in ('food', 'drinks'):
            for channel in ('online', 'staff'):
                for occupied, held in (([], []), (DINING_ROOM, []), (DINING_ROOM, ['high4']),
                                       (DINING_ROOM + ['small'], ['high4']), (DINING_ROOM + ['small', 'high4'], []),
                                       (['low4a'], []), (['dr4a', 'dr4b'], ['low4a']),
                                       (DINING_ROOM + ['small', 'high4', 'big', 'low4b'], [])):
                    for party in (1, 2, 3, 4, 5, 6, 7, 8, 10, 12):
                        scenarios.append((occupied, held, party, purpose, channel))

        def capture():
            out = []
            for occupied, held, party, purpose, channel in scenarios:
                clear()
                occupy(*occupied)
                for key in held:
                    hold(key)
                out.append(snapshot(party, purpose, channel))
            clear()
            return out

        try:
            sql(SETUP)
            sql("INSERT INTO tables(id, table_number, name, capacity, is_bookable, area, priority, bar_priority, min_party_size) VALUES "
                + ', '.join(f"('{i}', '{n}', '{name}', {cap}, {str(b).lower()}, '{area}', {p}, {bp}, {mp})"
                            for _, i, n, name, cap, b, area, p, bp, mp in FLOOR) + ';')
            sql('INSERT INTO table_join_links(table_id, join_table_id) VALUES '
                + ', '.join(f"(LEAST('{KEYS[a]}'::uuid, '{KEYS[b]}'::uuid), GREATEST('{KEYS[a]}'::uuid, '{KEYS[b]}'::uuid))"
                            for a, b in JOINS) + ';')
            sql(LIVENESS.read_text())
            sql(ALLOCATOR.read_text())

            # The starting point is production's definition.
            expect(func_md5(), PRODUCTION_MD5, 'the previous definition has production md5')
            original_def = sql(f'SELECT pg_get_functiondef({oid});')
            acl_query = f"SELECT coalesce(proacl::text, 'null') FROM pg_proc WHERE oid = {oid};"
            acl_before = sql(acl_query)
            catalog = (f"SELECT prosecdef::text || provolatile::text || coalesce(proconfig::text, 'none') || "
                       f"pg_get_function_result(oid) || pg_get_function_arguments(oid) FROM pg_proc WHERE oid = {oid};")
            catalog_before = sql(catalog)

            # Before: the defect.
            clear()
            occupy(*DINING_ROOM, 'small')
            hold('high4')
            expect(pick(4), 'Low 4a', 'before: party of 4, Dining Room full, High 4 held, Small Bay taken, lands on Low 4a')
            clear()
            occupy(*DINING_ROOM)
            expect(pick(4, channel='staff'), 'Low 4a', 'before: staff party of 4 with High 4 free lands on Low 4a')
            clear()
            before = capture()

            # A moved definition is refused, nothing changes.
            moved_def = original_def.replace('v.capacity ASC, v.priority ASC', 'v.priority ASC, v.capacity ASC')
            if moved_def == original_def:
                raise RuntimeError('FAIL could not build a moved definition')
            sql(moved_def + ';')
            try:
                sql(MIGRATION.read_text())
            except RuntimeError as error:
                if 'has changed since this migration was written' not in str(error):
                    raise
                print('PASS a definition that has moved on makes the migration fail loudly')
            else:
                raise RuntimeError('FAIL the migration ran against a definition it did not expect')
            check(f"position('v.priority ASC, v.capacity ASC' in pg_get_functiondef({oid})) > 0",
                  'and the refused run left the moved definition alone')
            sql(original_def + ';')
            expect(func_md5(), PRODUCTION_MD5, 'the original definition is back for the real run')

            # Apply.
            sql(MIGRATION.read_text())
            new_md5 = func_md5()
            if new_md5 == PRODUCTION_MD5:
                raise RuntimeError('FAIL the migration did not change the definition')
            print(f'PASS the migration changes the definition (md5 {new_md5})')

            # (a) Dining Room full, High 4 held online: a stand-alone bay, never Low 4a.
            clear()
            occupy(*DINING_ROOM, 'small')
            hold('high4')
            expect(pick(4), 'Big Bay', '(a) food party of 4, Dining Room full, High 4 held, Small Bay taken: Big Bay, not Low 4a')
            clear()
            occupy(*DINING_ROOM)
            hold('high4')
            expect(pick(4), 'Small Bay', "(a) the same with Small Bay free: Small Bay (5 seats ranks before Big Bay's 6), not Low 4a")
            # (b) High 4 free.
            clear()
            occupy(*DINING_ROOM)
            expect(pick(4, channel='staff'), 'High 4', '(b) food party of 4, Dining Room full, High 4 free (staff): High 4')
            expect(pick(4), 'High 4', '(b) online with no walk-in hold on High 4: High 4')
            # (c) Dining Room free: the Dining Room keeps its own order.
            clear()
            expect(pick(2), 'Dining Room 4a', '(c) food party of 2, Dining Room free: Dining Room 4a, no change')
            expect(pick(4), 'Dining Room 4a', '(c) food party of 4, Dining Room free: Dining Room 4a, no change')
            occupy('dr4a')
            expect(pick(2), 'Dining Room 4b', '(c) with 4a taken the Dining Room still goes 4b next')
            # (d) drinks.
            clear()
            occupy('big')
            expect(pick(2, 'drinks'), 'High 4', '(d) drinks party of 2, Small Bay and High 4 free, Dining Room free: High 4, not Low 4a')
            clear()
            occupy(*DINING_ROOM)
            expect(pick(2, 'drinks'), 'High 4', '(d) the same with the Dining Room full: High 4, not Low 4a')
            clear()
            occupy(*DINING_ROOM, 'high4')
            expect(pick(2, 'drinks'), 'Low 4a', '(d) High 4 taken, no stand-alone four-seater left: Low 4a (Small Bay has 5 seats)')
            # The two-spare-seat limit.
            clear()
            occupy(*DINING_ROOM)
            hold('high4')
            expect(pick(2), 'Low 4a', 'party of 2, High 4 held: Small Bay has 3 spare seats so it does not protect Low 4a')
            expect(pick(3), 'Small Bay', 'party of 3, High 4 held: Small Bay (2 spare seats) takes it, not Low 4a')
            # Another area, or a table nobody can book, does not protect.
            clear()
            occupy(*DINING_ROOM, 'small', 'big')
            sql("UPDATE tables SET area = 'Garden' WHERE name = 'High 4';")
            expect(pick(4, channel='staff'), 'Low 4a', 'a stand-alone table in another area does not protect Low 4a')
            sql("UPDATE tables SET area = 'Main Bar' WHERE name = 'High 4';")
            expect(pick(4, channel='staff'), 'High 4', 'and in the same area it does')
            clear()
            occupy(*DINING_ROOM, 'small', 'big', 'high4')
            expect(pick(4, channel='staff'), 'Low 4a', 'High 2 is stand-alone but not bookable, so it never protects Low 4a')
            # The staff's own choice still comes first.
            clear()
            occupy(*DINING_ROOM)
            expect(pick(4, channel='staff', preferred=['low4a']), 'Low 4a', 'a preferred table still ranks first, ahead of the join penalty')
            # Drinks parties of 3 and 4 stay in the bar when High 4 is held or taken: a bay is lifted
            # to Low 4a's place in the queue, so they do not spill into the Dining Room.
            for held_or_taken in ('held', 'taken'):
                for party in (3, 4):
                    clear()
                    if held_or_taken == 'held':
                        hold('high4')
                    else:
                        occupy('high4')
                    expect(pick(party, 'drinks'), 'Small Bay',
                           f'drinks party of {party}, High 4 {held_or_taken}, rest free: Small Bay, not the Dining Room and not Low 4a')
            clear()
            expect(pick(8, 'food', 'staff'), 'Dining Room 4a + Dining Room 4b', 'food party of 8 on a free floor is unchanged')
            # (e) combinations.
            clear()
            expect(pick(8, 'drinks', 'staff'), 'Low 4a + Low 4b', '(e) drinks party of 8: Low 4a + 4b beats Dining Room 4a + 4b')
            # (f) only Low 4a fits.
            occupy(*DINING_ROOM, 'small', 'big', 'high4', 'low4b')
            expect(pick(4, channel='staff'), 'Low 4a', '(f) when only Low 4a fits it is still returned')
            check(f"(SELECT rank FROM {call(4, channel='staff')} WHERE table_names = ARRAY['Low 4a']) = 1",
                  '(f) and it is a valid candidate with rank 1')
            clear()

            # Differential: only the order of single tables may move.
            after = capture()
            area_of = {row[1]: row[6] for row in FLOOR}
            moved = 0
            spilled = 0
            for (occupied, held, party, purpose, channel), b_full, a_full in zip(scenarios, before, after):
                if sorted(without_rank(b_full)) != sorted(without_rank(a_full)):
                    raise RuntimeError(f'FAIL the set of rows changed: {occupied} {held} {party} {purpose} {channel}\n{b_full}\n{a_full}')
                if b_full != a_full:
                    moved += 1
                    if party >= 7:
                        raise RuntimeError(f'FAIL a combination rank moved: {occupied} {held} {party} {purpose} {channel}')
                old_pick, new_pick = first_choice(b_full), first_choice(a_full)
                if old_pick and new_pick and len(old_pick.strip('{}').split(',')) == 1:
                    old_area, new_area = area_of[old_pick.strip('{}')], area_of[new_pick.strip('{}')]
                    if old_area == 'Main Bar' and new_area == 'Dining Room':
                        spilled += 1
                        print(f'SPILL {occupied} {held} {party} {purpose} {channel}')
            if moved == 0:
                raise RuntimeError('FAIL no scenario changed, so the migration is not doing anything')
            if spilled:
                raise RuntimeError(f'FAIL {spilled} scenarios now seat a bar choice in the Dining Room')
            print(f'PASS across {len(scenarios)} scenarios (both purposes, both channels, parties 1 to 12) the rows, rejected '
                  f'reasons, capacities and combinations are identical; the order of single tables moved in {moved}, never for a party of 7 or more')
            print('PASS no scenario moves a first choice from the Main Bar into the Dining Room')

            # Grants and attributes.
            expect(sql(acl_query), acl_before, 'the ACL is unchanged')
            expect(sql(catalog), catalog_before, 'SECURITY DEFINER, STABLE, search_path, arguments and result are unchanged')
            check(f"has_function_privilege('service_role', {oid}, 'EXECUTE') AND NOT has_function_privilege('anon', {oid}, 'EXECUTE') "
                  f"AND NOT has_function_privilege('authenticated', {oid}, 'EXECUTE')",
                  'service_role can execute it; anon and authenticated cannot')
            check("(SELECT count(*) FROM pg_proc WHERE proname = 'find_table_allocation_candidates') = 1", 'still one overload')

            # A second run is refused by the guard and changes nothing.
            try:
                sql(MIGRATION.read_text())
            except RuntimeError as error:
                if 'has changed since this migration was written' not in str(error):
                    raise
                print('PASS a second run is refused by the drift guard')
            else:
                raise RuntimeError('FAIL a second run should be refused')
            expect(func_md5(), new_md5, 'the refused second run left the new definition alone')

            # Rollback.
            sql(ROLLBACK.read_text())
            expect(func_md5(), PRODUCTION_MD5, 'the rollback restores production md5')
            if sql(f'SELECT pg_get_functiondef({oid});') != original_def:
                raise RuntimeError('FAIL the rollback did not restore the definition text byte for byte')
            print('PASS the rollback restores the definition text byte for byte')
            expect(sql(acl_query), acl_before, 'the ACL is unchanged after the rollback')
            check(f"NOT has_function_privilege('anon', {oid}, 'EXECUTE') AND NOT has_function_privilege('authenticated', {oid}, 'EXECUTE')",
                  'anon and authenticated still cannot execute it after the rollback')
            if capture() != before:
                raise RuntimeError('FAIL after the rollback the scenarios do not match the original behaviour')
            print('PASS after the rollback every scenario matches the original behaviour')

            # The migration applies again cleanly after a rollback.
            sql(MIGRATION.read_text())
            expect(func_md5(), new_md5, 'the migration applies again after a rollback and gives the same md5')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', 'stop'], capture_output=True)


if __name__ == '__main__':
    main()
