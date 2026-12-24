#!/usr/bin/env python3
"""Prove that saving a dish keeps each ingredient row's measure, in an isolated socket-only PostgreSQL.

The two dish write functions are loaded first as 20260801000900 left them, which shows the fault: a
save clears measure_ml. Then 20261224110000 runs, twice, and the same saves keep it. Tables are
fixtures holding the columns the functions write; the costing refresh is a stub.

Run with: LC_ALL=C python3 scripts/testing/dish-save-measure-postgres.py
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('PG_BIN', '/opt/homebrew/bin'))
BEFORE = ROOT / 'supabase/migrations/20260801000900_menu_dish_new_product_window.sql'
MIGRATION = ROOT / 'supabase/migrations/20261224110000_dish_save_keeps_measure.sql'
DISH = '00000000-0000-0000-0000-000000000001'
SPIRIT = '00000000-0000-0000-0000-0000000000a1'
MIXER = '00000000-0000-0000-0000-0000000000a2'

SETUP = f"""
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TYPE menu_unit AS ENUM ('each', 'portion', 'millilitre');
CREATE TABLE menu_dishes(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, description text,
 selling_price numeric, target_gp_pct numeric, calories integer, is_active boolean, is_sunday_lunch boolean,
 image_url text, notes text, new_from date, new_until date, updated_at timestamptz);
CREATE TABLE menu_dish_ingredients(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), dish_id uuid, ingredient_id uuid,
 quantity numeric, unit menu_unit, yield_pct numeric, wastage_pct numeric, cost_override numeric, notes text,
 option_group text, inclusion_type text, upgrade_price numeric, measure_ml numeric(8,1), UNIQUE (dish_id, ingredient_id));
CREATE TABLE menu_dish_recipes(dish_id uuid, recipe_id uuid, quantity numeric, yield_pct numeric, wastage_pct numeric,
 cost_override numeric, notes text, option_group text, inclusion_type text, upgrade_price numeric);
CREATE TABLE menu_dish_menu_assignments(dish_id uuid, menu_id uuid, category_id uuid, sort_order integer,
 is_special boolean, is_default_side boolean, available_from date, available_until date);
CREATE FUNCTION menu_refresh_dish_calculations(uuid) RETURNS void LANGUAGE sql AS '';
INSERT INTO menu_dishes(id, name) VALUES ('{DISH}', 'Made-up Spirit (25ml)');
"""


def row(ingredient, measure):
    extra = '' if measure is None else f', "measure_ml": {measure}'
    return f'{{"ingredient_id": "{ingredient}", "quantity": 1, "unit": "portion", "yield_pct": 100, "wastage_pct": 0{extra}}}'


SAVED = f"[{row(SPIRIT, 25)}, {row(MIXER, 'null')}]"
DATA = '{"name": "Made-up Spirit (25ml)", "selling_price": 4, "target_gp_pct": 70}'
UPDATE = f"SELECT count(update_dish_transaction('{DISH}', '{DATA}', '{SAVED}'));"
MEASURES = "SELECT string_agg(coalesce(measure_ml::text, 'none'), ',' ORDER BY ingredient_id) FROM menu_dish_ingredients WHERE dish_id = "


def main():
    with tempfile.TemporaryDirectory(prefix='dish-measure-') as temp:
        cluster = Path(temp) / 'data'
        subprocess.run([str(PG / 'initdb'), '-D', str(cluster), '-A', 'trust', '-U', 'postgres'], check=True, capture_output=True)
        subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-l', str(Path(temp) / 'log'), '-w', '-o',
                        f"-k {temp} -c listen_addresses=''", 'start'], check=True, capture_output=True)

        def sql(text):
            return subprocess.run([str(PG / 'psql'), '-h', temp, '-U', 'postgres', '-d', 'postgres', '-XqAt', '-v', 'ON_ERROR_STOP=1'],
                                  input=text, check=True, capture_output=True, text=True).stdout.strip()

        def check(text, expected, label):
            got = sql(text)
            assert got == expected, f'{label}: wanted {expected}, got {got}'
            print('PASS', label)

        try:
            sql(SETUP)
            old = re.findall(r'CREATE OR REPLACE FUNCTION public\.\w+_dish_transaction\(.*?\$function\$;', BEFORE.read_text(), re.S)
            assert len(old) == 2
            sql('\n'.join(old))
            seed = f"INSERT INTO menu_dish_ingredients(dish_id, ingredient_id, quantity, unit, measure_ml) VALUES ('{DISH}', '{SPIRIT}', 1, 'portion', 25);"
            sql(seed)
            check(f"{MEASURES}'{DISH}';", '25.0', 'the drink starts with its measure')
            sql(UPDATE)
            check(f"{MEASURES}'{DISH}';", 'none,none', 'before the fix, a save clears the measure')

            sql(MIGRATION.read_text())
            sql(MIGRATION.read_text())
            sql(UPDATE)
            check(f"{MEASURES}'{DISH}';", '25.0,none', 'after the fix, a save keeps the measure and leaves a blank one blank')
            sql(UPDATE)
            check(f"{MEASURES}'{DISH}';", '25.0,none', 'saving again keeps it too')
            sql(f"SELECT update_dish_transaction('{DISH}', '{DATA}', '[{row(SPIRIT, 50)}]');")
            check(f"{MEASURES}'{DISH}';", '50.0', 'a changed measure is saved')
            sql(f"SELECT update_dish_transaction('{DISH}', '{DATA}', '[{row(SPIRIT, None)}]');")
            check(f"{MEASURES}'{DISH}';", 'none', 'a measure cleared on the form is cleared')
            created = sql(f"SELECT create_dish_transaction('{DATA}', '{SAVED}')->>'id';")
            check(f"{MEASURES}'{created}';", '25.0,none', 'a new drink keeps its measure')

            for name, args, staff in (('create', 'jsonb, jsonb, jsonb, jsonb', 't'), ('update', 'uuid, jsonb, jsonb, jsonb, jsonb', 'f')):
                fn = f'public.{name}_dish_transaction({args})'
                check(f"SELECT has_function_privilege('anon', '{fn}', 'EXECUTE'), has_function_privilege('authenticated', '{fn}', 'EXECUTE'), has_function_privilege('service_role', '{fn}', 'EXECUTE');",
                      f'f|{staff}|t', f'{name} keeps its grants')
                check(f"SELECT prosecdef, proconfig::text FROM pg_proc WHERE oid = '{fn}'::regprocedure;",
                      't|{"search_path=public, pg_catalog"}', f'{name} stays SECURITY DEFINER with its search_path')
            print('ALL PASS')
        finally:
            subprocess.run([str(PG / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


if __name__ == '__main__':
    main()
