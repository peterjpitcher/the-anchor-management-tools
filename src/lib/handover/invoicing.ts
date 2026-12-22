/**
 * Invoicing moves in wave 1 but private hire invoices stay here until wave 3 (SW-20), so a
 * change to an existing invoice is refused only when it does not belong to a private booking.
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { readOnlyRefusal } from './readOnly'

export async function invoicingRefusal(
  invoiceId?: string | null,
  audience: 'staff' | 'guest' = 'staff',
): Promise<string | null> {
  const refusal = readOnlyRefusal('invoicing', audience)
  if (!refusal) return null
  // Private hire has moved too: nothing is left here to change.
  if (!invoiceId || readOnlyRefusal('privateHire')) return refusal

  const { data, error } = await createAdminClient()
    .from('private_booking_invoices')
    .select('invoice_id')
    .eq('invoice_id', invoiceId)
    .limit(1)

  // If we cannot tell, refuse: a second editor is worse than a retry.
  if (error) {
    console.error('[handover] Could not tell whether an invoice is a private hire invoice', error.message)
    return 'We could not check which system holds this invoice. Nothing was changed. Try again.'
  }
  return data && data.length > 0 ? null : refusal
}

/** Every invoice until invoicing moves; after that, only the private hire ones. */
export async function privateHireOnlyIfMoved<T extends { id: string }>(
  admin: ReturnType<typeof createAdminClient>,
  invoices: T[],
): Promise<T[]> {
  if (!readOnlyRefusal('invoicing') || invoices.length === 0) return invoices
  if (readOnlyRefusal('privateHire')) return []
  const { data, error } = await admin
    .from('private_booking_invoices')
    .select('invoice_id')
    .in('invoice_id', invoices.map((invoice) => invoice.id))
  if (error) throw new Error(`Could not read which invoices belong to private bookings: ${error.message}`)
  const own = new Set((data ?? []).map((row: { invoice_id: string }) => row.invoice_id))
  return invoices.filter((invoice) => own.has(invoice.id))
}
