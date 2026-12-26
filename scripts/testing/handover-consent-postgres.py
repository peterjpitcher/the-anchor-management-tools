#!/usr/bin/env python3
"""Run the two hand-over migrations in isolated socket-only PostgreSQL.

20261222150000_handover_consent_events.sql and
20261222150100_handover_private_hire_invoice_numbers.sql, against cut-down copies of the tables
they touch. It proves that stops and lifted stops are recorded, that the new app's events apply
latest first, once, without opting anyone in or coming back, and that a private hire invoice takes
the number it is given.

Run with: LC_ALL=C python3 scripts/testing/handover-consent-postgres.py
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
MIGRATIONS = [
    ROOT / 'supabase/migrations/20261222150000_handover_consent_events.sql',
    ROOT / 'supabase/migrations/20261222150100_handover_private_hire_invoice_numbers.sql',
]

STUBS = """
create role anon; create role authenticated; create role service_role bypassrls;
create table public.customers (
  id serial primary key, mobile_e164 text, email text,
  sms_status text, sms_opt_in boolean, whatsapp_status text, whatsapp_opt_in boolean,
  marketing_sms_opt_in boolean not null default false, marketing_whatsapp_opt_in boolean not null default false,
  marketing_email_opt_in boolean not null default false,
  marketing_sms_opted_out_at timestamptz, marketing_whatsapp_opted_out_at timestamptz,
  marketing_email_opted_out_at timestamptz, sms_opted_out_at timestamptz, whatsapp_opted_out_at timestamptz
);
create table public.email_suppressions (
  email text primary key, reason text not null, updated_at timestamptz not null default now()
);
create table public.invoices (id uuid primary key default gen_random_uuid(), invoice_number text not null unique);
create function public.create_private_booking_invoice_atomic(
  uuid, date, date, text, text, jsonb, jsonb, uuid) returns jsonb language plpgsql as $$
declare v public.invoices;
begin
  -- This app's own next number, which an earlier invoice may already hold.
  insert into public.invoices (invoice_number) values ('OLD-1') returning * into v;
  return jsonb_build_object('created', true, 'invoice', to_jsonb(v));
end $$;
create function public.issue_private_booking_charge_batch(uuid, uuid, integer, uuid) returns jsonb
language sql as $$ select jsonb_build_object('created', false, 'invoice', jsonb_build_object('invoice_number', 'KEPT')) $$;
"""

PHONE = '+447700900001'


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='handover-pg-') as folder:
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

        def sql(value: str) -> str:
            result = subprocess.run(command, input=value, text=True, capture_output=True)
            if result.returncode:
                raise RuntimeError(result.stderr)
            return result.stdout.strip()

        def check(value: str, expected: str, label: str) -> None:
            got = sql(value)
            if got != expected:
                raise AssertionError(f'{label}: expected {expected!r}, got {got!r}')
            print(f'PASS {label}')

        def apply(origin: str, channel: str, address: str, scope: str, kind: str, when: str) -> str:
            return (f"select public.handover_apply_consent_event('{origin}', '{channel}', '{address}', "
                    f"'{scope}', '{kind}', {when}, null);")

        here = "select coalesce(string_agg(channel || ':' || scope || ':' || kind, ',' order by seq), '') from public.handover_consent_events where origin = 'here';"
        person = "select coalesce(sms_status, '-') || ' ' || coalesce(sms_opt_in::text, '-') || ' ' || marketing_sms_opt_in::text from public.customers where id = 1;"

        try:
            sql(STUBS)
            for migration in MIGRATIONS:
                sql(migration.read_text())

            sql(f"insert into public.customers (mobile_e164, email, sms_status, sms_opt_in) values ('{PHONE}', 'Guest@Example.com', 'active', true);")
            sql("insert into public.customers (mobile_e164, sms_status) values ('+447700900002', 'sms_deactivated');")
            check(here, '', 'a new or walk-in record is not a stop')

            sql("update public.customers set sms_status = 'opted_out', sms_opt_in = false, marketing_sms_opted_out_at = now() where id = 1;")
            check(here, 'sms:all:stop,sms:marketing:stop', 'a STOP here is recorded')
            sql("insert into public.email_suppressions values ('guest@example.com', 'bounce'); delete from public.email_suppressions;")
            check(here, 'sms:all:stop,sms:marketing:stop,email:all:stop,email:all:lifted', 'a bounce and its lifting are recorded')

            check(apply('n1', 'sms', PHONE, 'all', 'lifted', "now() - interval '1 day'"), 'older', 'an older lift does not undo a later stop')
            check(person, 'opted_out false false', 'the stop holds')
            check(apply('n2', 'sms', PHONE, 'all', 'lifted', "now() + interval '1 second'"), 'applied', 'a later lift removes the stop')
            check(person, 'active false false', 'a lift opts nobody in')
            check(apply('n2', 'sms', PHONE, 'all', 'lifted', "now() + interval '1 second'"), 'duplicate', 'the same event twice does nothing')
            check(apply('n3', 'sms', PHONE, 'all', 'stop', "now() + interval '2 seconds'"), 'applied', 'a stop from the new app applies')
            check(person, 'opted_out false false', 'the number is stopped')
            check(here, 'sms:all:stop,sms:marketing:stop,email:all:stop,email:all:lifted', 'applied events are not sent back')

            check(apply('n4', 'sms', '+447700900002', 'all', 'lifted', 'now()'), 'applied', 'a lift for a deactivated number is taken')
            check("select sms_status from public.customers where id = 2;", 'sms_deactivated', 'a deactivated number stays deactivated')

            check(apply('n5', 'email', 'guest@example.com', 'all', 'stop', 'now()'), 'applied', 'an email stop applies')
            check("select reason from public.email_suppressions;", 'manual', 'the address is blocked')

            sql("update public.customers set whatsapp_status = 'opted_out' where id = 1;")
            check("select count(*) from public.handover_consent_events where channel = 'whatsapp';", '1', 'a WhatsApp stop is recorded')

            sql("insert into public.invoices (invoice_number) values ('OLD-1');")
            check("select string_agg(origin, ',') from public.handover_consent_events_after(0, clock_timestamp(), 2);",
                  'here,here', 'the feed reads only what happened here, a page at a time')
            sql("grant usage on schema public to authenticated, service_role; "
                "grant select, insert, update on public.customers, public.invoices to authenticated; "
                "grant select, insert, delete on public.email_suppressions to authenticated; "
                "grant usage on all sequences in schema public to authenticated;")
            before = int(sql("select count(*) from public.handover_consent_events;"))
            sql("set role authenticated; update public.customers set marketing_email_opted_out_at = now() where id = 1; "
                "insert into public.email_suppressions values ('staff@example.com', 'manual');")
            check("select count(*) from public.handover_consent_events;", str(before + 2), 'stops made by staff are recorded')
            sql("set role authenticated; insert into public.invoices (invoice_number) values ('STAFF-1');")
            check("select count(*) from public.invoices where invoice_number = 'STAFF-1';", '1', 'staff invoices are untouched')
            check("set role service_role; select public.handover_apply_consent_event('n9', 'sms', '+447700900009', 'all', 'stop', now(), null);",
                  'applied', 'the app can apply an event')
            check("set role service_role; select count(*) > 0 from public.handover_consent_events_after(0, clock_timestamp(), 5);",
                  't', 'the app can read the feed')
            sql("set role service_role; select public.handover_create_private_booking_invoice('INV-SR1', gen_random_uuid(), current_date, current_date, 'r', 'held_separately', '[]', '{}', gen_random_uuid()); "
                "select public.handover_issue_private_booking_charge_batch('INV-SR2', gen_random_uuid(), gen_random_uuid(), 1, gen_random_uuid());")
            check("select count(*) from public.invoices where invoice_number = 'INV-SR1';", '1', 'the app can raise a numbered invoice')
            sql("delete from public.invoices where invoice_number in ('STAFF-1', 'INV-SR1');")
            check("select (public.handover_create_private_booking_invoice('INV-NEW1', gen_random_uuid(), current_date, current_date, 'r', 'held_separately', '[]', '{}', gen_random_uuid())->'invoice'->>'invoice_number');",
                  'INV-NEW1', 'a new invoice takes the number it is given')
            check("select string_agg(invoice_number, ',' order by invoice_number) from public.invoices;", 'INV-NEW1,OLD-1',
                  'the given number is stored even when the local next number is taken')
            sql("insert into public.invoices (invoice_number) values ('PLAIN-1');")
            check("select count(*) from public.invoices where invoice_number = 'PLAIN-1';", '1', 'any other invoice keeps its own number')
            check("select (public.handover_issue_private_booking_charge_batch('INV-NEW2', gen_random_uuid(), gen_random_uuid(), 1, gen_random_uuid())->'invoice'->>'invoice_number');",
                  'KEPT', 'an invoice already issued keeps its number')
            check("select has_function_privilege('anon', 'public.handover_apply_consent_event(text,text,text,text,text,timestamptz,text)', 'execute')::text "
                  "|| has_table_privilege('authenticated', 'public.handover_consent_events', 'select')::text;",
                  'falsefalse', 'no browser role can reach them')
            print('ALL PASS')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
