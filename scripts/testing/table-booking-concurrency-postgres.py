#!/usr/bin/env python3
"""Parallel table bookings for the last table, on a throwaway socket-only PostgreSQL (bookings review of
19 December 2026: "missing tests: parallel double-booking").

Two real sessions run at the same time against the engine as production holds it (table_booking_engine_db.py)
plus the migrations of 19 December 2026:
  * two online creates for the last free table: exactly one is confirmed, the other answers no_table, and the
    table holds one assignment;
  * the same guest retrying in parallel with two idempotency keys: one booking, the other customer_conflict;
  * two staff creates that each prefer the same joined pair, named in reverse order: no deadlock, one gets the
    pair, the other is refused or seated elsewhere;
  * two walk-in assigns (assign_walk_in_tables_v01) asking for the last joined pair in reverse order: no
    deadlock, one assigned, the other no_table;
  * and the old unlocked walk-in path (raw assignment inserts, joined tables in reverse order) shown failing
    with an overlap or deadlock error, which is why the lock is needed.
Each first session holds its transaction open briefly (pg_sleep) so the second really overlaps it.
"""
import json
from pathlib import Path
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import table_booking_engine_db as e  # noqa: E402

KEYS = e.KEYS
DAY = e.DAY
CUSTOMER = e.CUSTOMER
OTHER = e.OTHER_CUSTOMER
HOLD = 0.8


def parallel(db, first, second):
    """Runs two transactions so the second starts while the first still holds its locks."""
    a = db.popen(f"BEGIN;\n{first}\nSELECT pg_sleep({HOLD});\nCOMMIT;\n")
    time.sleep(HOLD / 4)
    b = db.popen(f"BEGIN;\n{second}\nCOMMIT;\n")
    out = []
    for proc in (a, b):
        try:
            stdout, stderr = proc.communicate(timeout=60)
        except subprocess.TimeoutExpired:
            for other in (a, b):
                other.kill()
            stdout, stderr = proc.communicate()
            raise RuntimeError(f'FAIL a session hung for 60 seconds (lock wait?): {stderr.strip()}')
        out.append((proc.returncode, stdout.strip().splitlines()[0] if stdout.strip() else '', stderr.strip()))
    return out


def fill_all_but(db, keep, start='19:00'):
    for key in KEYS:
        if key not in keep:
            db.book(2, [key], start=start, minutes=240, customer='00000000-0000-0000-0000-0000000000ff')


def main():
    with e.engine_db(prefix='engine-race-', with_new=True) as db:
        sql, expect, check = db.sql, db.expect, db.check

        # ---- two online creates for the last table -------------------------------------------------------
        db.clear()
        fill_all_but(db, {'low4a'})
        call_a = db.core_call(2, customer=CUSTOMER) + ';'
        call_b = db.core_call(2, customer=OTHER) + ';'
        (ra, a, ea), (rb, b, eb) = parallel(db, call_a, call_b)
        if ra or rb:
            raise RuntimeError(f'FAIL a session errored: {ea} {eb}')
        states = sorted([json.loads(a)['state'], json.loads(b).get('reason') or json.loads(b)['state']])
        expect(states, ['confirmed', 'no_table'], 'two parallel online creates for the last table: one confirmed, one no_table')
        expect(sql(f"SELECT count(*) FROM booking_table_assignments WHERE table_id = '{KEYS['low4a']}';"), '1',
               'and the last table holds exactly one assignment')

        # ---- the same guest retrying in parallel -----------------------------------------------------------
        db.clear()
        call = db.core_call(2, customer=CUSTOMER) + ';'
        (ra, a, ea), (rb, b, eb) = parallel(db, call, call)
        if ra or rb:
            raise RuntimeError(f'FAIL a session errored: {ea} {eb}')
        expect(sorted([json.loads(a)['state'], json.loads(b).get('reason')]), ['confirmed', 'customer_conflict'],
               'the same guest twice in parallel (two idempotency keys): one booking, one customer_conflict')
        expect(sql(f"SELECT count(*) FROM table_bookings WHERE customer_id = '{CUSTOMER}';"), '1', 'and one booking row')

        # ---- two staff creates preferring the same joined pair, reverse order --------------------------------
        db.clear()
        fill_all_but(db, {'low4a', 'low4b', 'big'})

        def staff_v07(customer, preferred):
            ids = ', '.join(f"'{KEYS[k]}'::uuid" for k in preferred)
            return (f"SELECT create_table_booking_staff_v07(p_customer_id := '{customer}', p_booking_date := '{DAY}', "
                    f"p_booking_time := '19:00', p_party_size := 7, p_channel := 'walkin', p_deposit_waived := true, "
                    f"p_overrides := ROW(true, false, false, false)::table_allocation_overrides, "
                    f"p_preferred_table_ids := ARRAY[{ids}]::uuid[])::text;")

        (ra, a, ea), (rb, b, eb) = parallel(db, staff_v07(CUSTOMER, ['low4a', 'low4b']), staff_v07(OTHER, ['low4b', 'low4a']))
        if ra or rb:
            raise RuntimeError(f'FAIL a session errored (deadlock?): {ea} {eb}')
        print('PASS two staff creates preferring one joined pair in reverse order: no deadlock, no error')
        results = [json.loads(a), json.loads(b)]
        applied = sorted(str(r.get('preferred_tables_applied')) for r in results)
        expect(applied.count('True'), 1, 'exactly one of them got the pair')
        check(f"(SELECT count(*) FROM booking_table_assignments WHERE table_id IN ('{KEYS['low4a']}', '{KEYS['low4b']}')) = 2",
              'and the pair holds one booking (two assignment rows)')

        # ---- two walk-in assigns for the last joined pair, reverse order -------------------------------------
        db.clear()
        fill_all_but(db, {'low4a', 'low4b'})
        one = db.book(7, [], start='19:00', minutes=120, customer=CUSTOMER)
        two = db.book(7, [], start='19:00', minutes=120, customer=OTHER)

        def assign(booking, preferred):
            ids = ', '.join(f"'{KEYS[k]}'::uuid" for k in preferred)
            return (f"SELECT assign_walk_in_tables_v01('{booking}', '{DAY} 19:00+00', '{DAY} 21:00+00', 7, 'food', 0, false, "
                    f"ARRAY[{ids}]::uuid[])::text;")

        (ra, a, ea), (rb, b, eb) = parallel(db, assign(one, ['low4a', 'low4b']), assign(two, ['low4b', 'low4a']))
        if ra or rb:
            raise RuntimeError(f'FAIL a session errored (deadlock?): {ea} {eb}')
        outcomes = sorted([json.loads(a).get('reason') or json.loads(a)['state'], json.loads(b).get('reason') or json.loads(b)['state']])
        expect(outcomes, ['assigned', 'no_table'], 'two walk-in assigns for the last joined pair in reverse order: one assigned, one no_table')

        # ---- the old unlocked path, for contrast -------------------------------------------------------------
        db.clear()
        fill_all_but(db, {'low4a', 'low4b'})
        one = db.book(7, [], start='19:00', minutes=120, customer=CUSTOMER)
        two = db.book(7, [], start='19:00', minutes=120, customer=OTHER)

        def raw_insert(booking, order):
            rows = ', '.join(f"('{booking}', '{KEYS[k]}', '{DAY} 19:00+00', '{DAY} 21:00+00')" for k in order)
            return ("INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime) "
                    f"VALUES {rows};")

        (ra, a, ea), (rb, b, eb) = parallel(db, raw_insert(one, ['low4a', 'low4b']), raw_insert(two, ['low4b', 'low4a']))
        failures = [err for code, _, err in ((ra, a, ea), (rb, b, eb)) if code]
        if not failures:
            raise RuntimeError('FAIL the unlocked path was expected to refuse one of the two inserts')
        print('PASS for contrast, the unlocked raw insert path refuses one party with: '
              + ('deadlock' if any('deadlock' in f for f in failures) else 'an overlap error')
              + ' (the route now maps 23P01 and 40P01 to a 409)')

    print('ALL PASS table-booking-concurrency')


if __name__ == '__main__':
    main()
