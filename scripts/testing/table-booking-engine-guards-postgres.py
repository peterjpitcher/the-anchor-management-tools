#!/usr/bin/env python3
"""Table booking engine guards of 19 December 2026, on a throwaway socket-only PostgreSQL.

Migrations under test (applied over production's engine as rebuilt by table_booking_engine_db.py):
  * 20261219193300_table_booking_engine_guards.sql
      - create_table_booking_core_v06 refuses an ONLINE booking for a customer who already holds a live,
        overlapping table booking: state blocked, reason customer_conflict, no booking id. Staff and
        walk-in channels are not refused;
      - check_table_availability_v06 asks the repack planner for at most table_repack_availability_max_plans
        slots per request.
  * 20261219193310_table_booking_staff_moves.sql
      - reschedule_table_booking_v07 (BOH date/time change in one transaction);
      - create_table_booking_staff_v07 (preferred tables applied in the same transaction);
      - assign_walk_in_tables_v01 (walk-in assignments under the table_alloc lock).
"""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import table_booking_engine_db as e  # noqa: E402

KEYS = e.KEYS
DAY = e.DAY
CUSTOMER = e.CUSTOMER
OTHER = e.OTHER_CUSTOMER


def main():
    with e.engine_db(prefix='engine-guards-') as db:
        sql, check, expect = db.sql, db.check, db.expect
        before = {name: db.md5_of(name) for name in ('create_table_booking_core_v06', 'check_table_availability_v06')}

        # A rolled-back run changes nothing.
        guards_text = e.GUARDS.read_text()
        sql('BEGIN;' + guards_text.replace('\nBEGIN;\n', '\n', 1).replace('\nCOMMIT;\n', '\n') + 'ROLLBACK;')
        for name, wanted in before.items():
            expect(db.md5_of(name), wanted, f'a rolled-back guards run leaves {name} alone')

        e.apply_new(db)
        after = {name: db.md5_of(name) for name in before}
        for name in before:
            if after[name] == before[name]:
                raise RuntimeError(f'FAIL {name} did not change')
        print('PASS both functions were patched')
        sql(guards_text)
        for name, wanted in after.items():
            expect(db.md5_of(name), wanted, f'{name}: a second run of the guards migration is a no-op')
        sql(e.STAFF_MOVES.read_text())
        print('PASS the staff moves migration runs twice')

        for name in ('create_table_booking_core_v06', 'check_table_availability_v06', 'reschedule_table_booking_v07',
                     'create_table_booking_staff_v07', 'assign_walk_in_tables_v01'):
            oid = f"(SELECT oid FROM pg_proc WHERE proname = '{name}')"
            check(f"(SELECT prosecdef AND proconfig = ARRAY['search_path=public'] FROM pg_proc WHERE oid = {oid})",
                  f'{name}: SECURITY DEFINER with search_path=public')
            check(f"has_function_privilege('service_role', {oid}, 'EXECUTE') AND NOT has_function_privilege('anon', {oid}, 'EXECUTE') "
                  f"AND NOT has_function_privilege('authenticated', {oid}, 'EXECUTE')",
                  f'{name}: service_role only')

        # ---- 1. same-customer duplicate guard -----------------------------------------------------------
        db.clear()
        first = db.core(2)
        expect(first['state'], 'confirmed', 'online: the first booking is confirmed')
        second = db.core(2)
        expect((second['state'], second.get('reason')), ('blocked', 'customer_conflict'),
               'online: the same guest retrying the same slot is refused as customer_conflict')
        expect('table_booking_id' in second, False, 'and the refusal carries no booking id')
        expect(sql('SELECT count(*) FROM table_bookings;'), '1', 'and no second booking, hold or assignment was written')
        overlapping = db.core(2, time='19:45')
        expect(overlapping.get('reason'), 'customer_conflict', 'online: an overlapping later time is refused too')
        expect(db.core(2, time='13:00')['state'], 'confirmed', 'online: a time that does not overlap is allowed')
        expect(db.core(2, customer=OTHER)['state'], 'confirmed', 'online: a different guest in the same slot is allowed')
        staff = db.core(2, channel='staff')
        expect(staff['state'], 'confirmed', 'staff: a second booking for the same guest is allowed (staff may mean it)')
        walkin = db.core(2, channel='walkin')
        expect(walkin['state'], 'confirmed', 'walk-in: never refused for the guest (walk-ins can share a customer)')

        db.clear()
        db.book(2, ['dr4a'], status='cancelled')
        expect(db.core(2)['state'], 'confirmed', 'a cancelled booking does not count')
        db.clear()
        db.book(8, ['dr6a', 'dr6b'], status='pending_payment', hold_expires_at='2020-01-01 00:00+00')
        expect(db.core(2)['state'], 'confirmed', 'a lapsed unpaid hold does not count')
        db.clear()
        db.book(8, ['dr6a', 'dr6b'], status='pending_payment', hold_expires_at='2036-06-30 23:00+00')
        expect(db.core(2).get('reason'), 'customer_conflict', 'a live unpaid hold counts')
        db.clear()
        public = json.loads(sql(f"SELECT create_table_booking_public_v06('{CUSTOMER}', '{DAY}', '19:00', 2)::text;"))
        expect(public['state'], 'confirmed', 'public entry point: first booking')
        public2 = json.loads(sql(f"SELECT create_table_booking_public_v06('{CUSTOMER}', '{DAY}', '19:00', 3)::text;"))
        expect(public2.get('reason'), 'customer_conflict',
               'public entry point (the website, and create_table_booking_christmas_v01 which calls it): refused')
        staff_v06 = json.loads(sql(f"SELECT create_table_booking_staff_v06('{CUSTOMER}', '{DAY}', '19:00', 2)::text;"))
        expect(staff_v06['state'], 'confirmed', 'staff entry point: not refused')

        # ---- 2. the repack planner cap in availability --------------------------------------------------
        db.clear()
        sql("INSERT INTO system_settings(key, value) VALUES ('table_repack_enabled', '{\"value\": true}') "
            "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;")
        # Every table taken all day by seated (unmovable) parties, so no slot has a free table.
        for key in KEYS:
            booking = db.book(2, [key], start='12:00', minutes=600)
            sql(f"UPDATE table_bookings SET seated_at = now() WHERE id = '{booking}';")

        def planner_calls(budget):
            if budget is None:
                sql("DELETE FROM system_settings WHERE key = 'table_repack_availability_max_plans';")
            else:
                sql("INSERT INTO system_settings(key, value) VALUES ('table_repack_availability_max_plans', "
                    f"'{{\"value\": {budget}}}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;")
            out = sql("BEGIN; SET LOCAL track_functions = 'all'; "
                      f"SELECT check_table_availability_v06('{DAY}', 2, 'food', false, false, 0, 'online')::text; "
                      "SELECT coalesce((SELECT calls FROM pg_stat_xact_user_functions WHERE funcname = 'plan_table_repack'), 0); "
                      "COMMIT;").splitlines()
            raw = json.loads(out[0])
            return int(out[1]), raw

        calls, raw = planner_calls(None)
        expect(calls, 4, 'availability asks the planner for at most 4 slots by default')
        check(f"{len(raw['slots'])} > 4", f'(the day has {len(raw["slots"])} slots with no free table)')
        expect({slot['state'] for slot in raw['slots']}, {'unavailable'}, 'and every slot past the cap is unavailable')
        calls, raw = planner_calls(0)
        expect(calls, 0, 'a cap of 0 turns the planner off for availability')
        calls, raw = planner_calls(100)
        expect(calls, len(raw['slots']), 'a large cap lets every slot ask (the cap is what limited it)')
        sql("UPDATE system_settings SET value = '{\"value\": false}' WHERE key = 'table_repack_enabled';")

        # ---- 3. reschedule_table_booking_v07 ------------------------------------------------------------
        def reschedule(booking, day=DAY, time='20:00', minutes=105, bypass_cutoff=False, bypass_pacing=False):
            return json.loads(sql(
                f"SELECT reschedule_table_booking_v07('{booking}', '{day}', '{time}', {minutes}, "
                f"('{day} {time}+00')::timestamptz, {str(bypass_cutoff).lower()}, {str(bypass_pacing).lower()})::text;"))

        def tables_of(booking):
            return sql("SELECT coalesce(string_agg(t.name, ' + ' ORDER BY t.name), '') FROM booking_table_assignments a "
                       f"JOIN tables t ON t.id = a.table_id WHERE a.table_booking_id = '{booking}';")

        db.clear()
        moving = db.book(2, ['dr4a'], start='18:00', minutes=120)  # 105 guest + 15 gap
        sql(f"UPDATE table_bookings SET end_datetime = start_datetime + interval '105 minutes', duration_minutes = 105 WHERE id = '{moving}';")
        moved = reschedule(moving, time='19:30')
        expect(moved['state'], 'updated', 'reschedule: a free time on the same date is accepted')
        expect(tables_of(moving), 'Dining Room 4a', 'and the booking keeps its table when it is free')
        expect(sql(f"SELECT start_datetime::text || ' ' || end_datetime::text FROM table_bookings WHERE id = '{moving}';"),
               f'{DAY} 19:30:00+00 {DAY} 21:15:00+00', 'and the guest window is the new time for the given length')
        expect(sql(f"SELECT max(end_datetime)::text FROM booking_table_assignments WHERE table_booking_id = '{moving}';"),
               f'{DAY} 21:30:00+00', 'and the table hold carries the 15 minute gap it had')

        db.book(2, ['dr4a'], start='13:00', minutes=120, customer=OTHER)
        moved = reschedule(moving, time='13:30')
        expect(moved['state'], 'updated', 'reschedule: a time where its table is taken still succeeds')
        check(f"(SELECT NOT EXISTS (SELECT 1 FROM booking_table_assignments WHERE table_booking_id = '{moving}' AND table_id = '{KEYS['dr4a']}'))",
              'and the booking was moved off the taken table')
        expect(moved['tables_changed'], True, 'and the answer says the tables changed')

        sql(f"UPDATE table_bookings SET table_pinned = true WHERE id = '{moving}';")
        pinned_table = sql(f"SELECT table_id FROM booking_table_assignments WHERE table_booking_id = '{moving}';")
        db.book(2, [next(k for k, v in KEYS.items() if v == pinned_table)], start='16:00', minutes=120, customer=OTHER)
        state_before = sql(f"SELECT start_datetime::text FROM table_bookings WHERE id = '{moving}';")
        expect(reschedule(moving, time='16:30').get('reason'), 'table_unavailable',
               'reschedule: a pinned booking whose table is taken at the new time is refused')
        expect(sql(f"SELECT start_datetime::text FROM table_bookings WHERE id = '{moving}';"), state_before, 'and nothing moved')
        sql(f"UPDATE table_bookings SET table_pinned = false WHERE id = '{moving}';")

        past = json.loads(sql(f"SELECT reschedule_table_booking_v07('{moving}', '2020-01-01', '19:00', 105, '2020-01-01 19:00+00')::text;"))
        expect(past.get('reason'), 'in_past', 'reschedule: a time already passed is refused')

        expect(reschedule(moving, time='20:45').get('reason'), 'cut_off',
               'reschedule: food in the kitchen\'s last 30 minutes is refused')
        expect(reschedule(moving, time='20:45', bypass_cutoff=True)['state'], 'updated', 'unless the cut-off is bypassed (as staff create does)')

        period = '00000000-0000-0000-0000-00000000dddd'
        sql(f"INSERT INTO booking_periods(id, code, name, period_kind, is_active, starts_on, ends_on) VALUES "
            f"('{period}', 'xmas', 'Christmas', 'christmas', true, '2036-12-01', '2036-12-24');")
        refused = reschedule(moving, day='2036-12-02', time='19:00')
        expect(refused.get('reason'), 'seasonal_period_change', 'reschedule: a move onto a date in a seasonal period is refused')
        expect(sql(f"SELECT booking_date::text FROM table_bookings WHERE id = '{moving}';"), DAY, 'and the date did not change')
        expect(reschedule(moving, day='2036-07-02', time='19:00')['state'], 'updated', 'a move to another ordinary date is allowed')

        db.clear()
        sql("UPDATE system_settings SET value = '{\"value\": true}' WHERE key = 'kitchen_pacing_enabled';")
        crowd = db.book(18, ['dr6a', 'dr6b', 'dr6c'], start='19:00', minutes=150, customer=OTHER)
        mover = db.book(4, ['low4a'], start='13:00', minutes=120)
        expect(reschedule(mover, time='19:00').get('reason'), 'slot_full', 'reschedule: kitchen pacing applies to the new time')
        expect(reschedule(mover, time='19:00', bypass_pacing=True)['state'], 'updated', 'unless pacing is overridden')
        # 14 + 4 fits under the ceiling of 19 (25 less a reserve of 6); counting the mover twice would not.
        sql(f"UPDATE table_bookings SET party_size = 14, committed_party_size = 14 WHERE id = '{crowd}';")
        expect(reschedule(mover, time='19:15')['state'], 'updated',
               'and a booking already in the window does not count against itself')
        sql("UPDATE system_settings SET value = '{\"value\": false}' WHERE key = 'kitchen_pacing_enabled';")

        # ---- 4. create_table_booking_staff_v07 with preferred tables ------------------------------------
        def staff_v07(party, preferred, customer=CUSTOMER, time='19:00', channel='walkin'):
            ids = ', '.join(f"'{KEYS[k]}'::uuid" for k in preferred)
            return json.loads(sql(
                f"SELECT create_table_booking_staff_v07(p_customer_id := '{customer}', p_booking_date := '{DAY}', "
                f"p_booking_time := '{time}', p_party_size := {party}, p_channel := '{channel}', "
                f"p_preferred_table_ids := ARRAY[{ids}]::uuid[])::text;"))

        db.clear()
        got = staff_v07(2, ['high4'])
        expect((got['state'], got['preferred_tables_applied']), ('confirmed', True), 'staff v07: the chosen lane is applied')
        expect(tables_of(got['table_booking_id']), 'High 4', 'and the booking sits on it')
        expect(got['table_name'], 'High 4', 'and the answer names it')
        expect(sql(f"SELECT table_pinned::text FROM table_bookings WHERE id = '{got['table_booking_id']}';"), 'true', 'and it is pinned')
        taken = staff_v07(2, ['high4'], customer=OTHER)
        expect((taken['state'], taken['preferred_tables_applied']), ('confirmed', False),
               'staff v07: a lane already taken is not applied, the booking stands on another table')
        check(f"(SELECT NOT EXISTS (SELECT 1 FROM booking_table_assignments WHERE table_booking_id = '{taken['table_booking_id']}' AND table_id = '{KEYS['high4']}'))",
              'and it is not on the taken lane')
        plain = json.loads(sql(f"SELECT create_table_booking_staff_v07('{OTHER}', '{DAY}', '13:00', 2)::text;"))
        expect('preferred_tables_applied' in plain, False, 'staff v07 with no preference answers exactly as v06')

        # ---- 5. assign_walk_in_tables_v01 ---------------------------------------------------------------
        db.clear()
        raw_booking = db.book(4, [], start='19:00', minutes=120)

        def assign(booking, preferred=(), party=4):
            ids = ', '.join(f"'{KEYS[k]}'::uuid" for k in preferred)
            arr = f"ARRAY[{ids}]::uuid[]" if preferred else 'NULL'
            return json.loads(sql(
                f"SELECT assign_walk_in_tables_v01('{booking}', '{DAY} 19:00+00', '{DAY} 21:00+00', {party}, 'food', 0, false, {arr})::text;"))

        got = assign(raw_booking, ['big'])
        expect((got['state'], got['preferred_tables_applied']), ('assigned', True), 'walk-in assign: the preferred table is used')
        expect(assign(raw_booking).get('reason'), 'already_assigned', 'a second assign for the same booking is refused')
        other = db.book(4, [], start='19:00', minutes=120, customer=OTHER)
        got = assign(other, ['big'])
        expect((got['state'], got['preferred_tables_applied']), ('assigned', False),
               'walk-in assign: a taken preference falls back to the best free table')
        for key in KEYS:
            if not sql(f"SELECT 1 FROM booking_table_assignments WHERE table_id = '{KEYS[key]}' LIMIT 1;"):
                db.book(2, [key], start='19:00', minutes=120)
        last = db.book(2, [], start='19:00', minutes=120)
        expect(assign(last, party=2).get('reason'), 'no_table', 'walk-in assign: a full floor answers no_table and writes nothing')
        check(f"NOT EXISTS (SELECT 1 FROM booking_table_assignments WHERE table_booking_id = '{last}')", 'nothing written')

    print('ALL PASS table-booking-engine-guards')


if __name__ == '__main__':
    main()
