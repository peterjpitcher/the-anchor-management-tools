-- A reason given when a payment is marked by hand was only kept for "completed". Marking a
-- payment "no receipt required" or "can't find" with a reason (the agent endpoint does this)
-- changed the status and threw the reason away: completed_reason stayed empty and the history
-- row had no note. The reason is now kept for every status except pending, and the history row
-- carries it. Reopening a payment (pending) still clears it.
--
-- In mark_receipt_transaction only the two places that depended on the status changed. The
-- rest is the Release 6 definition: same signature, same invoker rights (the function was
-- never SECURITY DEFINER), same search_path, and the reason_required rule for
-- completed-without-file is unchanged.
-- The grants are restated: CREATE OR REPLACE keeps them, but the file says what they are.
--
-- Two other functions change a payment's status and would now leave a stale reason behind, so
-- they are replaced below (bodies exactly as in Release 6, one line added to each UPDATE):
-- complete_receipt_upload (a file arrives) and apply_receipt_invoice_match (a can't-find line
-- becomes no receipt required). The other status writers cannot meet a line holding a reason.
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

-- A file arrives on a payment. Only the completed_reason line in the UPDATE is new.
CREATE OR REPLACE FUNCTION public.complete_receipt_upload(
  p_transaction_id uuid,
  p_storage_path text,
  p_user_id uuid,
  p_user_email text,
  p_user_name text,
  p_file_name text,
  p_mime_type text,
  p_file_size_bytes bigint,
  p_content_hash text,
  p_duplicate text DEFAULT 'off'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_intent public.receipt_upload_intents%ROWTYPE;
  v_tx public.receipt_transactions%ROWTYPE;
  v_file public.receipt_files%ROWTYPE;
  v_now timestamptz := now();
  v_mode text := COALESCE(p_duplicate, 'off');
  v_others jsonb := '[]'::jsonb;
  v_other_count integer := 0;
BEGIN
  IF v_mode NOT IN ('off', 'check', 'confirmed') THEN
    RAISE EXCEPTION 'complete_receipt_upload: unknown duplicate mode %', v_mode;
  END IF;

  SELECT * INTO v_intent
  FROM public.receipt_upload_intents
  WHERE transaction_id = p_transaction_id
    AND storage_path = p_storage_path
    AND issued_to = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_issued');
  END IF;

  IF v_intent.completed_at IS NOT NULL THEN
    SELECT * INTO v_file FROM public.receipt_files WHERE id = v_intent.receipt_file_id;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'replayed', 'receipt', to_jsonb(v_file));
    END IF;
    -- The upload was completed and its file has since been removed. Nothing to attach.
    RETURN jsonb_build_object('outcome', 'already_completed');
  END IF;

  IF v_mode <> 'off' THEN
    IF p_content_hash IS NULL OR btrim(p_content_hash) = '' THEN
      RETURN jsonb_build_object('outcome', 'unreadable');
    END IF;

    -- Two people attaching the same file to two payments at once are taken one at a time, so
    -- the second is told about the first.
    PERFORM pg_advisory_xact_lock(hashtextextended('receipt_file_hash:' || p_content_hash, 0));

    SELECT count(*), COALESCE(jsonb_agg(entry ORDER BY entry->>'transaction_date' DESC) FILTER (WHERE rn <= 10), '[]'::jsonb)
    INTO v_other_count, v_others
    FROM (
      SELECT
        jsonb_build_object(
          'transaction_id', t.id,
          'transaction_date', t.transaction_date,
          'details', t.details,
          'amount', COALESCE(t.amount_out, t.amount_in),
          'file_name', min(f.file_name)
        ) AS entry,
        row_number() OVER (ORDER BY t.transaction_date DESC, t.id) AS rn
      FROM public.receipt_files f
      JOIN public.receipt_transactions t ON t.id = f.transaction_id
      WHERE f.content_hash = p_content_hash
        AND f.source = 'upload'
        AND f.transaction_id <> p_transaction_id
      GROUP BY t.id, t.transaction_date, t.details, t.amount_out, t.amount_in
    ) others;

    IF v_other_count > 0 AND v_mode = 'check' THEN
      RETURN jsonb_build_object('outcome', 'duplicate', 'count', v_other_count, 'payments', v_others);
    END IF;
  END IF;

  SELECT * INTO v_tx
  FROM public.receipt_transactions
  WHERE id = p_transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'transaction_not_found');
  END IF;

  INSERT INTO public.receipt_files (
    transaction_id, storage_path, file_name, mime_type, file_size_bytes,
    content_hash, hash_verified_at, uploaded_by, source
  ) VALUES (
    p_transaction_id, p_storage_path, p_file_name, NULLIF(btrim(COALESCE(p_mime_type, '')), ''),
    p_file_size_bytes::integer,
    p_content_hash, CASE WHEN p_content_hash IS NULL THEN NULL ELSE v_now END, p_user_id, 'upload'
  )
  RETURNING * INTO v_file;

  UPDATE public.receipt_transactions
  SET status = 'completed',
      receipt_required = false,
      marked_by = p_user_id,
      marked_by_email = p_user_email,
      marked_by_name = p_user_name,
      marked_at = v_now,
      marked_method = 'receipt_upload',
      rule_applied_id = NULL,
      -- A line completed without a file keeps its reason when a file arrives. A reason given for
      -- any other status (no receipt required, can't find) no longer applies once there is a file.
      completed_reason = CASE WHEN v_tx.status = 'completed' THEN completed_reason ELSE NULL END
  WHERE id = p_transaction_id;

  INSERT INTO public.receipt_transaction_logs (
    transaction_id, previous_status, new_status, action_type, note, performed_by, rule_id, performed_at
  ) VALUES (
    p_transaction_id, v_tx.status, 'completed', 'receipt_upload',
    format('Receipt uploaded (%s)', p_file_name)
      || CASE
           WHEN v_other_count > 0 THEN format('. The same file is on %s other transaction%s: confirmed', v_other_count, CASE WHEN v_other_count = 1 THEN '' ELSE 's' END)
           ELSE ''
         END,
    p_user_id, NULL, v_now
  );

  UPDATE public.receipt_upload_intents
  SET completed_at = v_now,
      receipt_file_id = v_file.id
  WHERE id = v_intent.id;

  RETURN jsonb_build_object(
    'outcome', 'completed',
    'receipt', to_jsonb(v_file),
    'previous_status', v_tx.status::text,
    'shared_with', v_other_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.complete_receipt_upload(uuid, text, uuid, text, text, text, text, bigint, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_receipt_upload(uuid, text, uuid, text, text, text, text, bigint, text, text) TO service_role;

-- An invoice payment moves a pending or can't-find payment to no receipt required. Only the
-- completed_reason line in the UPDATE is new.
CREATE OR REPLACE FUNCTION public.apply_receipt_invoice_match(
  p_transaction_id uuid,
  p_invoice_id uuid,
  p_invoice_number text,
  p_invoice_payment_id uuid,
  p_match_status text,
  p_amount_match boolean,
  p_matched_amount numeric,
  p_invoice_total numeric,
  p_invoice_paid_before numeric,
  p_payload jsonb,
  p_allow_status_change boolean,
  p_vendor_id uuid,
  p_vendor_name text,
  p_initiated_by uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_tx public.receipt_transactions%ROWTYPE;
  v_now timestamptz := now();
  v_vendor_name text := NULLIF(btrim(COALESCE(p_vendor_name, '')), '');
  v_status_updated boolean := false;
  v_vendor_updated boolean := false;
  v_lock date := public.receipts_locked_before();
  v_locked boolean := false;
BEGIN
  IF p_invoice_number IS NULL OR btrim(p_invoice_number) = '' THEN
    RAISE EXCEPTION 'apply_receipt_invoice_match: invoice number is required';
  END IF;

  SELECT * INTO v_tx
  FROM public.receipt_transactions
  WHERE id = p_transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'transaction_not_found');
  END IF;

  v_locked := v_lock IS NOT NULL AND v_tx.transaction_date <= v_lock;

  INSERT INTO public.receipt_invoice_matches AS m (
    receipt_transaction_id, invoice_id, invoice_payment_id, invoice_number, match_status,
    amount_match, transaction_date, matched_amount, invoice_total_amount,
    invoice_paid_amount_before, matched_at, payload
  ) VALUES (
    p_transaction_id, p_invoice_id, p_invoice_payment_id, p_invoice_number, p_match_status,
    COALESCE(p_amount_match, false), v_tx.transaction_date, p_matched_amount, p_invoice_total,
    p_invoice_paid_before, v_now, COALESCE(p_payload, '{}'::jsonb)
  )
  ON CONFLICT (receipt_transaction_id, invoice_number) DO UPDATE
  SET invoice_id = EXCLUDED.invoice_id,
      invoice_payment_id = COALESCE(EXCLUDED.invoice_payment_id, m.invoice_payment_id),
      match_status = CASE
        WHEN m.invoice_payment_id IS NOT NULL AND EXCLUDED.match_status = 'already_paid' THEN m.match_status
        ELSE EXCLUDED.match_status
      END,
      amount_match = EXCLUDED.amount_match,
      transaction_date = EXCLUDED.transaction_date,
      matched_amount = EXCLUDED.matched_amount,
      invoice_total_amount = EXCLUDED.invoice_total_amount,
      invoice_paid_amount_before = EXCLUDED.invoice_paid_amount_before,
      matched_at = EXCLUDED.matched_at,
      payload = EXCLUDED.payload;

  v_status_updated :=
    NOT v_locked
    AND COALESCE(p_allow_status_change, false)
    AND v_tx.status IN ('pending', 'cant_find')
    AND NOT (v_tx.status = 'pending' AND v_tx.marked_method IS NOT DISTINCT FROM 'manual');

  v_vendor_updated :=
    NOT v_locked
    AND v_vendor_name IS NOT NULL
    AND (v_tx.vendor_source IS NULL OR v_tx.vendor_source IN ('ai', 'rule', 'invoice'))
    AND (
      v_tx.vendor_name IS DISTINCT FROM v_vendor_name
      OR v_tx.vendor_id IS DISTINCT FROM p_vendor_id
      OR v_tx.vendor_source IS DISTINCT FROM 'invoice'
    );

  IF v_status_updated OR v_vendor_updated THEN
    UPDATE public.receipt_transactions
    SET status = CASE WHEN v_status_updated THEN 'no_receipt_required'::public.receipt_transaction_status ELSE status END,
        receipt_required = CASE WHEN v_status_updated THEN false ELSE receipt_required END,
        marked_by = CASE WHEN v_status_updated THEN NULL ELSE marked_by END,
        marked_by_email = CASE WHEN v_status_updated THEN NULL ELSE marked_by_email END,
        marked_by_name = CASE WHEN v_status_updated THEN NULL ELSE marked_by_name END,
        marked_at = CASE WHEN v_status_updated THEN v_now ELSE marked_at END,
        marked_method = CASE WHEN v_status_updated THEN 'invoice_reconciliation' ELSE marked_method END,
        auto_completed_reason = CASE
          WHEN v_status_updated THEN 'invoice_payment:' || p_invoice_number
          ELSE auto_completed_reason
        END,
        -- A reason typed for the old status (for example can't find) does not describe the new one.
        completed_reason = CASE WHEN v_status_updated THEN NULL ELSE completed_reason END,
        vendor_name = CASE WHEN v_vendor_updated THEN v_vendor_name ELSE vendor_name END,
        vendor_id = CASE WHEN v_vendor_updated THEN p_vendor_id ELSE vendor_id END,
        vendor_source = CASE WHEN v_vendor_updated THEN 'invoice' ELSE vendor_source END,
        vendor_rule_id = CASE WHEN v_vendor_updated THEN NULL ELSE vendor_rule_id END,
        vendor_updated_at = CASE WHEN v_vendor_updated THEN v_now ELSE vendor_updated_at END
    WHERE id = p_transaction_id;
  END IF;

  IF v_status_updated THEN
    INSERT INTO public.receipt_transaction_logs (
      transaction_id, previous_status, new_status, action_type, note, performed_by, rule_id, performed_at
    ) VALUES (
      p_transaction_id, v_tx.status, 'no_receipt_required', 'invoice_reconciliation',
      format('Matched invoice payment %s', p_invoice_number), p_initiated_by, NULL, v_now
    );
  END IF;

  IF v_vendor_updated THEN
    INSERT INTO public.receipt_transaction_logs (
      transaction_id, previous_status, new_status, action_type, note, performed_by, rule_id, performed_at
    ) VALUES (
      p_transaction_id,
      v_tx.status,
      CASE WHEN v_status_updated THEN 'no_receipt_required'::public.receipt_transaction_status ELSE v_tx.status END,
      'invoice_classification',
      format('Vendor updated from invoice %s: %s', p_invoice_number, v_vendor_name), p_initiated_by, NULL, v_now
    );
  END IF;

  RETURN jsonb_build_object(
    'outcome', 'applied',
    'status_updated', v_status_updated,
    'vendor_updated', v_vendor_updated,
    'locked', v_locked,
    'previous_status', v_tx.status::text
  );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_receipt_invoice_match(uuid, uuid, text, uuid, text, boolean, numeric, numeric, numeric, jsonb, boolean, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_receipt_invoice_match(uuid, uuid, text, uuid, text, boolean, numeric, numeric, numeric, jsonb, boolean, uuid, text, uuid) TO service_role;
