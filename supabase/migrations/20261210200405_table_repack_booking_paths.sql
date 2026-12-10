-- Table repack, step 2 of 2: use the planner. Part B of tasks/spec-2026-12-10-table-repack.md (owner decision,
-- 10 December 2026). Needs 20261210193000_table_repack_planner.sql first. Ships OFF: with the setting
-- table_repack_enabled false, plan_table_repack answers NULL and both functions behave exactly as before.
--
-- create_table_booking_core_v06. Where the allocator finds no table for an indoor booking, ask
-- plan_table_repack. If there is a plan, its table set is the booking's table set. The moves are written
-- after every check that can still refuse the booking and just before the booking row, inside their own
-- sub-transaction: a move that fails (a table taken in the meantime, a booking seated or pinned in the
-- meantime, a trigger refusing a row) undoes all of them and the booking answers no_table, as before. The
-- audit rows (operation_type system_table_move, one per moved booking) are written once the new booking's id
-- exists. The result carries the moves as repacked_moves, only when there were any. Moved bookings keep their
-- start and end, are not pinned, and no guest is messaged: guests are never told table names.
--
-- check_table_availability_v06. A slot with no table is left open when plan_table_repack finds a plan.
--
-- table_booking_settings_keys. 'holds' gains table_repack_enabled so the Settings page can show and save it.
--
-- The three functions are patched in place, as 20261110195056_christmas_online_26 did: the live definition
-- is read with pg_get_functiondef, each old passage is replaced, and the result is executed, so SECURITY
-- DEFINER and search_path come from production itself. Each old passage must appear exactly once, and a second
-- run is a no-op. Definitions checked against production on 10 December 2026, md5(pg_get_functiondef):
--   create_table_booking_core_v06   1c2c635f3c2a742f04592818a21d8f03
--   check_table_availability_v06    a324a23907f63ccfb35546d488e2cdb2
-- table_booking_settings_keys is guarded by its passage alone (its live md5 was not available).
--
-- Rollback: tasks/table-repack/rollback.sql. Harness: scripts/testing/table-repack-postgres.py.

BEGIN;

DO $guard$
DECLARE
  v_row record;
  v_def text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                 WHERE n.nspname = 'public' AND p.proname = 'plan_table_repack') THEN
    RAISE EXCEPTION 'plan_table_repack is absent: apply 20261210193000_table_repack_planner.sql first.';
  END IF;

  FOR v_row IN
    SELECT * FROM (VALUES
      ('create_table_booking_core_v06', '1c2c635f3c2a742f04592818a21d8f03'),
      ('check_table_availability_v06', 'a324a23907f63ccfb35546d488e2cdb2')
    ) AS e(name, expected)
  LOOP
    SELECT pg_get_functiondef(p.oid) INTO v_def
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = v_row.name;
    IF v_def IS NULL THEN
      RAISE EXCEPTION 'table_repack: % is absent', v_row.name;
    END IF;
    -- Already patched: the passage check below leaves it alone.
    CONTINUE WHEN position('plan_table_repack' IN v_def) > 0;
    IF md5(v_def) <> v_row.expected THEN
      RAISE EXCEPTION USING
        MESSAGE = format('%s has changed since this migration was written.', v_row.name),
        DETAIL  = format('Expected %s, found %s.', v_row.expected, md5(v_def)),
        HINT    = 'Re-derive this migration from the current live definition before applying it.';
    END IF;
  END LOOP;
END;
$guard$;

DO $patch$
DECLARE
  v_target record;
  v_oid oid;
  v_count integer;
  v_def text;
  v_old_hits integer;
  v_new_hits integer;
  v_old_in_new integer;
  v_new_in_old integer;
BEGIN
  FOR v_target IN
    SELECT * FROM (VALUES
      (1, 'create_table_booking_core_v06',
$old$  v_deposit_refund_policy text;
BEGIN
$old$,
$new$  v_deposit_refund_policy text;
  -- Making room (table_repack_enabled): the plan that seats this booking by moving others, if any.
  v_repack jsonb;
  v_move jsonb;
  v_move_to uuid[];
BEGIN
$new$),
      (2, 'create_table_booking_core_v06',
$old$    IF v_selected_table_ids IS NULL OR cardinality(v_selected_table_ids) = 0 THEN
      RETURN jsonb_build_object('state', 'blocked', 'reason', 'no_table');
    END IF;
$old$,
$new$    IF v_selected_table_ids IS NULL OR cardinality(v_selected_table_ids) = 0 THEN
      -- No table as things stand. With table_repack_enabled on, plan_table_repack may find a set of
      -- moves of other bookings that leaves room (owner decision, 10 December 2026). It writes nothing:
      -- the moves are applied further down, once nothing can refuse this booking any more.
      v_repack := public.plan_table_repack(
        v_booking_start, v_occupancy_end, p_party_size, v_purpose,
        COALESCE(p_high_chair_count, 0), COALESCE(p_requires_accessible_table, false),
        COALESCE(p_channel, 'online'), p_overrides, v_now);

      IF v_repack IS NULL THEN
        RETURN jsonb_build_object('state', 'blocked', 'reason', 'no_table');
      END IF;

      v_selected_table_ids := ARRAY(
        SELECT x.value::uuid FROM jsonb_array_elements_text(v_repack -> 'table_ids') WITH ORDINALITY AS x(value, n) ORDER BY x.n);
      v_selected_table_names := ARRAY(
        SELECT x.value FROM jsonb_array_elements_text(v_repack -> 'table_names') WITH ORDINALITY AS x(value, n) ORDER BY x.n);
    END IF;
$new$),
      (3, 'create_table_booking_core_v06',
$old$  v_deposit_amount := ROUND(COALESCE((v_deposit ->> 'amount')::numeric, 0), 2);
$old$,
$new$  v_deposit_amount := ROUND(COALESCE((v_deposit ->> 'amount')::numeric, 0), 2);

  -- Making room: write the planned moves now. Every check that can still refuse this booking has
  -- passed, so a refusal never leaves a move behind. They run in their own sub-transaction: if any
  -- move cannot be made (a booking changed, seated or pinned since the plan was made, a table taken, a
  -- trigger refusing a row) none of them is kept and the booking answers no_table, as it did before.
  -- Same writes as move_table_booking_assignments_v05, which is not called: that is the staff move, and
  -- a staff move pins the booking. A system move never pins.
  IF v_repack IS NOT NULL THEN
    BEGIN
      FOR v_move IN
        SELECT m.value FROM jsonb_array_elements(v_repack -> 'moves') WITH ORDINALITY AS m(value, n) ORDER BY m.n
      LOOP
        -- Lock the booking and check it is still as planned.
        PERFORM 1
          FROM public.table_bookings tb
         WHERE tb.id = (v_move ->> 'booking_id')::uuid
           AND tb.table_pinned = false
           AND tb.seated_at IS NULL
           AND public.is_booking_live(tb.status, tb.left_at, tb.hold_expires_at, tb.payment_status, v_now)
           AND (SELECT array_agg(a.table_id ORDER BY a.table_id)
                  FROM public.booking_table_assignments a
                 WHERE a.table_booking_id = tb.id)
               = ARRAY(SELECT x.value::uuid FROM jsonb_array_elements_text(v_move -> 'from_table_ids') AS x(value) ORDER BY x.value::uuid)
           FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'table_repack_stale_plan' USING ERRCODE = '23P01';
        END IF;

        v_move_to := ARRAY(SELECT x.value::uuid FROM jsonb_array_elements_text(v_move -> 'to_table_ids') AS x(value));

        DELETE FROM public.booking_table_assignments
         WHERE table_booking_id = (v_move ->> 'booking_id')::uuid
           AND NOT (table_id = ANY (v_move_to));

        INSERT INTO public.booking_table_assignments (
          table_booking_id, table_id, start_datetime, end_datetime, created_at
        )
        SELECT (v_move ->> 'booking_id')::uuid, target.table_id,
               (v_move ->> 'start')::timestamptz, (v_move ->> 'end')::timestamptz, v_now
          FROM unnest(v_move_to) AS target(table_id)
         WHERE NOT EXISTS (
                 SELECT 1 FROM public.booking_table_assignments a
                  WHERE a.table_booking_id = (v_move ->> 'booking_id')::uuid
                    AND a.table_id = target.table_id);
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'create_table_booking_core_v06: repack moves failed (% %), booking refused as no_table', SQLSTATE, SQLERRM;
      RETURN jsonb_build_object('state', 'blocked', 'reason', 'no_table');
    END;
  END IF;
$new$),
      (4, 'create_table_booking_core_v06',
$old$  -- Audit any override actually used, with the actor the trusted route supplied.
$old$,
$new$  -- One audit row per booking moved to make room, on the moved booking, naming the booking that
  -- needed the room. No guest is told: guests are never given table names.
  IF v_repack IS NOT NULL THEN
    INSERT INTO public.audit_logs
      (user_id, operation_type, resource_type, resource_id, operation_status, old_values, new_values, additional_info)
    SELECT NULL, 'system_table_move', 'table_booking', m.value ->> 'booking_id', 'success',
           jsonb_build_object('table_ids', m.value -> 'from_table_ids', 'table_names', m.value -> 'from_table_names'),
           jsonb_build_object('table_ids', m.value -> 'to_table_ids', 'table_names', m.value -> 'to_table_names'),
           jsonb_build_object('made_room_for_booking_id', v_table_booking_id,
                              'start', m.value -> 'start', 'end', m.value -> 'end',
                              'requested_by', p_actor_id, 'channel', p_channel)
      FROM jsonb_array_elements(v_repack -> 'moves') AS m(value);
  END IF;

  -- Audit any override actually used, with the actor the trusted route supplied.
$new$),
      (5, 'create_table_booking_core_v06',
$old$    'booking_period_requires_preorder',
      CASE WHEN v_period_accepted THEN v_period.requires_preorder ELSE NULL END
  );
END;$old$,
$new$    'booking_period_requires_preorder',
      CASE WHEN v_period_accepted THEN v_period.requires_preorder ELSE NULL END
  ) || CASE
    -- Only when other bookings were moved to make room, so a booking that needed none answers as before.
    WHEN v_repack IS NOT NULL THEN jsonb_build_object('repacked_moves', v_repack -> 'moves')
    ELSE '{}'::jsonb
  END;
END;$new$),
      (6, 'check_table_availability_v06',
$old$        WHERE c.rank = 1
      ) THEN
        v_reason := 'no_table';
      END IF;
$old$,
$new$        WHERE c.rank = 1
      ) THEN
        -- No table as things stand: the slot stays open when moving other bookings would make room, as
        -- create_table_booking_core_v06 would (table_repack_enabled; NULL when off).
        IF public.plan_table_repack(
             v_start, v_end, p_party_size, p_purpose,
             COALESCE(p_high_chair_count, 0), COALESCE(p_requires_accessible_table, false),
             COALESCE(p_channel, 'online'), v_overrides, v_now) IS NULL THEN
          v_reason := 'no_table';
        END IF;
      END IF;
$new$),
      (7, 'table_booking_settings_keys',
$old$    WHEN 'holds' THEN ARRAY['hold_release_lead_hours','table_holds_enabled']
$old$,
$new$    WHEN 'holds' THEN ARRAY['hold_release_lead_hours','table_holds_enabled','table_repack_enabled']
$new$)
    ) AS t(step, proname, old_text, new_text)
    ORDER BY step
  LOOP
    SELECT count(*), min(p.oid) INTO v_count, v_oid
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = v_target.proname;

    IF v_count <> 1 THEN
      RAISE EXCEPTION 'table_repack: expected one %, found %', v_target.proname, v_count;
    END IF;

    v_def := pg_get_functiondef(v_oid);
    v_old_hits := (length(v_def) - length(replace(v_def, v_target.old_text, ''))) / length(v_target.old_text);
    v_new_hits := (length(v_def) - length(replace(v_def, v_target.new_text, ''))) / length(v_target.new_text);
    -- A replacement may keep its old passage inside it (or the other way round), so the counts
    -- expected before and after are worked out from the two texts themselves.
    v_old_in_new := (length(v_target.new_text) - length(replace(v_target.new_text, v_target.old_text, '')))
      / length(v_target.old_text);
    v_new_in_old := (length(v_target.old_text) - length(replace(v_target.old_text, v_target.new_text, '')))
      / length(v_target.new_text);

    IF v_new_hits = 1 AND v_old_hits = v_old_in_new THEN
      RAISE NOTICE 'table_repack: % step % already applied, skipped', v_target.proname, v_target.step;
      CONTINUE;
    END IF;

    IF v_old_hits <> 1 OR v_new_hits <> v_new_in_old THEN
      RAISE EXCEPTION 'table_repack: % step % found % old and % new passages, expected 1 and %',
        v_target.proname, v_target.step, v_old_hits, v_new_hits, v_new_in_old;
    END IF;

    EXECUTE replace(v_def, v_target.old_text, v_target.new_text);
    RAISE NOTICE 'table_repack: % step % patched', v_target.proname, v_target.step;
  END LOOP;
END
$patch$;

REVOKE ALL ON FUNCTION public.create_table_booking_core_v06(
  uuid, date, time without time zone, integer, text, text, boolean, text, boolean, boolean,
  boolean, integer, boolean, boolean, text, boolean, integer,
  public.table_allocation_overrides, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_table_booking_core_v06(
  uuid, date, time without time zone, integer, text, text, boolean, text, boolean, boolean,
  boolean, integer, boolean, boolean, text, boolean, integer,
  public.table_allocation_overrides, uuid, uuid, boolean) TO service_role;

REVOKE ALL ON FUNCTION public.check_table_availability_v06(
  date, integer, text, boolean, boolean, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_table_availability_v06(
  date, integer, text, boolean, boolean, integer, text) TO service_role;

REVOKE ALL ON FUNCTION public.table_booking_settings_keys(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.table_booking_settings_keys(text) TO service_role;

-- Every patched function keeps SECURITY DEFINER and its search_path exactly as production holds them,
-- and stays callable by service_role only.
DO $check$
DECLARE
  v_row record;
BEGIN
  FOR v_row IN
    SELECT e.name, e.definer, p.prosecdef, p.proconfig, p.oid
      FROM (VALUES
        ('create_table_booking_core_v06', true),
        ('check_table_availability_v06', true),
        ('table_booking_settings_keys', false)
      ) AS e(name, definer)
      JOIN pg_proc p ON p.proname = e.name
      JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
  LOOP
    IF v_row.prosecdef IS DISTINCT FROM v_row.definer
       OR (v_row.definer AND v_row.proconfig IS DISTINCT FROM ARRAY['search_path=public']) THEN
      RAISE EXCEPTION 'table_repack: % lost its security settings (definer %, config %)', v_row.name, v_row.prosecdef, v_row.proconfig;
    END IF;
    IF has_function_privilege('anon', v_row.oid, 'EXECUTE') OR has_function_privilege('authenticated', v_row.oid, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_row.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'table_repack: % is not service_role only', v_row.name;
    END IF;
  END LOOP;
END;
$check$;

COMMIT;
