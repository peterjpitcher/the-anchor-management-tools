/**
 * What counts as money a client owes on an invoice, in one place.
 *
 * The definition matches how the account statement is presented to the client
 * (getClientStatement, the account position loader and the Work Record): an
 * invoice counts once it has been SENT and until it is settled. So these never
 * count:
 *
 *   - draft: the client has not been sent it, so it is not yet owed. A draft
 *     sitting in the system must not appear as debt on a statement, a billing
 *     summary or the client drawer.
 *   - paid: settled.
 *   - void: cancelled; the client was never charged.
 *   - written_off: we have given up the debt.
 *
 * Before this, the monthly billing run counted drafts as owed while the
 * statement and the statement-mode cap did not, so the same client could be
 * shown three different balances on the same day.
 */
export const OJ_NOT_OWED_INVOICE_STATUSES = ['paid', 'void', 'written_off', 'draft'] as const

/** For PostgREST: `.not('status', 'in', OJ_NOT_OWED_INVOICE_STATUS_FILTER)`. */
export const OJ_NOT_OWED_INVOICE_STATUS_FILTER = `(${OJ_NOT_OWED_INVOICE_STATUSES.join(',')})`

type InvoiceAmounts = { status?: unknown; total_amount?: unknown; paid_amount?: unknown }

/** Whether an invoice in this status counts towards what the client owes. */
export function isInvoiceOwed(status: unknown): boolean {
  return !(OJ_NOT_OWED_INVOICE_STATUSES as readonly string[]).includes(String(status ?? ''))
}

/** What is left to pay on one invoice, never below zero. */
export function invoiceOutstanding(invoice: InvoiceAmounts): number {
  return Math.max(Number(invoice.total_amount || 0) - Number(invoice.paid_amount || 0), 0)
}

/**
 * The total still owed across these invoices, to the penny. Invoices in a
 * status that is not owed are skipped, so a caller whose query could not
 * exclude them still gets the right figure.
 */
export function sumOwedInvoiceBalance(invoices: InvoiceAmounts[] | null | undefined): number {
  const total = (invoices || [])
    .filter((invoice) => isInvoiceOwed(invoice.status))
    .reduce((acc, invoice) => acc + invoiceOutstanding(invoice), 0)
  return Math.round((total + Number.EPSILON) * 100) / 100
}
