-- A reason given when a payment is marked by hand was only kept for "completed". Marking a
-- payment "no receipt required" or "can't find" with a reason (the agent endpoint does this)
-- changed the status and threw the reason away: completed_reason stayed empty and the history
-- row had no note. The reason is now kept for every status except pending, and the history row
-- carries it. Reopening a payment (pending) still clears it.
--
-- Only the two places that depended on the status changed. Everything else is the Release 6
-- definition: same signature, same invoker rights (the function was never SECURITY DEFINER),
-- same search_path, and the reason_required rule for completed-without-file is unchanged.
-- The grants are restated: CREATE OR REPLACE keeps them, but the file says what they are.
CREATE OR REPLACE FUNCTION public.mark_receipt_transaction(
  p_transaction_id uuid,
  p_status text,
  p_reason text,
  p_user_id uuid,
  p_user_email text,
  p_user_name text
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_tx public.receipt_transactions%ROWTYPE;
  v_updated public.receipt_transactions%ROWTYPE;
  v_now timestamptz := now();
  v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_has_file boolean;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('pending', 'completed', 'auto_completed', 'no_receipt_required', 'cant_find') THEN
    RETURN jsonb_build_object('outcome', 'invalid_status');
  END IF;

  SELECT * INTO v_tx FROM public.receipt_transactions WHERE id = p_transaction_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  SELECT EXISTS (SELECT 1 FROM public.receipt_files WHERE transaction_id = p_transaction_id) INTO v_has_file;

  IF p_status = 'completed' AND NOT v_has_file AND v_reason IS NULL THEN
    RETURN jsonb_build_object('outcome', 'reason_required');
  END IF;

  UPDATE public.receipt_transactions
  SET status = p_status::public.receipt_transaction_status,
      receipt_required = (p_status = 'pending'),
      marked_by = p_user_id,
      marked_by_email = p_user_email,
      marked_by_name = p_user_name,
      marked_at = v_now,
      marked_method = 'manual',
      rule_applied_id = NULL,
      -- A reason is kept for every status except pending, which clears it.
      completed_reason = CASE WHEN p_status = 'pending' THEN NULL ELSE left(v_reason, 500) END
  WHERE id = p_transaction_id
  RETURNING * INTO v_updated;

  INSERT INTO public.receipt_transaction_logs (
    transaction_id, previous_status, new_status, action_type, note, performed_by, rule_id, performed_at
  ) VALUES (
    p_transaction_id, v_tx.status, v_updated.status, 'manual_update',
    CASE
      WHEN p_status = 'completed' AND NOT v_has_file THEN 'Completed without a receipt: ' || left(v_reason, 500)
      WHEN p_status = 'completed' AND v_reason IS NOT NULL THEN 'Completed: ' || left(v_reason, 500)
      WHEN p_status = 'no_receipt_required' AND v_reason IS NOT NULL THEN 'No receipt required: ' || left(v_reason, 500)
      WHEN p_status = 'cant_find' AND v_reason IS NOT NULL THEN 'Can''t find: ' || left(v_reason, 500)
      ELSE NULL
    END,
    p_user_id, NULL, v_now
  );

  RETURN jsonb_build_object(
    'outcome', 'updated',
    'previous_status', v_tx.status::text,
    'transaction', to_jsonb(v_updated)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.mark_receipt_transaction(uuid, text, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_receipt_transaction(uuid, text, text, uuid, text, text) TO service_role;
