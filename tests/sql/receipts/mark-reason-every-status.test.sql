-- A reason given when a payment is marked by hand is kept for every status except pending, and
-- the history row carries it. Run after 20261215130000_receipts_keep_reason_for_every_status.sql.
\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  v_user uuid := '00000000-0000-0000-0000-0000000000c7';
  v_batch uuid;
  v_tx uuid;
  v_with_file uuid;
  v_result jsonb;
  v_row public.receipt_transactions%ROWTYPE;
  v_note text;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  INSERT INTO public.receipt_batches (original_filename, source_hash) VALUES ('mre.csv', 'mre-batch') RETURNING id INTO v_batch;
  INSERT INTO public.receipt_transactions (batch_id, transaction_date, details, amount_out, dedupe_hash, notes)
  VALUES (v_batch, DATE '2026-12-01', 'AMAZON 1P CARD CHECK', 0.01, 'mre-1', 'A note that must survive') RETURNING id INTO v_tx;
  INSERT INTO public.receipt_transactions (batch_id, transaction_date, details, amount_out, dedupe_hash)
  VALUES (v_batch, DATE '2026-12-02', 'HAS FILE', 10, 'mre-2') RETURNING id INTO v_with_file;
  INSERT INTO public.receipt_files (transaction_id, storage_path, file_name) VALUES (v_with_file, '2026/mre_file', 'm.pdf');

  -- no_receipt_required: the reason is stored, trimmed, and written on the history row.
  v_result := public.mark_receipt_transaction(v_tx, 'no_receipt_required', '  Card check, no receipt issued  ', v_user, 'u@example.com', 'User');
  ASSERT v_result->>'outcome' = 'updated', format('no_receipt_required: %s', v_result);
  SELECT * INTO v_row FROM public.receipt_transactions WHERE id = v_tx;
  ASSERT v_row.status = 'no_receipt_required' AND v_row.completed_reason = 'Card check, no receipt issued', 'the reason is stored';
  ASSERT v_row.notes = 'A note that must survive', 'the note is not touched';
  ASSERT v_row.marked_method = 'manual', 'marked by hand';
  SELECT note INTO v_note FROM public.receipt_transaction_logs WHERE transaction_id = v_tx AND new_status = 'no_receipt_required' AND action_type = 'manual_update';
  ASSERT v_note = 'No receipt required: Card check, no receipt issued', format('log note: %s', v_note);

  -- Back to pending clears the reason; the log note is empty.
  v_result := public.mark_receipt_transaction(v_tx, 'pending', 'ignored', v_user, 'u@example.com', 'User');
  SELECT * INTO v_row FROM public.receipt_transactions WHERE id = v_tx;
  ASSERT v_row.status = 'pending' AND v_row.completed_reason IS NULL AND v_row.receipt_required, 'pending clears the reason';
  ASSERT (SELECT note FROM public.receipt_transaction_logs WHERE transaction_id = v_tx AND new_status = 'pending') IS NULL, 'pending logs no note';

  -- cant_find: stored and logged with a plain apostrophe.
  v_result := public.mark_receipt_transaction(v_tx, 'cant_find', 'Supplier closed', v_user, 'u@example.com', 'User');
  ASSERT (SELECT completed_reason FROM public.receipt_transactions WHERE id = v_tx) = 'Supplier closed', 'cant_find keeps the reason';
  ASSERT (SELECT note FROM public.receipt_transaction_logs WHERE transaction_id = v_tx AND new_status = 'cant_find') = 'Can''t find: Supplier closed', 'cant_find note';

  -- No reason given: nothing stored, no note.
  v_result := public.mark_receipt_transaction(v_tx, 'no_receipt_required', '   ', v_user, 'u@example.com', 'User');
  ASSERT v_result->>'outcome' = 'updated', 'no reason is fine outside completed';
  ASSERT (SELECT completed_reason IS NULL FROM public.receipt_transactions WHERE id = v_tx), 'a blank reason stores nothing';
  -- (The earlier no_receipt_required row has a note; this one must not.)
  ASSERT EXISTS (SELECT 1 FROM public.receipt_transaction_logs WHERE transaction_id = v_tx AND new_status = 'no_receipt_required' AND note IS NULL), 'and logs no note'; 

  -- completed: unchanged. A reason is required without a file, and noted either way.
  v_result := public.mark_receipt_transaction(v_tx, 'completed', NULL, v_user, 'u@example.com', 'User');
  ASSERT v_result->>'outcome' = 'reason_required', 'completed with no file and no reason is refused';
  v_result := public.mark_receipt_transaction(v_tx, 'completed', 'Paid in cash', v_user, 'u@example.com', 'User');
  ASSERT (SELECT note FROM public.receipt_transaction_logs WHERE transaction_id = v_tx AND new_status = 'completed') = 'Completed without a receipt: Paid in cash', 'completed without file note';
  v_result := public.mark_receipt_transaction(v_with_file, 'completed', 'Extra detail', v_user, 'u@example.com', 'User');
  ASSERT (SELECT note FROM public.receipt_transaction_logs WHERE transaction_id = v_with_file) = 'Completed: Extra detail', 'completed with file note';
  v_result := public.mark_receipt_transaction(v_with_file, 'completed', NULL, v_user, 'u@example.com', 'User');
  ASSERT (SELECT completed_reason IS NULL FROM public.receipt_transactions WHERE id = v_with_file), 'completed with a file needs no reason';

  -- A long reason is cut at 500 for the new statuses too.
  v_result := public.mark_receipt_transaction(v_tx, 'no_receipt_required', repeat('x', 700), v_user, 'u@example.com', 'User');
  ASSERT (SELECT char_length(completed_reason) FROM public.receipt_transactions WHERE id = v_tx) = 500, 'cut at 500';

  -- Grants are as before: service_role only.
  ASSERT NOT has_function_privilege('anon', 'public.mark_receipt_transaction(uuid, text, text, uuid, text, text)'::regprocedure, 'EXECUTE'), 'not anon';
  ASSERT NOT has_function_privilege('authenticated', 'public.mark_receipt_transaction(uuid, text, text, uuid, text, text)'::regprocedure, 'EXECUTE'), 'not authenticated';
  ASSERT has_function_privilege('service_role', 'public.mark_receipt_transaction(uuid, text, text, uuid, text, text)'::regprocedure, 'EXECUTE'), 'service_role can';
  ASSERT (SELECT proconfig IS NOT NULL FROM pg_proc WHERE oid = 'public.mark_receipt_transaction(uuid, text, text, uuid, text, text)'::regprocedure), 'search_path is pinned';
END $$;

ROLLBACK;

\echo 'RECEIPTS MARK REASON EVERY STATUS TESTS PASSED'
