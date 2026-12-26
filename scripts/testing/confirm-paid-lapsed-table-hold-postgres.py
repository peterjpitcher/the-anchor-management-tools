#!/usr/bin/env python3
"""confirm_paid_lapsed_table_hold_v01 (20261226171500), on a throwaway socket-only PostgreSQL.

A PayPal deposit that arrives after its table booking's hold ran out confirms the booking only while its
tables are still free, checked and written in one transaction under the same table row locks as the
assignment trigger. Built over production's table booking engine (table_booking_engine_db.py).

Checks:
  * SECURITY DEFINER, search_path=public, service_role only; a second run is a no-op;
  * free tables: confirmed, with the same fields as buildPayPalDepositCompletedUpdate;
  * another live booking, a private hire block or communal event seats on a table: tables_taken, nothing written;
  * a booking that is not live (cancelled, or another lapsed hold) does not count as taking the table;
  * outside booking: tables_unknown; capture already on it: already_recorded; cancelled: closed;
    the booking no longer holds this PayPal order (staff took cash or waived it): order_mismatch;
    missing: not_found; bad arguments refused;
  * concurrency: a booking whose assignment is being written (uncommitted) on the same table makes the
    confirm wait, then answer tables_taken, so the table is never held by two confirmed bookings.
"""
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import table_booking_engine_db as e  # noqa: E402

MIGRATION = e.MIGRATIONS / '20261226171500_confirm_paid_lapsed_table_hold.sql'
KEYS = e.KEYS
DAY = e.DAY
LAPSED = '2026-01-01T00:00:00+00'
CALL = "SELECT confirm_paid_lapsed_table_hold_v01('{id}', 'ORDER-1', 'CAP-1', 40, '2036-06-30T18:00:00+00');"


def main():
    with e.engine_db(prefix='lapsed-confirm-', with_new=True) as db:
        sql, check, expect = db.sql, db.check, db.expect
        sql('ALTER TABLE table_bookings ADD COLUMN paypal_deposit_order_id text, ADD COLUMN paypal_deposit_capture_id text, '
            'ADD COLUMN deposit_amount_locked numeric, ADD COLUMN card_capture_completed_at timestamptz;')
        sql(MIGRATION.read_text())
        before = db.md5_of('confirm_paid_lapsed_table_hold_v01')
        sql(MIGRATION.read_text())
        expect(db.md5_of('confirm_paid_lapsed_table_hold_v01'), before, 'a second run of the migration is a no-op')

        oid = "(SELECT oid FROM pg_proc WHERE proname = 'confirm_paid_lapsed_table_hold_v01')"
        check(f"(SELECT prosecdef AND proconfig = ARRAY['search_path=public'] FROM pg_proc WHERE oid = {oid})",
              'SECURITY DEFINER with search_path=public')
        check(f"has_function_privilege('service_role', {oid}, 'EXECUTE') AND NOT has_function_privilege('anon', {oid}, 'EXECUTE') "
              f"AND NOT has_function_privilege('authenticated', {oid}, 'EXECUTE')", 'service_role only')

        def lapsed(tables=('low4a',), **kw):
            booking = db.book(4, list(tables), status='pending_payment', hold_expires_at=LAPSED, **kw)
            sql(f"UPDATE table_bookings SET paypal_deposit_order_id = 'ORDER-1' WHERE id = '{booking}';")
            return booking

        def state(booking):
            return sql("SELECT concat_ws('|', status, payment_status, payment_method, paypal_deposit_capture_id, "
                       "deposit_amount_locked, hold_expires_at IS NULL, confirmed_at, card_capture_completed_at) "
                       f"FROM table_bookings WHERE id = '{booking}';")

        # ---- free tables ---------------------------------------------------------------------------------
        db.clear()
        a = lapsed()
        expect(sql(CALL.format(id=a)), 'confirmed', 'free tables: confirmed')
        expect(state(a), 'confirmed|completed|paypal|CAP-1|40|t|2036-06-30 18:00:00+00|2036-06-30 18:00:00+00',
               'and written as buildPayPalDepositCompletedUpdate writes it')
        expect(sql(CALL.format(id=a)), 'already_recorded', 'a second call: already_recorded')

        # ---- taken ---------------------------------------------------------------------------------------
        db.clear()
        a = lapsed()
        untouched = state(a)
        db.book(2, ['low4a'], start='20:00')
        expect(sql(CALL.format(id=a)), 'tables_taken', 'another live booking on the table: tables_taken')
        expect(state(a), untouched, 'and nothing was written')

        db.clear()
        a = lapsed(('low4a', 'low4b'))
        db.book(2, ['low4b'], start='18:00', minutes=90)
        expect(sql(CALL.format(id=a)), 'tables_taken', 'any one of its tables taken is enough')

        db.clear()
        a = lapsed()
        sql(f"INSERT INTO fixture_private_blocks VALUES ('{KEYS['low4a']}', '{DAY} 18:00+00', '{DAY} 23:00+00');")
        expect(sql(CALL.format(id=a)), 'tables_taken', 'a private hire block on the table: tables_taken')

        db.clear()
        sql('DELETE FROM event_communal_seat_allocations; DELETE FROM bookings;')
        a = lapsed()
        sql("INSERT INTO bookings(id, status) VALUES ('00000000-0000-0000-0000-0000000e0001', 'confirmed');"
            "INSERT INTO event_communal_seat_allocations(event_booking_id, table_id, start_datetime, end_datetime) "
            f"VALUES ('00000000-0000-0000-0000-0000000e0001', '{KEYS['low4a']}', '{DAY} 19:30+00', '{DAY} 21:00+00');")
        expect(sql(CALL.format(id=a)), 'tables_taken', 'communal event seats on the table: tables_taken')
        sql('DELETE FROM event_communal_seat_allocations; DELETE FROM bookings;')

        # ---- not taken by bookings that are not live -----------------------------------------------------
        db.clear()
        a = lapsed()
        other = lapsed()  # a second lapsed hold on the same table: the trigger allows it, and it holds nothing
        sql(f"UPDATE table_bookings SET status = 'cancelled' WHERE id = '{other}';")
        lapsed()
        expect(sql(CALL.format(id=a)), 'confirmed', 'cancelled bookings and other lapsed holds do not take the table')

        db.clear()
        a = lapsed()
        db.book(2, ['low4a'], start='12:00', minutes=90)
        expect(sql(CALL.format(id=a)), 'confirmed', 'a booking on the same table at another time does not clash')

        # ---- other answers -------------------------------------------------------------------------------
        db.clear()
        a = lapsed(())
        sql(f"UPDATE table_bookings SET is_outside_seating = true WHERE id = '{a}';")
        expect(sql(CALL.format(id=a)), 'tables_unknown', 'an outside booking: tables_unknown')
        expect(sql(f"SELECT status FROM table_bookings WHERE id = '{a}';"), 'pending_payment', 'and it stays unconfirmed')

        a = lapsed()
        sql(f"UPDATE table_bookings SET paypal_deposit_capture_id = 'CAP-0' WHERE id = '{a}';")
        expect(sql(CALL.format(id=a)), 'already_recorded', 'a capture already on it: already_recorded')
        expect(sql(f"SELECT paypal_deposit_capture_id FROM table_bookings WHERE id = '{a}';"), 'CAP-0', 'and it is kept')

        db.clear()
        a = lapsed()
        sql(f"UPDATE table_bookings SET status = 'cancelled' WHERE id = '{a}';")
        expect(sql(CALL.format(id=a)), 'closed', 'a cancelled booking: closed, never reopened')
        expect(sql(f"SELECT status FROM table_bookings WHERE id = '{a}';"), 'cancelled', 'and it stays cancelled')
        expect(sql(CALL.format(id='00000000-0000-0000-0000-00000000dead')), 'not_found', 'no such booking: not_found')

        # Staff recorded cash or waived the deposit while the guest was in PayPal: that clears the order.
        db.clear()
        a = lapsed()
        sql(f"UPDATE table_bookings SET paypal_deposit_order_id = NULL, payment_method = 'cash' WHERE id = '{a}';")
        untouched = state(a)
        expect(sql(CALL.format(id=a)), 'order_mismatch', 'the order was cleared by staff: order_mismatch')
        expect(state(a), untouched, 'and the cash settlement is not overwritten')
        sql(f"UPDATE table_bookings SET paypal_deposit_order_id = 'ORDER-2' WHERE id = '{a}';")
        expect(sql(CALL.format(id=a)), 'order_mismatch', 'a different order on the booking: order_mismatch')
        db.refused("SELECT confirm_paid_lapsed_table_hold_v01(gen_random_uuid(), '', 'CAP-1', 40, NULL);",
                   'confirm_paid_lapsed_table_hold_invalid_arguments', 'an empty order id is refused')
        db.refused("SELECT confirm_paid_lapsed_table_hold_v01(gen_random_uuid(), 'ORDER-1', '', 40, NULL);",
                   'confirm_paid_lapsed_table_hold_invalid_arguments', 'an empty capture id is refused')
        db.refused("SELECT confirm_paid_lapsed_table_hold_v01(gen_random_uuid(), 'ORDER-1', 'CAP-1', 0, NULL);",
                   'confirm_paid_lapsed_table_hold_invalid_arguments', 'a zero amount is refused')

        # ---- concurrency: the gap the review found -------------------------------------------------------
        db.clear()
        a = lapsed()
        writer = db.popen(
            "BEGIN;\n"
            "WITH b AS (INSERT INTO table_bookings(customer_id, status, party_size, committed_party_size, booking_date, "
            "booking_time, booking_purpose, start_datetime, end_datetime, booking_type) VALUES "
            f"('{e.OTHER_CUSTOMER}', 'confirmed', 2, 2, '{DAY}', '19:30', 'food', '{DAY} 19:30+00', "
            f"'{DAY} 21:00+00', 'regular') RETURNING id, start_datetime, end_datetime)\n"
            "INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime) "
            f"SELECT id, '{KEYS['low4a']}', start_datetime, end_datetime FROM b;\n"
            "SELECT pg_sleep(2);\n"
            "COMMIT;\n")
        time.sleep(0.7)
        started = time.monotonic()
        answer = sql(CALL.format(id=a))
        waited = time.monotonic() - started
        out, err = writer.communicate(timeout=60)
        if writer.returncode:
            raise RuntimeError('writer session failed: ' + err)
        expect(answer, 'tables_taken', 'a booking being written on the same table: the confirm waits, then answers tables_taken')
        if waited < 0.8:
            raise RuntimeError(f'FAIL the confirm did not wait for the writer (waited {waited:.2f}s)')
        print(f'PASS the confirm waited {waited:.1f}s for the writer to commit')
        expect(sql("SELECT count(*) FROM table_bookings WHERE status = 'confirmed';"), '1',
               'only one confirmed booking holds the table')

        # And the other way round: once confirmed, a new booking on the table is refused by the trigger.
        db.clear()
        a = lapsed()
        expect(sql(CALL.format(id=a)), 'confirmed', 'confirmed first')
        db.refused(
            "WITH b AS (INSERT INTO table_bookings(customer_id, status, party_size, committed_party_size, booking_date, "
            "booking_time, booking_purpose, start_datetime, end_datetime, booking_type) VALUES "
            f"('{e.OTHER_CUSTOMER}', 'confirmed', 2, 2, '{DAY}', '19:30', 'food', '{DAY} 19:30+00', "
            f"'{DAY} 21:00+00', 'regular') RETURNING id, start_datetime, end_datetime) "
            "INSERT INTO booking_table_assignments(table_booking_id, table_id, start_datetime, end_datetime) "
            f"SELECT id, '{KEYS['low4a']}', start_datetime, end_datetime FROM b;",
            'table_assignment_overlap', 'then a new booking on the same table is refused as an overlap')

        print('ALL PASS')


if __name__ == '__main__':
    main()
