-- Saving a dish keeps each ingredient row's measure (Peter, 24 December 2026).
--
-- menu_dish_ingredients.measure_ml (20260523000000) was never added to the two dish
-- write functions. The Dishes screen sends it, but update_dish_transaction deletes the
-- rows and writes them again without it, so saving any drink cleared its measure, and
-- create_dish_transaction dropped the measure of a new one.
--
-- The only change to either function is the measure_ml column. No table and no row changes.

CREATE OR REPLACE FUNCTION public.create_dish_transaction(
  p_dish_data jsonb,
  p_ingredients jsonb DEFAULT '[]'::jsonb,
  p_recipes jsonb DEFAULT '[]'::jsonb,
  p_assignments jsonb DEFAULT '[]'::jsonb
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_dish_id UUID;
  v_dish_record JSONB;
BEGIN
  -- 1. Insert Dish
  INSERT INTO menu_dishes (
    name,
    description,
    selling_price,
    target_gp_pct,
    calories,
    is_active,
    is_sunday_lunch,
    image_url,
    notes,
    new_from,
    new_until
  ) VALUES (
    p_dish_data->>'name',
    p_dish_data->>'description',
    (p_dish_data->>'selling_price')::DECIMAL,
    (p_dish_data->>'target_gp_pct')::DECIMAL,
    (p_dish_data->>'calories')::INTEGER,
    COALESCE((p_dish_data->>'is_active')::BOOLEAN, true),
    COALESCE((p_dish_data->>'is_sunday_lunch')::BOOLEAN, false),
    p_dish_data->>'image_url',
    p_dish_data->>'notes',
    NULLIF(p_dish_data->>'new_from', '')::DATE,
    NULLIF(p_dish_data->>'new_until', '')::DATE
  )
  RETURNING id INTO v_dish_id;

  -- 2. Insert Dish Ingredients
  IF jsonb_array_length(p_ingredients) > 0 THEN
    INSERT INTO menu_dish_ingredients (
      dish_id,
      ingredient_id,
      quantity,
      unit,
      yield_pct,
      wastage_pct,
      cost_override,
      notes,
      option_group,
      inclusion_type,
      upgrade_price,
      measure_ml
    )
    SELECT
      v_dish_id,
      (item->>'ingredient_id')::UUID,
      (item->>'quantity')::DECIMAL,
      (item->>'unit')::menu_unit,
      (item->>'yield_pct')::DECIMAL,
      (item->>'wastage_pct')::DECIMAL,
      (item->>'cost_override')::DECIMAL,
      item->>'notes',
      NULLIF(TRIM(item->>'option_group'), ''),
      COALESCE(NULLIF(TRIM(item->>'inclusion_type'), ''), 'included'),
      NULLIF(item->>'upgrade_price', '')::NUMERIC,
      NULLIF(item->>'measure_ml', '')::NUMERIC
    FROM jsonb_array_elements(p_ingredients) AS item;
  END IF;

  -- 3. Insert Dish Recipes
  IF jsonb_array_length(p_recipes) > 0 THEN
    INSERT INTO menu_dish_recipes (
      dish_id,
      recipe_id,
      quantity,
      yield_pct,
      wastage_pct,
      cost_override,
      notes,
      option_group,
      inclusion_type,
      upgrade_price
    )
    SELECT
      v_dish_id,
      (item->>'recipe_id')::UUID,
      (item->>'quantity')::DECIMAL,
      (item->>'yield_pct')::DECIMAL,
      (item->>'wastage_pct')::DECIMAL,
      (item->>'cost_override')::DECIMAL,
      item->>'notes',
      NULLIF(TRIM(item->>'option_group'), ''),
      COALESCE(NULLIF(TRIM(item->>'inclusion_type'), ''), 'included'),
      NULLIF(item->>'upgrade_price', '')::NUMERIC
    FROM jsonb_array_elements(p_recipes) AS item;
  END IF;

  -- 4. Insert Assignments
  IF jsonb_array_length(p_assignments) > 0 THEN
    INSERT INTO menu_dish_menu_assignments (
      dish_id,
      menu_id,
      category_id,
      sort_order,
      is_special,
      is_default_side,
      available_from,
      available_until
    )
    SELECT
      v_dish_id,
      (item->>'menu_id')::UUID,
      (item->>'category_id')::UUID,
      COALESCE((item->>'sort_order')::INTEGER, 0),
      COALESCE((item->>'is_special')::BOOLEAN, false),
      COALESCE((item->>'is_default_side')::BOOLEAN, false),
      NULLIF(item->>'available_from', '')::DATE,
      NULLIF(item->>'available_until', '')::DATE
    FROM jsonb_array_elements(p_assignments) AS item;
  END IF;

  -- 5. Refresh calculated fields
  PERFORM menu_refresh_dish_calculations(v_dish_id);

  -- 6. Return the new dish row as JSONB
  SELECT to_jsonb(d) INTO v_dish_record
  FROM menu_dishes d
  WHERE d.id = v_dish_id;

  RETURN v_dish_record;

EXCEPTION WHEN OTHERS THEN
  RAISE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_dish_transaction(
  p_dish_id uuid,
  p_dish_data jsonb,
  p_ingredients jsonb DEFAULT '[]'::jsonb,
  p_recipes jsonb DEFAULT '[]'::jsonb,
  p_assignments jsonb DEFAULT '[]'::jsonb
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_dish_record JSONB;
BEGIN
  UPDATE menu_dishes SET
    name            = p_dish_data->>'name',
    description     = p_dish_data->>'description',
    selling_price   = (p_dish_data->>'selling_price')::DECIMAL,
    target_gp_pct   = (p_dish_data->>'target_gp_pct')::DECIMAL,
    calories        = NULLIF(p_dish_data->>'calories', '')::INTEGER,
    is_active       = COALESCE((p_dish_data->>'is_active')::BOOLEAN, true),
    is_sunday_lunch = COALESCE((p_dish_data->>'is_sunday_lunch')::BOOLEAN, false),
    image_url       = NULLIF(p_dish_data->>'image_url', ''),
    notes           = NULLIF(p_dish_data->>'notes', ''),
    new_from        = NULLIF(p_dish_data->>'new_from', '')::DATE,
    new_until       = NULLIF(p_dish_data->>'new_until', '')::DATE,
    updated_at      = now()
  WHERE id = p_dish_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dish not found: %', p_dish_id;
  END IF;

  DELETE FROM menu_dish_ingredients WHERE dish_id = p_dish_id;

  IF jsonb_array_length(p_ingredients) > 0 THEN
    INSERT INTO menu_dish_ingredients (
      dish_id, ingredient_id, quantity, unit,
      yield_pct, wastage_pct, cost_override, notes, option_group,
      inclusion_type, upgrade_price, measure_ml
    )
    SELECT
      p_dish_id,
      (item->>'ingredient_id')::UUID,
      (item->>'quantity')::DECIMAL,
      (item->>'unit')::menu_unit,
      NULLIF(item->>'yield_pct', '')::DECIMAL,
      NULLIF(item->>'wastage_pct', '')::DECIMAL,
      NULLIF(item->>'cost_override', '')::DECIMAL,
      NULLIF(item->>'notes', ''),
      NULLIF(TRIM(item->>'option_group'), ''),
      COALESCE(NULLIF(TRIM(item->>'inclusion_type'), ''), 'included'),
      NULLIF(item->>'upgrade_price', '')::NUMERIC,
      NULLIF(item->>'measure_ml', '')::NUMERIC
    FROM jsonb_array_elements(p_ingredients) AS item;
  END IF;

  DELETE FROM menu_dish_recipes WHERE dish_id = p_dish_id;

  IF jsonb_array_length(p_recipes) > 0 THEN
    INSERT INTO menu_dish_recipes (
      dish_id, recipe_id, quantity,
      yield_pct, wastage_pct, cost_override, notes, option_group,
      inclusion_type, upgrade_price
    )
    SELECT
      p_dish_id,
      (item->>'recipe_id')::UUID,
      (item->>'quantity')::DECIMAL,
      NULLIF(item->>'yield_pct', '')::DECIMAL,
      NULLIF(item->>'wastage_pct', '')::DECIMAL,
      NULLIF(item->>'cost_override', '')::DECIMAL,
      NULLIF(item->>'notes', ''),
      NULLIF(TRIM(item->>'option_group'), ''),
      COALESCE(NULLIF(TRIM(item->>'inclusion_type'), ''), 'included'),
      NULLIF(item->>'upgrade_price', '')::NUMERIC
    FROM jsonb_array_elements(p_recipes) AS item;
  END IF;

  DELETE FROM menu_dish_menu_assignments WHERE dish_id = p_dish_id;

  IF jsonb_array_length(p_assignments) > 0 THEN
    INSERT INTO menu_dish_menu_assignments (
      dish_id, menu_id, category_id, sort_order,
      is_special, is_default_side, available_from, available_until
    )
    SELECT
      p_dish_id,
      (item->>'menu_id')::UUID,
      (item->>'category_id')::UUID,
      COALESCE((item->>'sort_order')::INTEGER, 0),
      COALESCE((item->>'is_special')::BOOLEAN, false),
      COALESCE((item->>'is_default_side')::BOOLEAN, false),
      NULLIF(item->>'available_from', '')::DATE,
      NULLIF(item->>'available_until', '')::DATE
    FROM jsonb_array_elements(p_assignments) AS item;
  END IF;

  PERFORM menu_refresh_dish_calculations(p_dish_id);

  SELECT to_jsonb(d) INTO v_dish_record
  FROM menu_dishes d WHERE d.id = p_dish_id;

  RETURN v_dish_record;
EXCEPTION WHEN OTHERS THEN
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_dish_transaction(jsonb, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_dish_transaction(jsonb, jsonb, jsonb, jsonb) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.update_dish_transaction(uuid, jsonb, jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_dish_transaction(uuid, jsonb, jsonb, jsonb, jsonb) TO service_role;
