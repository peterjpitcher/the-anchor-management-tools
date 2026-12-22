#!/usr/bin/env python3
"""Run the private hire room clash guard migration in an isolated socket-only PostgreSQL database.

Loads production's private_booking_occupied_window and private_booking_occupies_space from their
migrations, applies 20261219190100_private_hire_room_clash_guard.sql, then shows: a room line on a
night another live hire holds that room is refused with 23P01; another room is fine; a whole-venue
space clashes with any room; moving a hire's date onto a clash is refused; a deposit landing on a
pair that already clashed is never refused; and two saves that race for the same room cannot both
land (the second waits on the advisory lock, then sees the first and is refused).
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATION = ROOT / 'supabase/migrations/20261219190100_private_hire_room_clash_guard.sql'
WINDOW_SOURCE = ROOT / 'supabase/migrations/20261027132945_private_hire_room_window_and_diner_clashes.sql'
OCCUPIES_SOURCE = ROOT / 'supabase/migrations/20261026212246_private_hire_occupies_space.sql'

ROOM_A = 'a0000000-0000-0000-0000-000000000001'
ROOM_B = 'a0000000-0000-0000-0000-000000000002'
WHOLE = 'a0000000-0000-0000-0000-000000000003'

SETUP = f"""
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE public.private_bookings(id uuid PRIMARY KEY, customer_name text, status text, event_date date,
 start_time time, end_time time, setup_date date, setup_time time, cleardown_time time,
 end_time_next_day boolean DEFAULT false, date_tbd boolean DEFAULT false,
 deposit_paid_date timestamptz, hold_expiry timestamptz);
CREATE TABLE public.venue_spaces(id uuid PRIMARY KEY, name text, blocks_all_spaces boolean DEFAULT false);
CREATE TABLE public.private_booking_items(id serial PRIMARY KEY, booking_id uuid, item_type text, space_id uuid);
INSERT INTO venue_spaces VALUES ('{ROOM_A}','The Dining Room',false),('{ROOM_B}','The Snug',false),('{WHOLE}','Entire Pub',true);
"""


def function_block(source: Path, name: str) -> str:
    text = source.read_text()
    match = re.search(r'CREATE OR REPLACE FUNCTION public\.' + name + r'\(.*?\$function\$;', text, re.S)
    if not match:
        raise RuntimeError(f'{name} not found in {source.name}')
    return match.group(0)


def main():
    with tempfile.TemporaryDirectory(prefix='room-clash-pg-') as folder:
        work = Path(folder); socket = work / 'socket'; socket.mkdir(); cluster = work / 'db'
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'), '-o', f"-k {socket} -c listen_addresses=''", '-w', 'start'], check=True, capture_output=True)
        cmd = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1']
        try:
            def sql(value):
                result = subprocess.run(cmd, input=value, text=True, capture_output=True)
                if result.returncode: raise RuntimeError(result.stderr)
                return result.stdout.strip()

            def sql_error(value):
                result = subprocess.run(cmd, input=value, text=True, capture_output=True)
                return result.stderr if result.returncode else ''

            def expect_clash(statement, label):
                err = sql_error(statement)
                assert 'Space conflict' in err and '23P01' in sql_error("\\set VERBOSITY verbose\n" + statement), f'FAIL {label}: {err!r}'
                print(f'PASS {label}')

            def expect_ok(statement, label):
                err = sql_error(statement)
                assert err == '', f'FAIL {label}: {err!r}'
                print(f'PASS {label}')

            sql(SETUP)
            sql(function_block(OCCUPIES_SOURCE, 'private_booking_occupies_space'))
            sql(function_block(WINDOW_SOURCE, 'private_booking_occupied_window'))
            sql(MIGRATION.read_text())

            def hire(n, date, status='confirmed', **extra):
                cols = {'id': f"'d0000000-0000-0000-0000-{n:012d}'", 'customer_name': f"'Guest {n}'", 'status': f"'{status}'",
                        'event_date': f"'{date}'", 'start_time': "'18:00'", 'end_time': "'23:00'"}
                cols.update(extra)
                sql(f"INSERT INTO private_bookings({','.join(cols)}) VALUES ({','.join(cols.values())});")
                return f'd0000000-0000-0000-0000-{n:012d}'

            def room(booking, space):
                return f"INSERT INTO private_booking_items(booking_id,item_type,space_id) VALUES ('{booking}','space','{space}');"

            first = hire(1, '2036-05-01')
            expect_ok(room(first, ROOM_A), 'first hire takes the dining room')
            second = hire(2, '2036-05-01')
            expect_clash(room(second, ROOM_A), 'a second live hire that night cannot take the same room')
            expect_ok(room(second, ROOM_B), 'a second hire can take another room that night')
            third = hire(3, '2036-05-01')
            expect_clash(room(third, WHOLE), 'the whole venue clashes with any room held that night')
            lapsed = hire(4, '2036-05-01', status='draft', hold_expiry="now() - interval '1 day'")
            expect_ok(room(lapsed, ROOM_A), 'a lapsed draft holds nothing and is not refused')
            expect_ok(f"INSERT INTO private_booking_items(booking_id,item_type) VALUES ('{third}','catering');", 'non-room lines are never checked')

            moved = hire(5, '2036-05-08')
            expect_ok(room(moved, ROOM_A), 'a hire a week later takes the dining room')
            expect_clash(f"UPDATE private_bookings SET event_date='2036-05-01' WHERE id='{moved}';", 'moving that hire onto the clash is refused')

            cancelled = hire(6, '2036-05-01', status='cancelled')
            expect_ok(room(cancelled, ROOM_A), 'a cancelled hire holds nothing')
            expect_clash(f"UPDATE private_bookings SET status='draft', hold_expiry=now() + interval '7 days' WHERE id='{cancelled}';",
                         'reinstating a cancelled hire onto a clash is refused')

            # A clash that already exists (made before the guard): money must still land.
            legacy = hire(7, '2036-05-15')
            legacy2 = hire(8, '2036-05-15', status='draft', hold_expiry="now() + interval '7 days'")
            sql("ALTER TABLE private_booking_items DISABLE TRIGGER private_booking_items_room_clash_guard;"
                + room(legacy, ROOM_A) + room(legacy2, ROOM_A)
                + "ALTER TABLE private_booking_items ENABLE TRIGGER private_booking_items_room_clash_guard;")
            expect_ok(f"UPDATE private_bookings SET deposit_paid_date=now(), status='confirmed' WHERE id='{legacy2}';",
                      'a deposit landing on an existing clash is never refused')

            # The race: session one adds the room and holds its transaction open; session two tries
            # the same room meanwhile. Two waits on the lock, then sees one's row and is refused.
            racer1 = hire(9, '2036-06-01')
            racer2 = hire(10, '2036-06-01')
            one = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            one.stdin.write('BEGIN;\n' + room(racer1, ROOM_A) + '\nSELECT pg_sleep(2);\nCOMMIT;\n'); one.stdin.close()
            time.sleep(0.7)
            started = time.monotonic()
            err = sql_error(room(racer2, ROOM_A))
            waited = time.monotonic() - started
            one.wait(timeout=30)
            assert one.returncode == 0, one.stderr.read()
            assert 'Space conflict' in err, f'FAIL race: second save landed ({err!r})'
            assert waited > 0.5, f'FAIL race: second save did not wait on the lock ({waited:.2f}s)'
            count = sql(f"SELECT count(*) FROM private_booking_items WHERE space_id='{ROOM_A}' AND booking_id IN ('{racer1}','{racer2}');")
            assert count == '1', f'FAIL race: {count} rows'
            print('PASS two racing saves for one room: the second waits, then is refused')

            grants = sql("SELECT coalesce(proacl::text,'') FROM pg_proc WHERE proname='assert_private_hire_rooms_free';")
            assert 'authenticated' not in grants and 'anon' not in grants, f'FAIL grants {grants}'
            config = sql("SELECT count(*) FROM pg_proc WHERE proname IN ('assert_private_hire_rooms_free','private_booking_items_room_clash_guard','private_bookings_room_clash_guard') AND prosecdef AND proconfig IS NOT NULL;")
            assert config == '3', f'FAIL security definer / search_path: {config}'
            print('PASS functions are SECURITY DEFINER with a pinned search_path, not callable by anon or authenticated')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], capture_output=True)


if __name__ == '__main__':
    main()
