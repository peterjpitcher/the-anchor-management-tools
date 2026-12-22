/**
 * Whether an invoice can be paid online, for the PayPal actions.
 * Kept out of the 'use server' actions file so it is a plain function, not a callable endpoint.
 */
import { CANCELLED_BOOKING_INVOICE_UNPAYABLE, invoiceBookingCancelled } from '@/lib/invoices/cancelled-private-booking'
import { invoiceBalanceDue, type InvoiceBalanceInput } from '@/lib/invoices/balance'
import { invoiceCanOfferPayPal } from '@/lib/invoices/payment-link-footer'

/** Statuses where asking the customer for money is legitimate. */
const PAYABLE_STATUSES = new Set(['sent', 'overdue', 'partially_paid'])

export type PayableInvoice = InvoiceBalanceInput & {
  id: string
  invoice_number: string
  status: string
  total_amount: number
  paid_amount: number
  due_date: string
  vendor_id: string
  paypal_order_id: string | null
  sent_at: string | null
  updated_at: string | null
  vendor: {
    name: string | null
    email: string | null
    paypal_payments_enabled?: boolean | null
  } | null
}

/** Why this invoice cannot be paid online, or null when it can. */
export async function describeUnpayable(invoice: PayableInvoice | null): Promise<string | null> {
  if (!invoice) return 'That invoice could not be found.'
  if (invoice.status === 'void') return 'This invoice has been cancelled, so there is nothing to pay.'
  if (invoice.status === 'written_off') return 'This invoice has been written off, so there is nothing to pay.'
  if (invoice.status === 'paid') return 'This invoice is already paid in full. Thank you.'
  // BK-065: an invoice for a cancelled private booking is never paid online.
  const bookingCancelled = await invoiceBookingCancelled(invoice.id)
  if (bookingCancelled === 'unknown') return 'We could not check this invoice just now. Please try again in a few minutes.'
  if (bookingCancelled) return CANCELLED_BOOKING_INVOICE_UNPAYABLE
  // A draft that has demonstrably reached the customer is payable. The manual
  // send flips the status to `sent` immediately after the email goes out, and
  // that flip can fail while the email has already landed; refusing here would
  // hand that customer a dead link for money they genuinely owe. `sent_at` is
  // the authoritative delivery record, so it is what this trusts.
  if (invoice.status === 'draft' && !invoice.sent_at) {
    return 'This invoice has not been issued yet.'
  }
  if (invoice.status !== 'draft' && !PAYABLE_STATUSES.has(invoice.status)) {
    return 'This invoice cannot be paid online.'
  }
  if (invoiceBalanceDue(invoice) <= 0) return 'There is nothing left to pay on this invoice.'
  if (!invoiceCanOfferPayPal(invoice)) {
    return 'PayPal payments are not enabled for this vendor.'
  }
  return null
}
