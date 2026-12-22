/**
 * Private hire invoice numbers from the new app (SW-20). With the switch on there is no fallback:
 * no number from the new app means no invoice.
 */
import { callNewApp, NewAppError } from './newAppClient'

/** `idempotencyKey` names the one invoice being raised, so a retry is given the same number. */
export async function takeInvoiceNumber(reference: string, idempotencyKey: string): Promise<string> {
  const data = await callNewApp('/api/v1/internal/invoice-numbers', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
    body: JSON.stringify({ series: 'INV', reference }),
  }) as { invoiceNumber?: unknown }

  const number = typeof data?.invoiceNumber === 'string' ? data.invoiceNumber.trim() : ''
  if (!/^[A-Z0-9][A-Z0-9-]{2,29}$/.test(number)) {
    throw new NewAppError('The new app did not give a usable invoice number.')
  }
  return number
}

export const noInvoiceRaised = (error: unknown): string =>
  `No invoice was raised. ${error instanceof Error ? error.message : 'The new app could not give an invoice number.'} Try again shortly.`
