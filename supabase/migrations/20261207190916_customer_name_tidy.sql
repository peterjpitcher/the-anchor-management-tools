-- Customer names are tidied in one place, whichever route writes them (owner, 7 December 2026).
--
-- Customers are created by the website, the till, parking, vouchers, imports and several SQL
-- functions; most of those never passed through the app's own name tidy-up, so names arrived in
-- capitals, in lower case and with stray spaces. This trigger is the single rule.
--
-- The rule, applied to first_name and last_name separately:
--   1. Trim, and collapse runs of white space to one space.
--   2. A value that is all lower case becomes first-letter capitals ("nicola" to "Nicola").
--   3. A value that is all capitals with more than two letters does the same ("LOVEDEEP" to
--      "Lovedeep"). Two letters or fewer stay as typed: JR, BA, DW and CK are real customers.
--   4. Anything in mixed case is left alone (McManus, MacDonald, LaRosa, Walk-in, Erased).
--   5. A placeholder record (is_placeholder, the made-up customer behind an anonymous walk-in)
--      is trimmed only. Its name is a label such as "Walk" + "in for 2", not a person's name.
--
-- Known limit: a name typed all in capitals loses any inner capital (MCDONALD to Mcdonald).
--
-- The logic sits inside the trigger function and uses built-ins only, so no role needs a new
-- EXECUTE grant and no customer insert can fail for want of one. It is not SECURITY DEFINER.
-- The fixed names the app and merge_customers_apply write (Erased Customer, Deleted Customer,
-- Merged Customer, Guest, Walk-in, Unknown) are all mixed case and pass through unchanged.

CREATE FUNCTION public.customers_tidy_name() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_value text;
BEGIN
  IF NEW.first_name IS NOT NULL THEN
    v_value := pg_catalog.regexp_replace(pg_catalog.btrim(NEW.first_name, E' \t\n\r'), '\s+', ' ', 'g');
    IF NEW.is_placeholder THEN
      NULL;
    ELSIF v_value <> pg_catalog.upper(v_value) AND v_value = pg_catalog.lower(v_value) THEN
      v_value := pg_catalog.initcap(v_value);
    ELSIF v_value <> pg_catalog.lower(v_value) AND v_value = pg_catalog.upper(v_value)
      AND pg_catalog.length(pg_catalog.regexp_replace(v_value, '[^[:alpha:]]', '', 'g')) > 2 THEN
      v_value := pg_catalog.initcap(v_value);
    END IF;
    NEW.first_name := v_value;
  END IF;

  IF NEW.last_name IS NOT NULL THEN
    v_value := pg_catalog.regexp_replace(pg_catalog.btrim(NEW.last_name, E' \t\n\r'), '\s+', ' ', 'g');
    IF NEW.is_placeholder THEN
      NULL;
    ELSIF v_value <> pg_catalog.upper(v_value) AND v_value = pg_catalog.lower(v_value) THEN
      v_value := pg_catalog.initcap(v_value);
    ELSIF v_value <> pg_catalog.lower(v_value) AND v_value = pg_catalog.upper(v_value)
      AND pg_catalog.length(pg_catalog.regexp_replace(v_value, '[^[:alpha:]]', '', 'g')) > 2 THEN
      v_value := pg_catalog.initcap(v_value);
    END IF;
    NEW.last_name := v_value;
  END IF;

  RETURN NEW;
END
$$;

COMMENT ON FUNCTION public.customers_tidy_name() IS
  'Trims customer names and puts an all-capitals or all-lower-case name into first-letter capitals. Mixed case and two-letter values are left as typed.';

CREATE TRIGGER customers_tidy_name
  BEFORE INSERT OR UPDATE OF first_name, last_name ON public.customers
  FOR EACH ROW EXECUTE FUNCTION public.customers_tidy_name();

-- A trigger function is never called directly, and firing a trigger does not check EXECUTE, so
-- nobody needs a grant on it. The harness proves a role with no grant can still insert a customer.
REVOKE ALL ON FUNCTION public.customers_tidy_name() FROM PUBLIC, anon, authenticated;
