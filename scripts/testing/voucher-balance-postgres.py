#!/usr/bin/env python3
"""Run the balance voucher migration in an isolated socket-only PostgreSQL database.

supabase/migrations/20261217120000_voucher_balance.sql lets a money voucher be part-used (Peter, 17 December
2026): vouchers.balance_of_id, voucher_till_issue_balance, the quiz and bingo "Hand this in on the night"
lines and terms v2.2. The harness builds the voucher tables exactly as voucher-slips-postgres.py does (from the
migrations that define them, never a copy), runs the slips migration, then proves:

  1. a rolled-back run leaves nothing behind, and the migration runs twice without error;
  2. the quiz and bingo lines end "Hand this in on the night." once, within 140 characters, and no other line
     changed;
  3. v2.2 has 21 clauses, 19 identical to v2.1, the two reworded ones exactly as drafted, and is the newest;
  4. a 25 pound voucher redeemed on a till order for 10.80 gives one balance voucher of 14.20: same type,
     customer, event, won-at words and use by date, terms v2.2, status issued, no approver, linked by
     balance_of_id, with generated and issued events on it and a note on the original;
  5. asking again answers the same voucher as a replay and makes nothing more;
  6. refusals: another order's reference (TRANSACTION_MISMATCH), a voucher not used (NOT_REDEEMED), an offer or a
     percentage (NOT_MONEY), used in full (NO_BALANCE), a figure that does not match (BALANCE_MISMATCH), an
     unknown number (NOT_FOUND), and a bad expected figure or blank reference (VALIDATION_ERROR);
  7. the balance voucher does not count towards the approving manager's 20 a day;
  8. EXECUTE is refused to anon and authenticated and allowed to service_role; the function is SECURITY DEFINER
     with search_path = public; a second balance voucher for one original is refused by the unique index.

Run with: LC_ALL=C python3 scripts/testing/voucher-balance-postgres.py
"""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('voucher_slips_harness', HERE / 'voucher-slips-postgres.py')
slips = importlib.util.module_from_spec(_spec)
assert _spec.loader is not None
_spec.loader.exec_module(slips)

PG = slips.PG
BALANCE_MIGRATION = slips.MIGRATIONS / '20261217120000_voucher_balance.sql'
UNDO_GUARD_MIGRATION = slips.MIGRATIONS / '20261217140000_voucher_balance_undo_guard.sql'
CUSTOMER = slips.CUSTOMER
EVENT = slips.EVENT
MANAGER = slips.MANAGER_1
CASHIER = slips.CASHIER
USER = slips.USER
q = slips.q

SINGLE = ('Single redemption|A voucher is used in one transaction or booking. A money voucher (an amount to spend) does not '
          'have to be used in full: we keep it, and any amount left is given on a new voucher with the same use by date. Any '
          'other voucher must be used in full in one transaction or booking.')
UNUSED = ('Unused value|Any amount left on a money voucher is only given as a new voucher, never as cash, change or a refund. '
          'Where the full entitlement of any other voucher is not used, no change, refund, credit or replacement voucher will '
          'be provided.')


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='voucher-balance-pg-') as folder:
        work = Path(folder)
        socket = work / 'socket'
        socket.mkdir()
        cluster = work / 'db'
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([
            str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(work / 'log'),
            '-o', f"-k {socket} -c listen_addresses=''", '-w', 'start'
        ], check=True, capture_output=True)
        command = [str(PG / 'psql'), '-h', str(socket), '-d', 'postgres', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1']

        def run(value: str) -> subprocess.CompletedProcess:
            return subprocess.run(command, input=value, text=True, capture_output=True)

        def sql(value: str) -> str:
            result = run(value)
            if result.returncode:
                raise RuntimeError(result.stderr)
            return result.stdout.strip()

        def refuses(value: str, message: str, label: str) -> None:
            result = run(value)
            if result.returncode == 0:
                raise AssertionError(f'{label}: expected an error containing {message!r}, got success')
            if message not in result.stderr:
                raise AssertionError(f'{label}: expected {message!r}, got {result.stderr!r}')
            print(f'PASS {label}')

        def check(value: str, expected: str, label: str) -> None:
            got = sql(value)
            if got != expected:
                raise AssertionError(f'{label}: expected {expected!r}, got {got!r}')
            print(f'PASS {label}')

        def call_json(value: str) -> dict:
            return json.loads(sql(value))

        today = sql("select (now() at time zone 'Europe/London')::date;")

        def plus(days: int) -> str:
            return sql(f"select ('{today}'::date + {days})::text;")

        counter = {'n': 0}

        def make(type_id: str) -> dict:
            counter['n'] += 1
            made = call_json(
                f"select public.voucher_create_issued({q(type_id)}, {q(CUSTOMER)}, {q(EVENT)}, null, '{plus(20)}', '{today}', 'foh', "
                f"{q(CASHIER)}, {q(USER)}, 'Cash Ier', {q(MANAGER)}, null, 'Mana Ger', 'balance-test-{counter['n']}', 20)::text;")
            assert made['success'] is True, made
            return made['voucher']

        def redeem(voucher: dict, ref: str, used: int) -> None:
            sql(f"update public.vouchers set status = 'redeemed', redeemed_at = now(), redeemed_by_name = 'Cash Ier', "
                f"transaction_ref = {q(ref)}, redeemed_value_pence = {used} where id = '{voucher['id']}';")

        def balance(number: str, ref: str, expected: int) -> dict:
            return call_json(f"select public.voucher_till_issue_balance({q(number)}, {q(ref)}, {expected}, '{today}', "
                             f"{q(USER)}, {q(CASHIER)}, 'Cash Ier')::text;")

        def refused(result: dict, code: str, label: str) -> None:
            assert result['success'] is False and result['error_code'] == code, (label, result)
            print(f'PASS {label}')

        try:
            sql(slips.SETUP)
            sql(slips.foundation_tables())
            sql('create trigger voucher_types_set_updated_at before update on public.voucher_types for each row execute function public.update_updated_at_column();')
            sql(slips.LIFECYCLE_COLUMNS)
            sql(slips.between(slips.FOUNDATION, 'INSERT INTO public.voucher_types', 'ON CONFLICT (id) DO NOTHING;'))
            sql(slips.between(slips.FOUNDATION, 'INSERT INTO public.terms_versions', 'ON CONFLICT (version) DO NOTHING;'))
            sql(slips.PLAIN_TEXT.read_text())
            sql(slips.ROAST_SIX.read_text())
            sql(slips.between(slips.LIFECYCLE, 'insert into public.voucher_types\n  (id, display_title, cover_title, value_pence, requires_booking, alcohol, entitlement_html, hero, copy,\n   sort_order, active, discount_kind, percent_off, digital_only)',
                              "11, true, 'percent', 25, true);"))
            sql(slips.QR_MIGRATION.read_text())
            sql(slips.OFFERS_MIGRATION.read_text())
            sql(f"""
              insert into public.customers values ('{CUSTOMER}');
              insert into public.events values ('{EVENT}', 'Quiz Night', '2026-12-15');
              insert into public.employees (employee_id, first_name, last_name, status, employment_end_date) values
                ('{MANAGER}', 'Mana', 'Ger', 'Active', null), ('{CASHIER}', 'Cash', 'Ier', 'Active', null);
              insert into public.till_staff_access (employee_id, till_role, is_enabled) values
                ('{MANAGER}', 'manager', true), ('{CASHIER}', 'supervisor', true);
            """)
            sql(slips.SLIPS_MIGRATION.read_text())
            # Offers as the till sees them (20261215120000 and later): give the free drink its offer, so that it is
            # not a money voucher even if it ever carried a value.
            sql("update public.voucher_types set till_offer_kind = 'free', till_offer_max_items = 1 where id = 'free-drink';"
                " update public.voucher_types set till_offer_kind = 'percent', till_offer_percent = 20, till_offer_max_items = 6 where id = 'roast-20-six';")
            lines_before = sql("select string_agg(id || '=' || slip_text, '|' order by id) from public.voucher_types where id not in ('quiz-four', 'bingo-four');")

            # 1. Rolled back, then twice.
            body = '\n'.join(line for line in BALANCE_MIGRATION.read_text().splitlines() if line.strip() not in ('begin;', 'commit;'))
            sql('begin;\n' + body + '\nrollback;')
            check("select (select count(*) from information_schema.columns where table_name = 'vouchers' and column_name = 'balance_of_id')"
                  " + (select count(*) from pg_proc where proname = 'voucher_till_issue_balance')"
                  " + (select count(*) from public.terms_versions where version = 'v2.2');",
                  '0', 'a rolled-back run leaves nothing behind')
            sql(BALANCE_MIGRATION.read_text())
            sql(BALANCE_MIGRATION.read_text())
            print('PASS the migration runs a second time without error')

            # 2. Quiz and bingo.
            for type_id in ('quiz-four', 'bingo-four'):
                check(f"select (slip_text like '%Hand this in on the night.')::text || '|' || "
                      f"((length(slip_text) - length(replace(slip_text, 'Hand this in', ''))) / length('Hand this in'))::text || '|' || "
                      f"(length(slip_text) <= 140)::text from public.voucher_types where id = '{type_id}';",
                      'true|1|true', f'{type_id} says hand it in on the night, once, within 140 characters')
            check("select string_agg(id || '=' || slip_text, '|' order by id) from public.voucher_types where id not in ('quiz-four', 'bingo-four');",
                  lines_before, 'no other short line changed')

            # 3. Terms v2.2.
            check("select jsonb_array_length(clauses)::text from public.terms_versions where version = 'v2.2';", '21', 'v2.2 has 21 clauses')
            check("select count(*) from public.terms_versions a, public.terms_versions b, "
                  "jsonb_array_elements(a.clauses) with ordinality as x(c, o), jsonb_array_elements(b.clauses) with ordinality as y(c, o) "
                  "where a.version = 'v2.2' and b.version = 'v2.1' and x.o = y.o and x.c = y.c;",
                  '19', '19 clauses are identical to v2.1')
            check("select clauses -> 5 ->> 'heading' || '|' || (clauses -> 5 ->> 'body') from public.terms_versions where version = 'v2.2';",
                  SINGLE, 'clause 6 is the drafted text')
            check("select clauses -> 7 ->> 'heading' || '|' || (clauses -> 7 ->> 'body') from public.terms_versions where version = 'v2.2';",
                  UNUSED, 'clause 8 is the drafted text')
            check("select count(*) from public.terms_versions where version = 'v2.2';", '1', 'one v2.2 row after two runs')
            check("select version from public.terms_versions order by effective_from desc, created_at desc limit 1;", 'v2.2',
                  'v2.2 is the version a new voucher takes')

            # 4. A 25 pound voucher used for 10.80.
            original = make('food-drink-25')
            assert original['value_pence'] == 2500, original
            redeem(original, 'till:7:order', 1080)
            first = balance(original['voucher_number'], 'till:7:order', 1420)
            assert first['success'] is True and first['replay'] is False and first['balance_pence'] == 1420, first
            made = first['voucher']
            for field in ('type_id', 'customer_id', 'event_id', 'won_at_label', 'expiry_date'):
                assert made[field] == original[field], (field, made[field], original[field])
            assert made['value_pence'] == 1420 and made['status'] == 'issued' and made['terms_version'] == 'v2.2', made
            assert made['balance_of_id'] == original['id'] and made['voucher_number'] != original['voucher_number'], made
            assert made['approved_by_employee_id'] is None and made['approved_by_user_id'] is None, made
            print('PASS a balance voucher of 14.20 is made with the same type, customer, event, words and use by date')
            check(f"select string_agg(action, ',' order by action) from public.voucher_events where voucher_id = '{made['id']}';",
                  'generated,issued', 'the balance voucher has generated and issued events')
            check(f"select detail ->> 'balance_voucher' || '|' || (detail ->> 'balance_pence') from public.voucher_events "
                  f"where voucher_id = '{original['id']}' and action = 'note';",
                  f"{made['voucher_number']}|1420", 'the original carries a note naming the balance voucher')
            check(f"select status || '|' || redeemed_value_pence from public.vouchers where id = '{original['id']}';", 'redeemed|1080',
                  'the original stays redeemed for what it took off')

            # 5. A repeat.
            again = balance(original['voucher_number'], 'till:7:order', 1420)
            assert again['success'] is True and again['replay'] is True and again['voucher']['id'] == made['id'], again
            print('PASS asking again answers the same voucher as a replay')
            check(f"select count(*) from public.vouchers where balance_of_id = '{original['id']}';", '1', 'one balance voucher only')

            # 6. Refusals.
            other = make('food-10')
            refused(balance(other['voucher_number'], 'till:8:order', 500), 'NOT_REDEEMED', 'a voucher not used is refused')
            redeem(other, 'till:8:order', 600)
            refused(balance(other['voucher_number'], 'till:9:other', 400), 'TRANSACTION_MISMATCH', "another order's reference is refused")
            refused(balance(other['voucher_number'], 'till:8:order', 500), 'BALANCE_MISMATCH', 'a figure that does not match is refused')
            full = make('drinks-10')
            redeem(full, 'till:10:order', 1000)
            refused(balance(full['voucher_number'], 'till:10:order', 1), 'NO_BALANCE', 'a voucher used in full is refused')
            drink = make('free-drink')
            redeem(drink, 'till:11:order', 600)
            refused(balance(drink['voucher_number'], 'till:11:order', 1), 'NOT_MONEY', 'an offer voucher is refused')
            percent = make('roast-20-six')
            redeem(percent, 'till:12:order', 600)
            refused(balance(percent['voucher_number'], 'till:12:order', 1), 'NOT_MONEY', 'a percentage offer voucher is refused')
            refused(balance('AN-9999-9999', 'till:13:order', 100), 'NOT_FOUND', 'an unknown number is refused')
            refused(balance(other['voucher_number'], 'till:8:order', 0), 'VALIDATION_ERROR', 'a balance of nothing is refused')
            refused(balance(other['voucher_number'], ' ', 400), 'VALIDATION_ERROR', 'a blank reference is refused')
            ok_other = balance(other['voucher_number'], 'till:8:order', 400)
            assert ok_other['success'] is True and ok_other['voucher']['value_pence'] == 400, ok_other
            print('PASS the right figure on the right order is made')

            # 7. Not counted towards the manager's 20.
            day_start = f"'{today}'::timestamp at time zone 'Europe/London'"
            check(f"select count(*) from public.vouchers where approved_by_employee_id = '{MANAGER}' and created_at >= {day_start};",
                  str(counter['n']), "balance vouchers do not count towards the manager's 20 a day")

            # 8. Grants and the index.
            for role in ('anon', 'authenticated'):
                check(f"select has_function_privilege('{role}', 'public.voucher_till_issue_balance(text, text, integer, date, uuid, uuid, text)', 'EXECUTE');",
                      'f', f'{role} cannot run the function')
            check("select has_function_privilege('service_role', 'public.voucher_till_issue_balance(text, text, integer, date, uuid, uuid, text)', 'EXECUTE');",
                  't', 'service_role can run the function')
            check("select prosecdef::text || '|' || array_to_string(proconfig, ',') from pg_proc where proname = 'voucher_till_issue_balance';",
                  'true|search_path=public', 'the function is SECURITY DEFINER with search_path = public')
            refuses(f"insert into public.vouchers (voucher_number, type_id, batch_id, status, terms_version, balance_of_id) "
                    f"select 'AN-0101-0001', type_id, batch_id, 'generated', terms_version, '{original['id']}' from public.vouchers where id = '{made['id']}';",
                    'vouchers_balance_of_id_key', 'a second balance voucher for one original is refused')

            # 9. An original with a balance voucher cannot be put back (20261217140000), from the till or FOH.
            sql(UNDO_GUARD_MIGRATION.read_text())
            sql(UNDO_GUARD_MIGRATION.read_text())
            print('PASS the undo guard runs a second time without error')
            refused(call_json(f"select public.voucher_till_undo_redeem({q(original['voucher_number'])}, 'till:7:order', {q(USER)}, "
                              f"{q(CASHIER)}, 'Cash Ier', 'undo-1')::text;"), 'BALANCE_ISSUED', 'the till cannot undo an original with a balance voucher')
            refused(call_json(f"select public.voucher_undo_redeem({q(original['voucher_number'])}, {q(USER)}, {q(CASHIER)}, 'Cash Ier', "
                              f"false, 'Wrong bill', 'foh', 'undo-2')::text;"), 'BALANCE_ISSUED', 'FOH cannot undo an original with a balance voucher')
            check(f"select status || '|' || redeemed_value_pence from public.vouchers where id = '{original['id']}';",
                  'redeemed|1080', 'the refused undo leaves the original as it was')
            plain = make('food-10')
            redeem(plain, 'till:20:order', 1000)
            undone = call_json(f"select public.voucher_till_undo_redeem({q(plain['voucher_number'])}, 'till:20:order', {q(USER)}, "
                               f"{q(CASHIER)}, 'Cash Ier', 'undo-3')::text;")
            assert undone['success'] is True and undone['voucher']['status'] == 'issued', undone
            print('PASS a voucher with no balance voucher is still undone as before')
            for role in ('anon', 'authenticated'):
                for signature in ('voucher_till_undo_redeem(text, text, uuid, uuid, text, text)',
                                  'voucher_undo_redeem(text, uuid, uuid, text, boolean, text, text, text)'):
                    check(f"select has_function_privilege('{role}', 'public.{signature}', 'EXECUTE');", 'f', f'{role} cannot run {signature.split("(")[0]}')

            print('ALL PASS')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
