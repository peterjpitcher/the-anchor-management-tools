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
  // Reads money paid outside the till for one day. Its only rpc is business_hours_for_date, a
  // STABLE SQL function that reads the opening hours (20260815190200), to find the trading day.
  'cashup-day-money.getCashupDayMoneyAction': 'read',
  // The voucher overview. Its only rpc is voucher_summary_groups, a STABLE SQL function that counts
  // vouchers (20261219190100); it was read-only before the counting moved into the database.
  'vouchers.getVoucherSummary': 'read',
}
