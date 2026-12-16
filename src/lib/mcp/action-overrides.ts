/**
 * Corrections to the read-only classing in src/lib/mcp/manifest/build.ts, by action name
 * (`<module>.<export>`).
 *
 * The classing is a name and body heuristic. `read` lets `run_read_action` run an action the
 * heuristic marked as a write; `write` keeps an action the heuristic marked as read only out of
 * `run_read_action`. Run `npm run mcp:manifest` after changing this file.
 */
export const ACTION_OVERRIDES: Record<string, 'read' | 'write'> = {
  // Reads a sent document's record. The only write on its path is the fault alert email
  // (`alertSigningFault`) raised when a read fails, which the heuristic follows into the email log.
  'signing-upload-manage.getUploadedDocumentRecord': 'read',
  // Accountant packs: both read the late-changes database function (`receipt_pack_late_changes`,
  // a stable select with no writes), which the heuristic cannot know is read only.
  'receipts.getReceiptPackPlan': 'read',
  'receipts.getReceiptPackLateCount': 'read',
}
