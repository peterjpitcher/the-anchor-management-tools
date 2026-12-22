#!/usr/bin/env python3
"""Shared builder for the table booking engine harnesses (not a harness itself: no -postgres suffix).

Builds a throwaway socket-only PostgreSQL cluster holding the table booking engine as production holds it
after 20261210202620_table_repack_planner_search.sql: the floor, liveness helpers, allocator, integrity
trigger, create_table_booking_core_v06 / check_table_availability_v06 / the public, staff and Christmas
wrappers, and the repack planner. The chain and the fixtures are imported from table-repack-postgres.py
(which imports christmas-online-26-postgres.py), so nothing here can drift from those harnesses.

Usage:
    with engine_db() as db:
        db.sql('SELECT 1;')
"""
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location('table_repack', ROOT / 'scripts/testing/table-repack-postgres.py')
r = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(r)
x = r.x

PG = r.PG
MIGRATIONS = r.MIGRATIONS
KEYS = r.KEYS
FLOOR = r.FLOOR
JOINS = r.JOINS
DINING_ROOM = r.DINING_ROOM
CUSTOMER = r.CUSTOMER
OTHER_CUSTOMER = '00000000-0000-0000-0000-00000000c002'
DAY = r.DAY
NOW_FAR = r.NOW_FAR
GUARDS = MIGRATIONS / '20261219193300_table_booking_engine_guards.sql'
STAFF_MOVES = MIGRATIONS / '20261219193310_table_booking_staff_moves.sql'
# reserve_high_chairs is not under test: production's signature, granting whatever is asked up to two.
HIGH_CHAIR_STUB = """
CREATE FUNCTION public.reserve_high_chairs(p_booking_id uuid, p_requested integer, p_start timestamptz, p_end timestamptz)
  RETURNS integer LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.table_bookings SET high_chair_count = LEAST(2, GREATEST(0, p_requested)) WHERE id = p_booking_id;
  RETURN LEAST(2, GREATEST(0, p_requested));
END $$;
"""


class Db:
    def __init__(self, command, env, socket):
        self.command = command
        self.env = env
        self.socket = socket

    def sql(self, text):
        done = subprocess.run(self.command, input=text, text=True, capture_output=True, env=self.env)
        if done.returncode:
            raise RuntimeError(done.stderr)
        return done.stdout.strip()

    def popen(self, text):
        """Starts a psql session in the background (for concurrency tests). Returns the Popen.

        The script goes to psql as a file (-f) with stdin on /dev/null, so the session starts at once and the
        caller can read it with communicate(). Writing it to a stdin pipe and closing that first broke
        communicate() on Python 3.12, which flushes the closed pipe (CI, 19 December 2026)."""
        fd, path = tempfile.mkstemp(suffix='.sql', dir=self.socket.parent)
        with os.fdopen(fd, 'w') as script:
            script.write(text)
        return subprocess.Popen(self.command + ['-f', path], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, env=self.env)

    def check(self, expression, label):
        if self.sql(f'SELECT ({expression})::text;') != 'true':
            raise RuntimeError('FAIL ' + label)
        print('PASS ' + label)

    @staticmethod
    def expect(actual, wanted, label):
        if actual != wanted:
            raise RuntimeError(f'FAIL {label}: expected {wanted!r}, got {actual!r}')
        print(f'PASS {label}')

    def refused(self, text, fragment, label):
        try:
            self.sql(text)
        except RuntimeError as error:
            if fragment not in str(error):
                raise
            print('PASS ' + label)
        else:
            raise RuntimeError('FAIL ' + label)

    def md5_of(self, name):
        return self.sql(f"SELECT md5(pg_get_functiondef(oid)) FROM pg_proc WHERE proname = '{name}';")

    def functiondef(self, name):
        return self.sql(f"SELECT pg_get_functiondef(oid) FROM pg_proc WHERE proname = '{name}';")

    # ---- fixtures ----------------------------------------------------------------------------------------
    def clear(self):
        self.sql('DELETE FROM audit_logs; DELETE FROM booking_holds; DELETE FROM booking_table_assignments; '
                 'DELETE FROM table_bookings; DELETE FROM table_holds; DELETE FROM fixture_private_blocks;')

    def book(self, party, tables, start='19:00', minutes=165, purpose='food', status='confirmed', customer=CUSTOMER,
             day=DAY, hold_expires_at=None):
        """A live booking holding `tables`, written through the real integrity trigger."""
        ids = ', '.join(f"'{KEYS[t]}'::uuid" for t in tables) or ''
        begin = f"('{day} {start}+00')::timestamptz"
        hold = f"'{hold_expires_at}'" if hold_expires_at else 'NULL'
        booking = self.sql(
            "INSERT INTO table_bookings(customer_id, status, party_size, committed_party_size, booking_date, "
            "booking_time, booking_purpose, start_datetime, end_datetime, hold_expires_at, booking_type) VALUES "
            f"('{customer}', '{status}', {party}, {party}, '{day}', '{start}', '{purpose}', {begin}, "
            f"{begin} + interval '{minutes} minutes', {hold}, 'regular') RETURNING id;").splitlines()[0]
        if tables:
            self.sql("INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime) "
                     f"SELECT b.id, t, b.start_datetime, b.end_datetime FROM table_bookings b, unnest(ARRAY[{ids}]) AS t "
                     f"WHERE b.id = '{booking}';")
        return booking

    @staticmethod
    def core_call(party, customer=CUSTOMER, purpose='food', time='19:00', day=DAY, channel='online'):
        return (f"SELECT create_table_booking_core_v06('{customer}', '{day}', '{time}', {party}, '{purpose}', NULL, false, "
                f"'brand_site', false, false, false, 0, false, false, '{channel}', false, 20, NULL, "
                f"NULL, NULL, NULL)::text")

    def core(self, party, **kw):
        return json.loads(self.sql(self.core_call(party, **kw) + ';'))

    def availability(self, party, purpose='food', channel='online', day=DAY):
        return json.loads(self.sql(
            f"SELECT check_table_availability_v06('{day}', {party}, '{purpose}', false, false, 0, '{channel}')::text;"))


def build(db):
    """Loads production's chain up to and including the planner search migration."""
    sql = db.sql
    sql(r.SETUP)
    sql("INSERT INTO tables(id, table_number, name, capacity, area, priority, bar_priority, min_party_size, step_free, standard_height) VALUES "
        + ', '.join(f"('{i}', '{n}', '{name}', {cap}, '{area}', {p}, {bp}, {mp}, {str(sf).lower()}, {str(sh).lower()})"
                    for _, i, n, name, cap, area, p, bp, mp, sf, sh in FLOOR) + ';')
    sql('INSERT INTO table_join_links(table_id, join_table_id) VALUES '
        + ', '.join(f"(LEAST('{KEYS[a]}'::uuid, '{KEYS[b]}'::uuid), GREATEST('{KEYS[a]}'::uuid, '{KEYS[b]}'::uuid))"
                    for a, b in JOINS) + ';')
    for name in ('table_booking_setting_type', 'get_setting_int', 'get_setting_bool'):
        sql(x.block(x.SETTINGS_RPC, name, '\n$$;'))
    sql(r.LIVENESS.read_text())
    sql(r.ALLOCATOR.read_text())
    sql(r.JOIN_PROTECT.read_text())
    sql(r.TRIGGER.read_text())
    sql("CREATE TRIGGER trg_enforce_booking_table_assignment_integrity_v05 BEFORE INSERT OR UPDATE ON public.booking_table_assignments "
        "FOR EACH ROW EXECUTE FUNCTION public.enforce_booking_table_assignment_integrity_v05();")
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
    for name, wanted in r.LIVE_MD5.items():
        db.expect(db.md5_of(name), wanted, f'{name} starts as production held it on 10 December 2026')
    sql(r.PLANNER.read_text())
    sql(r.PATHS.read_text())
    sql(r.SEARCH.read_text())


def apply_new(db):
    """The two migrations of 19 December 2026 (not yet in production)."""
    db.sql(HIGH_CHAIR_STUB)
    db.sql(GUARDS.read_text())
    db.sql(STAFF_MOVES.read_text())


@contextlib.contextmanager
def engine_db(prefix='engine-', with_new=False):
    with tempfile.TemporaryDirectory(prefix=prefix) as tmp:
        work = Path(tmp)
        cluster, socket = work / 'data', work / 'socket'
        socket.mkdir()
        env = dict(os.environ)
        if sys.platform == 'darwin' and not env.get('LC_ALL'):
            env['LC_ALL'] = 'en_US.UTF-8'
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True,
                       capture_output=True, env=env)
        subprocess.run([
            str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'),
            '-o', f"-c listen_addresses='' -c unix_socket_directories='{socket}' -c deadlock_timeout=200ms",
            '-w', 'start',
        ], check=True, capture_output=True, env=env)
        command = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1']
        db = Db(command, env, socket)
        try:
            build(db)
            if with_new:
                apply_new(db)
            yield db
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', 'stop'], capture_output=True, env=env)


if __name__ == '__main__':
    # Dump the engine's current definitions (for reading, not a test).
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('/tmp/engine-defs')
    out.mkdir(parents=True, exist_ok=True)
    with engine_db() as db:
        names = db.sql("SELECT string_agg(DISTINCT proname, ' ') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
                       "WHERE n.nspname = 'public';").split()
        for name in names:
            (out / f'{name}.sql').write_text(db.functiondef(name))
        print(f'dumped {len(names)} functions to {out}')
