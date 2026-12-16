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

-- ---------------------------------------------------------------------------
-- The other functions that change status do not leave a stale reason behind
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_user uuid := '00000000-0000-0000-0000-0000000000c8';
  v_batch uuid;
  v_tx uuid;
  v_cf uuid;
  v_nofile uuid;
  v_inv_vendor uuid;
  v_invoice uuid;
  v_vendor uuid;
  v_file uuid;
  v_result jsonb;
  v_row public.receipt_transactions%ROWTYPE;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  INSERT INTO public.receipt_batches (original_filename, source_hash) VALUES ('mre2.csv', 'mre-batch-2') RETURNING id INTO v_batch;
  INSERT INTO public.receipt_transactions (batch_id, transaction_date, details, amount_out, dedupe_hash)
  VALUES (v_batch, DATE '2026-12-03', 'SKIPPED THEN FILED', 5, 'mre-3') RETURNING id INTO v_tx;
  INSERT INTO public.receipt_transactions (batch_id, transaction_date, details, amount_in, dedupe_hash)
  VALUES (v_batch, DATE '2026-12-04', 'CANT FIND THEN INVOICE', 100, 'mre-4') RETURNING id INTO v_cf;
  INSERT INTO public.receipt_transactions (batch_id, transaction_date, details, amount_out, dedupe_hash)
  VALUES (v_batch, DATE '2026-12-05', 'COMPLETED WITH A REASON', 7, 'mre-5') RETURNING id INTO v_nofile;

  -- no_receipt_required with a reason, then a file arrives: completed, reason cleared.
  PERFORM public.mark_receipt_transaction(v_tx, 'no_receipt_required', 'Card check', v_user, 'u@example.com', 'User');
  ASSERT (SELECT completed_reason FROM public.receipt_transactions WHERE id = v_tx) = 'Card check', 'reason stored first';
  INSERT INTO public.receipt_upload_intents (transaction_id, storage_path, issued_to) VALUES (v_tx, '2026/mre_up', v_user);
  v_result := public.complete_receipt_upload(v_tx, '2026/mre_up', v_user, 'u@example.com', 'User', 'r.pdf', 'application/pdf', 100, 'mre-hash', 'off');
  ASSERT v_result->>'outcome' = 'completed', format('upload: %s', v_result);
  SELECT * INTO v_row FROM public.receipt_transactions WHERE id = v_tx;
  ASSERT v_row.status = 'completed' AND v_row.completed_reason IS NULL, 'a file clears a reason given for another status';

  -- Deleting that file reverts the line to pending, because it holds no reason.
  SELECT id INTO v_file FROM public.receipt_files WHERE transaction_id = v_tx;
  v_result := public.delete_receipt_file(v_file, v_user);
  ASSERT v_result->>'new_status' = 'pending', format('delete: %s', v_result);
  ASSERT (SELECT status FROM public.receipt_transactions WHERE id = v_tx) = 'pending', 'back to pending';

  -- A completed-without-file line keeps its reason when a file arrives.
  PERFORM public.mark_receipt_transaction(v_nofile, 'completed', 'Paid in cash', v_user, 'u@example.com', 'User');
  INSERT INTO public.receipt_upload_intents (transaction_id, storage_path, issued_to) VALUES (v_nofile, '2026/mre_up2', v_user);
  v_result := public.complete_receipt_upload(v_nofile, '2026/mre_up2', v_user, 'u@example.com', 'User', 'r2.pdf', 'application/pdf', 100, 'mre-hash-2', 'off');
  ASSERT v_result->>'outcome' = 'completed', format('upload 2: %s', v_result);
  SELECT * INTO v_row FROM public.receipt_transactions WHERE id = v_nofile;
  ASSERT v_row.status = 'completed' AND v_row.completed_reason = 'Paid in cash', 'a completed line keeps its reason';

  -- cant_find with a reason, then an invoice payment moves it: the old reason is cleared.
  INSERT INTO public.invoice_vendors (name) VALUES ('Reason Client Ltd') RETURNING id INTO v_inv_vendor;
  INSERT INTO public.invoices (invoice_number, vendor_id, total_amount) VALUES ('INV-MRE1', v_inv_vendor, 100) RETURNING id INTO v_invoice;
  INSERT INTO public.receipt_vendors (canonical_name, vendor_key) VALUES ('Reason Client Ltd', 'reason client ltd') RETURNING id INTO v_vendor;
  PERFORM public.mark_receipt_transaction(v_cf, 'cant_find', 'Looked everywhere', v_user, 'u@example.com', 'User');
  ASSERT (SELECT completed_reason FROM public.receipt_transactions WHERE id = v_cf) = 'Looked everywhere', 'cant_find reason stored first';
  v_result := public.apply_receipt_invoice_match(v_cf, v_invoice, 'INV-MRE1', NULL, 'vendor_amount_matched', true, 100, 100, 0, '{}'::jsonb, true, v_vendor, 'Reason Client Ltd', v_user);
  ASSERT (v_result->>'status_updated')::boolean, format('match: %s', v_result);
  SELECT * INTO v_row FROM public.receipt_transactions WHERE id = v_cf;
  ASSERT v_row.status = 'no_receipt_required' AND v_row.completed_reason IS NULL, 'the can''t-find reason does not carry over';

  -- A match that does not change the status leaves a reason alone.
  PERFORM public.mark_receipt_transaction(v_cf, 'no_receipt_required', 'Reason that stays', v_user, 'u@example.com', 'User');
  v_result := public.apply_receipt_invoice_match(v_cf, v_invoice, 'INV-MRE1', NULL, 'vendor_amount_matched', true, 100, 100, 0, '{}'::jsonb, true, v_vendor, 'Reason Client Ltd', v_user);
  ASSERT NOT (v_result->>'status_updated')::boolean, 'no status change for a no_receipt_required line';
  ASSERT (SELECT completed_reason FROM public.receipt_transactions WHERE id = v_cf) = 'Reason that stays', 'the reason is left alone';

  -- Grants are unchanged for all three functions.
  ASSERT NOT has_function_privilege('anon', 'public.complete_receipt_upload(uuid, text, uuid, text, text, text, text, bigint, text, text)'::regprocedure, 'EXECUTE'), 'upload: not anon';
  ASSERT NOT has_function_privilege('authenticated', 'public.complete_receipt_upload(uuid, text, uuid, text, text, text, text, bigint, text, text)'::regprocedure, 'EXECUTE'), 'upload: not authenticated';
  ASSERT has_function_privilege('service_role', 'public.complete_receipt_upload(uuid, text, uuid, text, text, text, text, bigint, text, text)'::regprocedure, 'EXECUTE'), 'upload: service_role';
  ASSERT NOT has_function_privilege('anon', 'public.apply_receipt_invoice_match(uuid, uuid, text, uuid, text, boolean, numeric, numeric, numeric, jsonb, boolean, uuid, text, uuid)'::regprocedure, 'EXECUTE'), 'match: not anon';
  ASSERT NOT has_function_privilege('authenticated', 'public.apply_receipt_invoice_match(uuid, uuid, text, uuid, text, boolean, numeric, numeric, numeric, jsonb, boolean, uuid, text, uuid)'::regprocedure, 'EXECUTE'), 'match: not authenticated';
  ASSERT has_function_privilege('service_role', 'public.apply_receipt_invoice_match(uuid, uuid, text, uuid, text, boolean, numeric, numeric, numeric, jsonb, boolean, uuid, text, uuid)'::regprocedure, 'EXECUTE'), 'match: service_role';
  ASSERT (SELECT prosecdef AND proconfig IS NOT NULL FROM pg_proc WHERE oid = 'public.complete_receipt_upload(uuid, text, uuid, text, text, text, text, bigint, text, text)'::regprocedure), 'upload: still security definer with a pinned search_path';
  ASSERT (SELECT prosecdef AND proconfig IS NOT NULL FROM pg_proc WHERE oid = 'public.apply_receipt_invoice_match(uuid, uuid, text, uuid, text, boolean, numeric, numeric, numeric, jsonb, boolean, uuid, text, uuid)'::regprocedure), 'match: still security definer with a pinned search_path';
END $$;


ROLLBACK;

\echo 'RECEIPTS MARK REASON EVERY STATUS TESTS PASSED'
