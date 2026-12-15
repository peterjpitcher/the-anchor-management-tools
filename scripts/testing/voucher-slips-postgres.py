#!/usr/bin/env python3
"""Run the A19 voucher slips migration in an isolated socket-only PostgreSQL database.

supabase/migrations/20261215150000_voucher_slips.sql adds the short line on each voucher type, slip
batches, the create key and approver columns on vouchers, terms version v2.1, voucher_print_requests
and voucher_create_issued (Peter, 15 December 2026). The harness builds the voucher tables by cutting
the CREATE TABLE statements and seeds out of the migrations that define them (never a copy), runs the
migrations that later changed voucher_types, vouchers and the terms whole, then proves:

  1. a rolled-back run leaves nothing behind, and the migration runs twice without error, the second
     run leaving an edited short line and the single v2.1 row alone;
  2. all 11 types carry a short line of 140 characters or fewer, and the check refuses 141;
  3. v2.1 has 21 clauses, 19 identical to v2.0, the two new ones exactly as approved, effective from
     London today, and is the version a new batch picks (newest by effective_from, created_at);
  4. one key twice makes one voucher (replay, same number, two events); two sessions with one key make
     one; a replay after the expiry date is out of range still answers;
  5. the 21st voucher for one till manager is refused, another manager is allowed, a cancelled voucher
     still counts, and the same holds for an AMS user; two sessions for one approver at the limit make
     one voucher;
  6. a non-manager, a switched-off manager, a left employee, a leaver past their last day, no approver
     and an unknown approver are refused with NOT_MANAGER; a leaver on their last day is allowed;
  7. inactive, emailed-only and no-short-line types are refused (TYPE_NOT_PRINTABLE), an unknown type
     and customer give NOT_FOUND;
  8. expiry yesterday and 91 days ahead are refused; today and 90 days ahead are allowed;
  9. the day's slip batch is shared by a type's vouchers on the day, ready, slip, not digital, with the
     live type and total_count kept true; a slip batch cannot also be digital;
 10. the voucher carries status issued, the approver columns, a qr_code, a number AN-YYMM-NNNN, the
     event name as the won-at words when none are typed, and events generated and issued with no name
     or phone in them;
 11. EXECUTE on the function is refused to anon and authenticated and allowed to service_role; it is
     SECURITY DEFINER with search_path = public; voucher_print_requests has RLS on, no policies, and no
     access for anon or authenticated; its checks refuse a bad state and a 201 character reason.

Run with: LC_ALL=C python3 scripts/testing/voucher-slips-postgres.py
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATIONS = ROOT / 'supabase/migrations'
FOUNDATION = MIGRATIONS / '20260802000001_voucher_foundation.sql'
PLAIN_TEXT = MIGRATIONS / '20260802000004_voucher_seed_plain_text.sql'
ROAST_SIX = MIGRATIONS / '20260923111724_voucher_type_roast_twenty_six.sql'
LIFECYCLE = MIGRATIONS / '20261102210508_return_visit_lifecycle.sql'
QR_MIGRATION = MIGRATIONS / '20261207100000_voucher_till_qr.sql'
OFFERS_MIGRATION = MIGRATIONS / '20261215120000_voucher_till_offers.sql'
SLIPS_MIGRATION = MIGRATIONS / '20261215150000_voucher_slips.sql'

USER = '22222222-2222-4222-8222-222222222222'
USER_B = '22222222-2222-4222-8222-222222222223'
USER_C = '22222222-2222-4222-8222-222222222224'
CUSTOMER = '44444444-4444-4444-8444-444444444444'
EVENT = '55555555-5555-4555-8555-555555555555'


def employee(n: int) -> str:
    return f'33333333-3333-4333-8333-{n:012d}'


MANAGER_1, MANAGER_2, MANAGER_3, MANAGER_4, MANAGER_5 = (employee(n) for n in (1, 2, 3, 4, 5))
STAFF, DISABLED, FORMER, LEAVER_PAST, LEAVER_TODAY, NO_ACCESS_ROW = (employee(n) for n in (6, 7, 8, 9, 10, 11))
CASHIER = employee(12)

SETUP = f"""
create extension pgcrypto;
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create table public.employees (
  employee_id uuid primary key, first_name text, last_name text, status text not null, employment_end_date date,
  auth_user_id uuid);
create table public.till_staff_access (
  employee_id uuid primary key references public.employees(employee_id) on delete cascade,
  till_role text not null default 'staff' check (till_role in ('staff', 'supervisor', 'manager')),
  is_enabled boolean not null default true);
create table public.events (id uuid primary key, name text not null, date date not null);
create table public.customers (id uuid primary key);
create function public.update_updated_at_column() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end; $$;
create function public.voucher_reminders_recompute(p_voucher_id uuid) returns void language plpgsql as $$ begin null; end; $$;
"""

# Columns the return-visit migration (20261102210508 section 3) added that the function reads or writes.
# The lifecycle migration cannot run whole here: it needs the marketing tables.
LIFECYCLE_COLUMNS = """
alter table public.voucher_types
  add column discount_kind text not null default 'fixed',
  add column percent_off smallint,
  add column digital_only boolean not null default false;
alter table public.voucher_batches
  add column digital boolean not null default false,
  add column marketing_campaign_id uuid;
alter table public.vouchers
  add column marketing_recipient_id uuid,
  add column redeemed_value_pence integer;
"""


def between(path: Path, start_marker: str, end_marker: str) -> str:
    text = path.read_text()
    start = text.index(start_marker)
    end = text.index(end_marker, start) + len(end_marker)
    return text[start:end]


def foundation_tables() -> str:
    text = FOUNDATION.read_text()
    return text[text.index('create table public.voucher_types'):text.index('-- updated_at maintenance')]


def q(value) -> str:
    if value is None:
        return 'null'
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, int):
        return str(value)
    return "'" + str(value).replace("'", "''") + "'"


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='voucher-slips-pg-') as folder:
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

        def create_sql(type_id='food-10', customer=CUSTOMER, event=None, label='Quiz night', expiry=None,
                       source='foh', actor_employee=CASHIER, actor_user=USER, actor_name='Cash Ier',
                       approver_employee=MANAGER_1, approver_user=None, approver_name='Mana Ger',
                       key=None, limit=20) -> str:
            expiry = expiry or plus(30)
            return (f"select public.voucher_create_issued({q(type_id)}, {q(customer)}, {q(event)}, {q(label)}, '{expiry}', "
                    f"'{today}', {q(source)}, {q(actor_employee)}, {q(actor_user)}, {q(actor_name)}, "
                    f"{q(approver_employee)}, {q(approver_user)}, {q(approver_name)}, {q(key)}, {limit})::text;")

        counter = {'n': 0}

        def fresh_key() -> str:
            counter['n'] += 1
            return f'key-{counter["n"]:08d}'

        def create(**kwargs) -> dict:
            kwargs.setdefault('key', fresh_key())
            return call_json(create_sql(**kwargs))

        def ok(result: dict, label: str) -> dict:
            assert result['success'] is True, (label, result)
            print(f'PASS {label}')
            return result

        def refused(result: dict, code: str, label: str) -> None:
            assert result['success'] is False and result['error_code'] == code, (label, result)
            assert result['current_status'] is None and result.get('message'), (label, result)
            print(f'PASS {label}')

        try:
            sql(SETUP)
            sql(foundation_tables())
            sql('create trigger voucher_types_set_updated_at before update on public.voucher_types for each row execute function public.update_updated_at_column();')
            sql(LIFECYCLE_COLUMNS)
            # The foundation seeds (eight types and terms v2.0), then the later type inserts, as production ran them.
            sql(between(FOUNDATION, 'INSERT INTO public.voucher_types', 'ON CONFLICT (id) DO NOTHING;'))
            sql(between(FOUNDATION, 'INSERT INTO public.terms_versions', 'ON CONFLICT (version) DO NOTHING;'))
            sql(PLAIN_TEXT.read_text())
            sql(ROAST_SIX.read_text())
            sql(between(LIFECYCLE, 'insert into public.voucher_types\n  (id, display_title, cover_title, value_pence, requires_booking, alcohol, entitlement_html, hero, copy,\n   sort_order, active, discount_kind, percent_off, digital_only)',
                        "11, true, 'percent', 25, true);"))
            sql(QR_MIGRATION.read_text())
            sql(OFFERS_MIGRATION.read_text())
            check("select count(*) from public.voucher_types;", '11', 'the 11 types exist before the migration')

            sql(f"""
              insert into public.customers values ('{CUSTOMER}');
              insert into public.events values ('{EVENT}', 'Quiz Night', '2026-12-15');
              insert into public.employees (employee_id, first_name, last_name, status, employment_end_date) values
                ('{MANAGER_1}', 'Mana', 'Ger', 'Active', null),
                ('{MANAGER_2}', 'Second', 'Manager', 'Active', null),
                ('{MANAGER_3}', 'Third', 'Manager', 'Active', null),
                ('{MANAGER_4}', 'Fourth', 'Manager', 'Active', null),
                ('{MANAGER_5}', 'Fifth', 'Manager', 'Active', null),
                ('{STAFF}', 'Just', 'Staff', 'Active', null),
                ('{DISABLED}', 'Switched', 'Off', 'Active', null),
                ('{FORMER}', 'Former', 'Manager', 'Former', null),
                ('{LEAVER_PAST}', 'Leaver', 'Past', 'Started Separation', '{plus(-1)}'),
                ('{LEAVER_TODAY}', 'Leaver', 'Today', 'Started Separation', '{today}'),
                ('{NO_ACCESS_ROW}', 'No', 'Row', 'Active', null),
                ('{CASHIER}', 'Cash', 'Ier', 'Active', null);
              insert into public.till_staff_access (employee_id, till_role, is_enabled) values
                ('{MANAGER_1}', 'manager', true), ('{MANAGER_2}', 'manager', true), ('{MANAGER_3}', 'manager', true),
                ('{MANAGER_4}', 'manager', true), ('{MANAGER_5}', 'manager', true),
                ('{STAFF}', 'staff', true), ('{DISABLED}', 'manager', false), ('{FORMER}', 'manager', true),
                ('{LEAVER_PAST}', 'manager', true), ('{LEAVER_TODAY}', 'manager', true),
                ('{CASHIER}', 'supervisor', true);
            """)

            # 1. Rolled back, then twice.
            body = '\n'.join(line for line in SLIPS_MIGRATION.read_text().splitlines() if line.strip() not in ('begin;', 'commit;'))
            sql('begin;\n' + body + '\nrollback;')
            check("select (select count(*) from information_schema.columns where table_name = 'voucher_types' and column_name = 'slip_text')"
                  " + (select count(*) from pg_proc where proname = 'voucher_create_issued')"
                  " + (select count(*) from pg_tables where tablename = 'voucher_print_requests')"
                  " + (select count(*) from public.terms_versions where version = 'v2.1');",
                  '0', 'a rolled-back run leaves nothing behind')
            sql(SLIPS_MIGRATION.read_text())
            sql("update public.voucher_types set slip_text = 'Edited in AMS.' where id = 'food-drink-25';")
            sql(SLIPS_MIGRATION.read_text())
            print('PASS the migration runs a second time without error')
            check("select slip_text from public.voucher_types where id = 'food-drink-25';", 'Edited in AMS.',
                  'a second run leaves an edited short line alone')
            check("select count(*) from public.terms_versions where version = 'v2.1';", '1', 'a second run leaves one v2.1 row')
            sql("update public.voucher_types set slip_text = '£25 towards food and drink.' where id = 'food-drink-25';")

            # 2. Short lines.
            check("select count(*) from public.voucher_types where slip_text is not null and length(slip_text) between 1 and 140;",
                  '11', 'all 11 types carry a short line of 140 characters or fewer')
            check("select slip_text from public.voucher_types where id = 'food-10';", '£10 towards food from our menu. Not for drinks.',
                  'the food-10 line is the approved wording, in plain UTF-8')
            check("select slip_text from public.voucher_types where id = 'house-wine';",
                  'One 750ml bottle of house red, white or rosé still wine, always the cheapest on the bill. Not sparkling or premium wine.',
                  'the house-wine line keeps its accent')
            # Peter, 15 December 2026: the free drink names the optics and a spirit with its mixer; the roast for two
            # says kids roasts count and never says "any day".
            check("select slip_text from public.voucher_types where id = 'free-drink';",
                  'Always the cheapest drink on the bill: draught pint, bottled beer, cider or ale, glass of house wine, optics single and mixer or soft drink.',
                  'the free drink line names the optics')
            check("select slip_text from public.voucher_types where id = 'roast-two';",
                  'Two Sunday roasts, always the two cheapest on the bill, kids roasts too. Not starters, desserts, drinks, sides, upgrades or special menus.',
                  'the roast for two line says kids roasts count')
            check("select count(*) from public.voucher_types where slip_text ilike '%any day%';", '0', 'no slip line says any day')
            refuses("update public.voucher_types set slip_text = repeat('x', 141) where id = 'food-10';", 'voucher_types_slip_text_length',
                    'a 141 character short line is refused')
            refuses("update public.voucher_types set slip_text = '   ' where id = 'food-10';", 'voucher_types_slip_text_length',
                    'a blank short line is refused')

            # 3. Terms v2.1.
            check("select jsonb_array_length(clauses)::text from public.terms_versions where version = 'v2.1';", '21', 'v2.1 has 21 clauses')
            check("select count(*) from public.terms_versions a, public.terms_versions b, "
                  "jsonb_array_elements(a.clauses) with ordinality as x(c, o), jsonb_array_elements(b.clauses) with ordinality as y(c, o) "
                  "where a.version = 'v2.1' and b.version = 'v2.0' and x.o = y.o and x.c = y.c;",
                  '19', '19 clauses are identical to v2.0')
            check("select clauses -> 15 ->> 'heading' || '|' || (clauses -> 15 ->> 'body') from public.terms_versions where version = 'v2.1';",
                  'Invalid vouchers|A voucher will not be accepted where it is expired, altered, illegible, copied by anyone other than The Anchor, '
                  'already redeemed, replaced, cancelled in the voucher system or otherwise cannot be verified.',
                  'clause 16 is exactly the approved text')
            check("select clauses -> 16 ->> 'heading' || '|' || (clauses -> 16 ->> 'body') from public.terms_versions where version = 'v2.1';",
                  'Lost, damaged or stolen vouchers|If a voucher is lost, damaged or stolen we can print it again, where we can find it in the voucher '
                  'system and it has not been redeemed, cancelled or expired. A reprint carries the same voucher number. The voucher can still be '
                  'redeemed only once, by whoever presents it first.',
                  'clause 17 is exactly the approved text')
            check("select effective_from::text || '|' || published_by from public.terms_versions where version = 'v2.1';",
                  f'{today}|Peter Pitcher, 15 December 2026', 'v2.1 is effective from London today and names who published it')
            check("select version from public.terms_versions order by effective_from desc, created_at desc limit 1;", 'v2.1',
                  'v2.1 is the version a new batch takes')
            # A migration run against a v2.0 that is not as expected refuses rather than reword the wrong clause.
            sql("delete from public.terms_versions where version = 'v2.1';"
                " update public.terms_versions set clauses = jsonb_set(clauses, '{15,heading}', '\"Something else\"') where version = 'v2.0';")
            refuses(SLIPS_MIGRATION.read_text(), 'clauses 16 and 17 are not', 'a v2.0 with another heading at position 15 stops the migration')
            sql("update public.terms_versions set clauses = jsonb_set(clauses, '{15,heading}', '\"Invalid vouchers\"') where version = 'v2.0';")
            sql(SLIPS_MIGRATION.read_text())
            check("select count(*) from public.terms_versions where version = 'v2.1';", '1', 'with v2.0 restored the migration builds v2.1 again')

            # 4. One key, one voucher.
            key = fresh_key()
            first = ok(create(key=key), 'a voucher is made')
            assert first['replay'] is False
            voucher = first['voucher']
            assert voucher['status'] == 'issued' and voucher['create_key'] == key, voucher
            second = ok(create(key=key), 'the same key again answers')
            assert second['replay'] is True and second['voucher']['voucher_number'] == voucher['voucher_number'], second
            check(f"select count(*) from public.vouchers where create_key = '{key}';", '1', 'one key twice makes one voucher')
            check(f"select count(*) from public.voucher_events where voucher_id = '{voucher['id']}';", '2', 'a replay adds no event')
            check(f"select string_agg(action, ',' order by action) from public.voucher_events where voucher_id = '{voucher['id']}';",
                  'generated,issued', 'the events are generated and issued')
            # A replay still answers when the dates it was made with would now be refused.
            late = call_json(create_sql(key=key, expiry=plus(200)))
            assert late['success'] is True and late['replay'] is True, late
            print('PASS a replay answers before validation, so a retry after a slow answer still works')

            two = fresh_key()
            holder = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            holder.stdin.write(f"begin;\n{create_sql(key=two)}\nselect pg_sleep(3);\ncommit;\n")
            holder.stdin.close()
            time.sleep(1.0)
            started = time.monotonic()
            raced = call_json(create_sql(key=two))
            waited = time.monotonic() - started
            holder.wait(timeout=30)
            if holder.returncode:
                raise AssertionError('the holding session failed: ' + holder.stderr.read())
            assert waited > 1.0, f'the second session did not wait on the key lock ({waited:.2f}s)'
            assert raced['success'] is True and raced['replay'] is True, raced
            check(f"select count(*) from public.vouchers where create_key = '{two}';", '1', 'two sessions with one key make one voucher')
            print(f'PASS the second session waited {waited:.1f}s on the key lock, then answered as a replay')

            # 5. The daily limit.
            for i in range(19):
                assert create(approver_employee=MANAGER_2)['success'], i
            ok(create(approver_employee=MANAGER_2), 'the 20th voucher one manager approves is made')
            refused(create(approver_employee=MANAGER_2), 'DAILY_LIMIT', 'the 21st voucher one manager approves is refused')
            check(f"select count(*) from public.vouchers where approved_by_employee_id = '{MANAGER_2}';", '20', 'the refused one made nothing')
            ok(create(approver_employee=MANAGER_3), 'another manager is still allowed')
            # A cancelled voucher still counts.
            a = create(approver_employee=MANAGER_4, limit=2)['voucher']
            ok(create(approver_employee=MANAGER_4, limit=2), 'a second voucher for a manager with a limit of 2')
            sql(f"update public.vouchers set status = 'cancelled', cancelled_at = now(), cancelled_reason = 'test' where id = '{a['id']}';")
            refused(create(approver_employee=MANAGER_4, limit=2), 'DAILY_LIMIT', 'a cancelled voucher still counts towards the limit')
            # An AMS user is counted on the user column, apart from the till's managers.
            ok(create(source='management', actor_employee=None, actor_user=USER, approver_employee=None, approver_user=USER, approver_name='Signed In', limit=1),
               'an AMS user makes a voucher')
            refused(create(source='management', actor_employee=None, actor_user=USER, approver_employee=None, approver_user=USER, limit=1),
                    'DAILY_LIMIT', 'the same AMS user is refused over their limit')
            ok(create(source='management', actor_employee=None, actor_user=USER_B, approver_employee=None, approver_user=USER_B, limit=1),
               'another AMS user is allowed')
            managed = create(source='management', actor_employee=None, actor_user=USER_B, approver_employee=None, approver_user=USER_B, limit=5)['voucher']
            assert managed['approved_by_user_id'] == USER_B and managed['approved_by_employee_id'] is None, managed
            print('PASS an AMS voucher stores the approving user and no employee')
            refused(create(source='management', actor_employee=None, actor_user=USER, approver_employee=None, approver_user=None),
                    'VALIDATION_ERROR', 'an AMS voucher with no approving user is refused')
            # A till manager who is also an AMS user has one limit across both places (spec decision 2).
            sql(f"update public.employees set auth_user_id = '{USER_C}' where employee_id = '{MANAGER_3}';")
            ok(create(source='management', actor_employee=None, actor_user=USER_C, approver_employee=None, approver_user=USER_C, approver_name='Third Manager', limit=2),
               'a linked manager approves a second voucher in AMS after one at the till')
            refused(create(approver_employee=MANAGER_3, limit=2), 'DAILY_LIMIT',
                    'the same manager is then refused at the till: till and AMS approvals count together')
            # Two sessions for one approver at the limit make one voucher.
            race_a, race_b = fresh_key(), fresh_key()
            holder = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            holder.stdin.write(f"begin;\n{create_sql(key=race_a, approver_employee=MANAGER_5, limit=1)}\nselect pg_sleep(3);\ncommit;\n")
            holder.stdin.close()
            time.sleep(1.0)
            started = time.monotonic()
            refused_late = call_json(create_sql(key=race_b, approver_employee=MANAGER_5, limit=1))
            waited = time.monotonic() - started
            holder.wait(timeout=30)
            assert waited > 1.0, f'the second approval did not wait on the approver lock ({waited:.2f}s)'
            assert refused_late['success'] is False and refused_late['error_code'] == 'DAILY_LIMIT', refused_late
            check(f"select count(*) from public.vouchers where approved_by_employee_id = '{MANAGER_5}';", '1',
                  'two sessions for one approver at the limit make one voucher')

            # 6. Who may approve.
            for label, who in (('a staff till role', STAFF), ('a manager switched off', DISABLED), ('a former employee', FORMER),
                               ('a leaver past their last working day', LEAVER_PAST), ('an employee with no till row', NO_ACCESS_ROW),
                               ('an unknown employee', employee(99)), ('the supervisor who is signed in', CASHIER)):
                refused(create(approver_employee=who), 'NOT_MANAGER', f'{label} is refused as approver')
            refused(create(approver_employee=None), 'NOT_MANAGER', 'no approver from the till is refused')
            ok(create(approver_employee=LEAVER_TODAY), 'a leaver on their last working day is allowed')

            # 7. Types and customers.
            sql("update public.voucher_types set active = false where id = 'drinks-10';")
            refused(create(type_id='drinks-10'), 'TYPE_NOT_PRINTABLE', 'an inactive type is refused')
            refused(create(type_id='return-10'), 'TYPE_NOT_PRINTABLE', 'an emailed-only type is refused')
            sql("update public.voucher_types set slip_text = null where id = 'quiz-four';")
            refused(create(type_id='quiz-four'), 'TYPE_NOT_PRINTABLE', 'a type with no short line is refused')
            refused(create(type_id='nothing-here'), 'NOT_FOUND', 'an unknown type gives NOT_FOUND')
            refused(create(customer=employee(98)), 'NOT_FOUND', 'an unknown customer gives NOT_FOUND')
            refused(create(customer=None), 'NOT_FOUND', 'no customer gives NOT_FOUND')

            # 8. Expiry.
            refused(create(expiry=plus(-1)), 'VALIDATION_ERROR', 'an expiry of yesterday is refused')
            refused(create(expiry=plus(91)), 'VALIDATION_ERROR', 'an expiry 91 days ahead is refused')
            ok(create(expiry=today), 'an expiry of today is allowed')
            ok(create(expiry=plus(90)), 'an expiry 90 days ahead is allowed')

            # Other validation.
            refused(create(label='  ', event=None), 'VALIDATION_ERROR', 'no won-at words and no event is refused')
            refused(create(actor_name='  '), 'VALIDATION_ERROR', 'a blank actor name is refused')
            refused(create(source='cron'), 'VALIDATION_ERROR', 'a source other than foh or management is refused')
            refused(call_json(create_sql(key='  ')), 'VALIDATION_ERROR', 'a blank create key is refused')
            refused(call_json(create_sql(key=None)), 'VALIDATION_ERROR', 'a missing create key is refused')

            # 9 and 10. The batch and the voucher.
            made = create(type_id='roast-two', label=None, event=EVENT, approver_employee=LEAVER_TODAY)
            ok(made, 'a voucher is made with the event name as the won-at words')
            v = made['voucher']
            assert v['won_at_label'] == 'Quiz Night, 15 December 2026', v['won_at_label']
            assert v['status'] == 'issued' and v['terms_version'] == 'v2.1' and v['customer_id'] == CUSTOMER, v
            assert v['issued_by'] == CASHIER and v['issued_by_name'] == 'Cash Ier' and v['issued_by_user_id'] == USER, v
            assert v['approved_by_employee_id'] == LEAVER_TODAY and v['approved_by_name'] == 'Mana Ger', v
            assert v['expiry_date'] == plus(30) and v['event_id'] == EVENT, v
            month = sql("select to_char(now() at time zone 'Europe/London', 'YYMM');")
            assert v['voucher_number'].startswith(f'AN-{month}-') and len(v['voucher_number']) == 12, v['voucher_number']
            assert len(v['qr_code']) == 32 and v['qr_code'] == v['qr_code'].lower(), v['qr_code']
            print('PASS the voucher carries status, terms v2.1, who made it, the approver, the number, the QR code and the event words')
            check(f"select count(*) from public.voucher_events e, jsonb_object_keys(e.detail) k where e.voucher_id = '{v['id']}' "
                  "and k not in ('batch_id','voucher_number','slip','create_key','event_id','won_at_label','expiry_date','customer_id','approver_employee_id','approver_user_id');",
                  '0', 'events carry only ids, the key and dates: no customer name or phone')
            check(f"select detail ->> 'create_key' || '|' || (detail ->> 'slip') || '|' || (detail ->> 'approver_employee_id') from public.voucher_events "
                  f"where voucher_id = '{v['id']}' and action = 'issued';", f"{v['create_key']}|true|{LEAVER_TODAY}",
                  'the issued event records the key, slip and approver')
            check(f"select source || '|' || coalesce(actor_employee_id::text, '') from public.voucher_events where voucher_id = '{v['id']}' and action = 'issued';",
                  f'foh|{CASHIER}', 'the event source is foh and the actor is the cashier')
            another = create(type_id='roast-two', approver_employee=LEAVER_TODAY)['voucher']
            assert another['batch_id'] == v['batch_id'], 'the same type on the same day shares a batch'
            check(f"select slip::text || '|' || digital::text || '|' || pdf_status || '|' || terms_version || '|' || total_count || '|' || created_by_name "
                  f"from public.voucher_batches where id = '{v['batch_id']}';",
                  'true|false|ready|v2.1|2|Receipt printer slips', 'the day\'s slip batch is ready, slip, not digital, with its count kept true')
            check(f"select count(*) from public.vouchers where batch_id = '{v['batch_id']}';", '2', 'the batch count matches its vouchers')
            check(f"select (type_definitions -> 'roast-two' ->> 'slip_text') is not null from public.voucher_batches where id = '{v['batch_id']}';",
                  't', 'the batch holds the live type')
            refused_batch = run(f"update public.voucher_batches set digital = true where id = '{v['batch_id']}';")
            assert refused_batch.returncode and 'voucher_batches_slip_not_digital' in refused_batch.stderr, refused_batch.stderr
            print('PASS a slip batch cannot also be digital')
            # A type changed during the day starts a new batch, so a batch never describes a type it no longer matches.
            sql("update public.voucher_types set slip_text = 'Two standard Sunday roasts. Not on special menus.' where id = 'roast-two';")
            changed = create(type_id='roast-two', approver_employee=LEAVER_TODAY)['voucher']
            assert changed['batch_id'] != v['batch_id'], 'a changed type must not reuse the old batch'
            print('PASS a type changed during the day gets a new batch')
            check("select count(*) from public.voucher_batches where slip and total_count <> (select count(*) from public.vouchers where batch_id = voucher_batches.id);",
                  '0', 'every slip batch\'s total_count matches its vouchers')
            check("select count(*) from public.voucher_number_counters;", '1', 'numbers come from the month counter')
            check("select (last_seq = (select count(*) from public.vouchers))::text from public.voucher_number_counters;",
                  'true', 'the month counter matches the vouchers made')

            # 11. Grants and definition.
            signature = ('public.voucher_create_issued(text, uuid, uuid, text, date, date, text, uuid, uuid, text, uuid, uuid, text, text, integer)')
            check(f"select has_function_privilege('anon', '{signature}', 'EXECUTE');", 'f', 'anon cannot execute the function')
            check(f"select has_function_privilege('authenticated', '{signature}', 'EXECUTE');", 'f', 'authenticated cannot execute the function')
            check(f"select has_function_privilege('service_role', '{signature}', 'EXECUTE');", 't', 'service_role can execute the function')
            check(f"select count(*) from (select (aclexplode(proacl)).grantee from pg_proc where oid = '{signature}'::regprocedure) g where g.grantee = 0;",
                  '0', 'PUBLIC has no EXECUTE grant')
            check(f"select prosecdef::text || '|' || coalesce(array_to_string(proconfig, ','), '') from pg_proc where oid = '{signature}'::regprocedure;",
                  'true|search_path=public', 'the function is SECURITY DEFINER with search_path = public')
            for role in ('anon', 'authenticated'):
                check(f"select has_table_privilege('{role}', 'public.voucher_print_requests', 'SELECT,INSERT,UPDATE,DELETE');", 'f',
                      f'{role} has no access to voucher_print_requests')
            check("select has_table_privilege('service_role', 'public.voucher_print_requests', 'SELECT,INSERT,UPDATE,DELETE');", 't',
                  'service_role has full access to voucher_print_requests')
            check("select relrowsecurity::text || '|' || (select count(*) from pg_policies where tablename = 'voucher_print_requests') "
                  "from pg_class where relname = 'voucher_print_requests';", 'true|0', 'voucher_print_requests has RLS on and no policies')
            request = f"insert into public.voucher_print_requests (voucher_id, kind, asked_by_name{{extra}}) values ('{v['id']}', 'first', 'Test Person'{{value}});"
            sql(request.format(extra='', value=''))
            check("select state from public.voucher_print_requests;", 'waiting', 'a new print request waits')
            refuses(request.format(extra=', state', value=", 'lost'"), 'violates check constraint', 'a bad state is refused')
            refuses(request.format(extra=', reason', value=", repeat('x', 201)"), 'violates check constraint', 'a 201 character reason is refused')
            refuses(f"insert into public.voucher_print_requests (voucher_id, kind, asked_by_name) values ('{v['id']}', 'second', 'Test Person');",
                    'violates check constraint', 'a bad kind is refused')
            active = f"insert into public.voucher_print_requests (voucher_id, kind, asked_by_name) values ('{v['id']}', 'reprint', 'Test Person');"
            refuses(active, 'uq_voucher_print_requests_active', 'a second waiting request for one voucher is refused')
            sql(f"update public.voucher_print_requests set state = 'taken', taken_at = now() where voucher_id = '{v['id']}';")
            refuses(active, 'uq_voucher_print_requests_active', 'a second request is refused while the first is taken')
            sql(f"update public.voucher_print_requests set state = 'not_printed', finished_at = now() where voucher_id = '{v['id']}';")
            sql(active)
            sql(f"update public.voucher_print_requests set state = 'printed', finished_at = now() where voucher_id = '{v['id']}' and state = 'waiting';")
            sql(active)
            check(f"select count(*) from public.voucher_print_requests where voucher_id = '{v['id']}' and state in ('waiting', 'taken');",
                  '1', 'finished requests do not count: only one active row for the voucher')

            print('ALL PASS')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
