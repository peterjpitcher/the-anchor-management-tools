'use server'

import { invoicingRefusal } from '@/lib/handover/invoicing'
import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from './audit'
import { z } from 'zod'
import { getErrorMessage } from '@/lib/errors'
import { revalidatePath, revalidateTag } from 'next/cache'
import type {
  Invoice,
  InvoiceStatus,
  LineItemCatalogItem
} from '@/types/invoices'
import { InvoiceService, CreateInvoiceSchema } from '@/services/invoices'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { isInvoiceStatusTransitionAllowed } from '@/lib/status-transitions'
import { isOnOrAfter, parseLineItems } from '@/lib/invoices/line-item-validation'
import { countOjRowsHeldByRunsForInvoice, releaseOjRowsHeldByRunsForVoidedInvoice } from '@/lib/oj-projects/void-release'
import { resolveInvoiceGreetingName } from '@/lib/invoices/greeting'
import {
  resolveReceiptRecipients,
  sendInvoiceReceipt,
  type InvoiceReceiptOutcome,
} from '@/lib/invoices/receipt-email'

type CreateInvoiceResult = { error: string } | { success: true; invoice: Invoice }

/** What Record Payment did about the receipt email. `not_requested`: the tick was off. */
type RecordPaymentReceipt = InvoiceReceiptOutcome | { outcome: 'not_requested' }

async function markLinkedOjRowsBilled(invoiceId: string) {
  const admin = createAdminClient()
  const nowIso = new Date().toISOString()

  const [{ error: entriesError }, { error: recurringError }] = await Promise.all([
    admin
      .from('oj_entries')
      .update({
        status: 'billed',
        billed_at: nowIso,
        updated_at: nowIso,
      })
      .eq('invoice_id', invoiceId)
      .eq('status', 'billing_pending'),
    admin
      .from('oj_recurring_charge_instances')
      .update({
        status: 'billed',
        billed_at: nowIso,
        updated_at: nowIso,
      })
      .eq('invoice_id', invoiceId)
      .eq('status', 'billing_pending'),
  ])

  if (entriesError) {
    console.error('[Invoices] Failed to finalize linked OJ entries after invoice send:', entriesError)
  }
  if (recurringError) {
    console.error('[Invoices] Failed to finalize linked OJ recurring charges after invoice send:', recurringError)
  }
}

/**
 * Mark as Sent changes the status only: `sent_at` means "the app emailed this invoice", and the
 * reminder rules depend on that (an invoice the app never emailed is not chased with "another
 * copy in case the first got buried", and is not moved to overdue). But when the app did email it
 * and only failed to stamp the row (the recurring invoices cron tells staff to use Mark as Sent
 * then), the email log proves delivery, so its time is recorded here and reminders work.
 */
async function recordEmailedDeliveryOnMarkSent(invoiceId: string) {
  try {
    const admin = createAdminClient()
    const { data: firstSent, error: logError } = await admin
      .from('invoice_email_logs')
      .select('sent_to, sent_at, created_at')
      .eq('invoice_id', invoiceId)
      .eq('status', 'sent')
      .is('payment_id', null)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle()

    if (logError) {
      console.error('[Invoices] Could not read the email log after Mark as Sent:', logError)
      return
    }
    if (!firstSent) return

    const sentAt = firstSent.sent_at || firstSent.created_at || new Date().toISOString()
    const { error: stampError } = await admin
      .from('invoices')
      .update({ sent_at: sentAt, sent_to: firstSent.sent_to })
      .eq('id', invoiceId)
      .is('sent_at', null)

    if (stampError) {
      console.error('[Invoices] Could not record the emailed delivery after Mark as Sent:', stampError)
    }
  } catch (error: unknown) {
    console.error('[Invoices] Failed recording emailed delivery after Mark as Sent:', error)
  }
}

async function reverseLinkedOjRowsForVoid(invoiceId: string) {
  const admin = createAdminClient()
  const nowIso = new Date().toISOString()

  const [{ error: entriesError }, { error: recurringError }] = await Promise.all([
    admin
      .from('oj_entries')
      .update({
        status: 'unbilled',
        billing_run_id: null,
        invoice_id: null,
        billed_at: null,
        paid_at: null,
        updated_at: nowIso,
      })
      .eq('invoice_id', invoiceId),
    admin
      .from('oj_recurring_charge_instances')
      .update({
        status: 'unbilled',
        billing_run_id: null,
        invoice_id: null,
        billed_at: null,
        paid_at: null,
        updated_at: nowIso,
      })
      .eq('invoice_id', invoiceId),
  ])

  if (entriesError) {
    console.error('[Invoices] Failed to reverse linked OJ entries after invoice void:', entriesError)
    return { error: entriesError.message || 'Failed to reverse linked OJ entries after invoice void' }
  }

  if (recurringError) {
    console.error('[Invoices] Failed to reverse linked OJ recurring charges after invoice void:', recurringError)
    return { error: recurringError.message || 'Failed to reverse linked OJ recurring charges after invoice void' }
  }

  // A cron-made draft holds its rows by billing_run_id, not invoice_id.
  const runRelease = await releaseOjRowsHeldByRunsForVoidedInvoice(admin, invoiceId)
  if ('error' in runRelease) {
    console.error('[Invoices] Failed to release OJ rows held by billing run after invoice void:', runRelease.error)
    return { error: runRelease.error }
  }

  return { success: true as const }
}

/**
 * What the Record Payment page should tell staff about the receipt, or nothing when there is
 * nothing to say. Every message starts with the payment having been recorded, because it has:
 * a receipt problem is never a failed payment.
 */
function receiptWarning(receipt: RecordPaymentReceipt): string | undefined {
  switch (receipt.outcome) {
    case 'sent':
      return receipt.warning ? `Payment recorded. ${receipt.warning}` : undefined
    case 'refused':
      return `Payment recorded, but the receipt email was not sent (${receipt.error}). Please send the customer a receipt by hand.`
    case 'unknown':
      return 'Payment recorded. The receipt email may or may not have been sent: check Sent Items before sending one by hand.'
    case 'skipped':
      switch (receipt.reason) {
        case 'no_recipient':
          return 'Payment recorded. No receipt was sent because this client has no email address.'
        case 'email_suspended':
          return 'Payment recorded. No receipt was sent because email is switched off at the moment.'
        case 'email_not_configured':
          return 'Payment recorded. No receipt was sent because email is not set up.'
        case 'already_sent':
        case 'in_progress':
          return undefined
        default:
          return 'Payment recorded, but the receipt email was not sent. Please send the customer a receipt by hand.'
      }
    default:
      return undefined
  }
}

/**
 * Who a receipt for this invoice would go to, for the tick on the Record Payment page. The
 * contact tables are readable by super admins only, so this reads them with the admin client
 * after checking the same permission that recording a payment needs.
 */
export async function getReceiptEmailContext(invoiceId: string): Promise<{
  context?: { firstName: string | null; to: string | null; ccCount: number }
  error?: string
}> {
  try {
    const hasPermission = await checkUserPermission('invoices', 'edit')
    if (!hasPermission) {
      return { error: 'You do not have permission to record payments' }
    }

    const parsedId = z.string().uuid().safeParse(invoiceId)
    if (!parsedId.success) {
      return { error: 'Invoice not found' }
    }

    const admin = createAdminClient()
    const { data: invoice, error } = await admin
      .from('invoices')
      .select('vendor_id, vendor:invoice_vendors(email)')
      .eq('id', parsedId.data)
      .is('deleted_at', null)
      .maybeSingle()

    if (error || !invoice) {
      return { error: error ? getErrorMessage(error) : 'Invoice not found' }
    }

    // PostgREST types a to-one embed as an array; at runtime it is a single row or null.
    const vendor = invoice.vendor as unknown as { email?: string | null } | null
    const [recipients, firstName] = await Promise.all([
      resolveReceiptRecipients(admin, invoice.vendor_id, vendor?.email ?? null),
      resolveInvoiceGreetingName(admin, invoice.vendor_id),
    ])

    if ('error' in recipients) {
      return { error: recipients.error }
    }

    return { context: { firstName, to: recipients.to, ccCount: recipients.cc.length } }
  } catch (error: unknown) {
    console.error('Error in getReceiptEmailContext:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function getInvoices(
  status?: InvoiceStatus | 'unpaid',
  page: number = 1,
  limit: number = 20,
  search?: string,
  vendorSearch?: string,
  startDate?: string,
  endDate?: string
) {
  try {
    const hasPermission = await checkUserPermission('invoices', 'view')
    if (!hasPermission) {
      return { error: 'You do not have permission to view invoices' }
    }

    const { invoices, total } = await InvoiceService.getInvoices(
      status,
      page,
      limit,
      search,
      vendorSearch,
      startDate,
      endDate
    )
    return { invoices, total }
  } catch (error: unknown) {
    console.error('Error in getInvoices:', error)
    return { error: getErrorMessage(error) }
  }
}

/**
 * Lists invoices for the invoices page: same filters and paging as getInvoices, but each row
 * carries only what the list shows (number, reference, vendor id and name, dates, status, total,
 * paid amount and credits for the balance). Use getInvoices for full invoice rows.
 */
export async function getInvoiceListPage(
  status?: InvoiceStatus | 'unpaid',
  page: number = 1,
  limit: number = 20,
  search?: string,
  vendorSearch?: string,
  startDate?: string,
  endDate?: string
) {
  try {
    const hasPermission = await checkUserPermission('invoices', 'view')
    if (!hasPermission) {
      return { error: 'You do not have permission to view invoices' }
    }

    const { invoices, total } = await InvoiceService.getInvoiceListRows(
      status,
      page,
      limit,
      search,
      vendorSearch,
      startDate,
      endDate
    )
    return { invoices, total }
  } catch (error: unknown) {
    console.error('Error in getInvoiceListPage:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function getInvoice(invoiceId: string) {
  try {
    const hasPermission = await checkUserPermission('invoices', 'view')
    if (!hasPermission) {
      return { error: 'You do not have permission to view invoices' }
    }

    // A malformed id cannot match an invoice: answer "not found" rather than a database error.
    if (!z.string().uuid().safeParse(invoiceId).success) {
      return { invoice: null }
    }

    const invoice = await InvoiceService.getInvoiceById(invoiceId)
    return { invoice }
  } catch (error: unknown) {
    console.error('Error in getInvoice:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function createInvoice(formData: FormData): Promise<CreateInvoiceResult> {
  const refusal = readOnlyRefusal('invoicing')
  if (refusal) return { error: refusal }
  try {
    const hasPermission = await checkUserPermission('invoices', 'create')
    if (!hasPermission) {
      return { error: 'You do not have permission to create invoices' }
    }

    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Unauthorized' }

    // Parse and validate form data
    const validatedData = CreateInvoiceSchema.parse({
      vendor_id: formData.get('vendor_id'),
      invoice_date: formData.get('invoice_date'),
      due_date: formData.get('due_date'),
      reference: formData.get('reference') || undefined,
      invoice_discount_percentage: parseFloat(formData.get('invoice_discount_percentage') as string) || 0,
      notes: formData.get('notes') || undefined,
      internal_notes: formData.get('internal_notes') || undefined
    })

    if (!isOnOrAfter(validatedData.due_date, validatedData.invoice_date)) {
      return { error: 'The due date cannot be before the invoice date' }
    }

    // Parse and validate line items on the server: the form's checks can be bypassed.
    const parsedLines = parseLineItems(formData.get('line_items'))
    if (!parsedLines.success) {
      return { error: parsedLines.error }
    }
    const lineItems = parsedLines.lineItems

    const invoice = await InvoiceService.createInvoice({
      ...validatedData,
      line_items: lineItems
    });

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'create',
      resource_type: 'invoice',
      resource_id: invoice.id,
      operation_status: 'success',
      new_values: {
        invoice_number: invoice.invoice_number,
        vendor_id: invoice.vendor_id,
        total_amount: invoice.total_amount
      }
    })

    revalidatePath('/invoices')
    revalidateTag('dashboard', { expire: 0 })

    return { success: true, invoice }
  } catch (error: unknown) {
    console.error('Error in createInvoice:', error)
    if (error instanceof z.ZodError) {
      return { error: error.errors[0].message }
    }
    return { error: getErrorMessage(error) }
  }
}

export async function updateInvoiceStatus(formData: FormData) {
  try {
    const supabase = await createClient()
    const hasPermission = await checkUserPermission('invoices', 'edit')
    if (!hasPermission) {
      return { error: 'You do not have permission to update invoices' }
    }

    const invoiceId = formData.get('invoiceId') as string
    const rawStatus = formData.get('status')
    const force = String(formData.get('force') || '') === 'true'

    if (!invoiceId || !rawStatus) {
      return { error: 'Invoice ID and status are required' }
    }
    const refusal = await invoicingRefusal(invoiceId)
    if (refusal) return { error: refusal }

    // Runtime validation: ensure status is a known InvoiceStatus value
    const VALID_INVOICE_STATUSES: readonly InvoiceStatus[] = [
      'draft', 'sent', 'partially_paid', 'paid', 'overdue', 'void', 'written_off'
    ] as const
    const newStatus = String(rawStatus) as InvoiceStatus
    if (!VALID_INVOICE_STATUSES.includes(newStatus)) {
      return { error: 'Invalid status' }
    }

    // Payment statuses must only be set through the dedicated payment recording flow
    if (newStatus === 'paid' || newStatus === 'partially_paid') {
      return { error: 'Payment statuses must be set through the payment recording flow' }
    }

    // Voiding has one path, with its own permission, reason and checks: see voidInvoice.
    if (newStatus === 'void') {
      return await voidInvoice(invoiceId, String(formData.get('reason') || ''), { force })
    }

    const [{ data: { user } }, { updatedInvoice, oldStatus }] = await Promise.all([
      supabase.auth.getUser(),
      InvoiceService.updateInvoiceStatus(invoiceId, newStatus),
    ])

    await logAuditEvent({
      operation_type: 'update',
      resource_type: 'invoice',
      resource_id: invoiceId,
      operation_status: 'success',
      old_values: { status: oldStatus },
      new_values: { status: newStatus },
      additional_info: { invoice_number: updatedInvoice.invoice_number }
    })

    // Remittance advice is handled by the dedicated payment recording flow,
    // since 'paid' status is blocked from this generic status update path.
    if (oldStatus === 'draft' && newStatus === 'sent') {
      await markLinkedOjRowsBilled(invoiceId)
      await recordEmailedDeliveryOnMarkSent(invoiceId)
    }
    revalidatePath('/invoices')
    revalidatePath(`/invoices/${invoiceId}`)
    revalidatePath('/private-bookings', 'layout')
    revalidateTag('dashboard', { expire: 0 })

    return { success: true }
  } catch (error: unknown) {
    console.error('Error in updateInvoiceStatus:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function deleteInvoice(formData: FormData) {
  const refusal = readOnlyRefusal('invoicing')
  if (refusal) return { error: refusal }
  try {
    const supabase = await createClient() // Needed for user.id
    const { data: { user } } = await supabase.auth.getUser()

    const hasPermission = await checkUserPermission('invoices', 'delete')
    if (!hasPermission) {
      return { error: 'You do not have permission to delete invoices' }
    }

    const invoiceId = formData.get('invoiceId') as string
    if (!invoiceId) {
      return { error: 'Invoice ID is required' }
    }

    const deletedInvoice = await InvoiceService.deleteInvoice(invoiceId, user?.id || 'unknown')

    await logAuditEvent({
      operation_type: 'delete',
      resource_type: 'invoice',
      resource_id: invoiceId,
      operation_status: 'success',
      additional_info: { invoice_number: deletedInvoice.invoice_number }
    })

    revalidatePath('/invoices')
    revalidateTag('dashboard', { expire: 0 })
    
    return { success: true }
  } catch (error: unknown) {
    console.error('Error in deleteInvoice:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function getInvoiceSummary() {
  try {
    const hasPermission = await checkUserPermission('invoices', 'view')
    if (!hasPermission) {
      return { error: 'You do not have permission to view invoice summary' }
    }

    const summary = await InvoiceService.getInvoiceSummary()
    return { summary }
  } catch (error: unknown) {
    console.error('Error in getInvoiceSummary:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function getLineItemCatalog() {
  try {
    const hasPermission = await checkUserPermission('invoices', 'view')
    if (!hasPermission) {
      return { error: 'You do not have permission to view line items' }
    }

    const items = await InvoiceService.getLineItemCatalog()
    return { items: items as LineItemCatalogItem[] }
  } catch (error: unknown) {
    console.error('Error fetching line item catalog:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function createCatalogItem(formData: FormData) {
  const refusal = readOnlyRefusal('invoicing')
  if (refusal) return { error: refusal }
  try {
    const hasPermission = await checkUserPermission('invoices', 'manage')
    if (!hasPermission) {
      return { error: 'You do not have permission to manage catalog items' }
    }

    const name = formData.get('name') as string
    const description = formData.get('description') as string
    const default_price = parseFloat(formData.get('default_price') as string) || 0
    const default_vat_rate = parseFloat(formData.get('default_vat_rate') as string) || 20

    if (!name) {
      return { error: 'Name is required' }
    }

    const item = await InvoiceService.createCatalogItem({ name, description, default_price, default_vat_rate })

    await logAuditEvent({
      operation_type: 'create',
      resource_type: 'line_item_catalog',
      resource_id: item.id,
      operation_status: 'success',
      new_values: { name }
    })

    revalidatePath('/invoices/catalog')
    
    return { item, success: true }
  } catch (error: unknown) {
    console.error('Error in createCatalogItem:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function updateCatalogItem(formData: FormData) {
  const refusal = readOnlyRefusal('invoicing')
  if (refusal) return { error: refusal }
  try {
    const hasPermission = await checkUserPermission('invoices', 'manage')
    if (!hasPermission) {
      return { error: 'You do not have permission to manage catalog items' }
    }

    const itemId = formData.get('itemId') as string
    const name = formData.get('name') as string
    const description = formData.get('description') as string
    const default_price = parseFloat(formData.get('default_price') as string) || 0
    const default_vat_rate = parseFloat(formData.get('default_vat_rate') as string) || 20

    if (!itemId || !name) {
      return { error: 'Item ID and name are required' }
    }

    const item = await InvoiceService.updateCatalogItem(itemId, { name, description, default_price, default_vat_rate })

    await logAuditEvent({
      operation_type: 'update',
      resource_type: 'line_item_catalog',
      resource_id: item.id,
      operation_status: 'success',
      new_values: { name }
    })

    revalidatePath('/invoices/catalog')
    
    return { item, success: true }
  } catch (error: unknown) {
    console.error('Error in updateCatalogItem:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function deleteCatalogItem(formData: FormData) {
  const refusal = readOnlyRefusal('invoicing')
  if (refusal) return { error: refusal }
  try {
    const hasPermission = await checkUserPermission('invoices', 'manage')
    if (!hasPermission) {
      return { error: 'You do not have permission to manage catalog items' }
    }

    const itemId = formData.get('itemId') as string
    if (!itemId) {
      return { error: 'Item ID is required' }
    }

    await InvoiceService.deleteCatalogItem(itemId)

    await logAuditEvent({
      operation_type: 'delete',
      resource_type: 'line_item_catalog',
      resource_id: itemId,
      operation_status: 'success'
    })

    revalidatePath('/invoices/catalog')
    
    return { success: true }
  } catch (error: unknown) {
    console.error('Error in deleteCatalogItem:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function recordPayment(formData: FormData) {
  try {
    const supabase = await createClient()
    const hasPermission = await checkUserPermission('invoices', 'edit')
    if (!hasPermission) {
      return { error: 'You do not have permission to record payments' }
    }

    const invoiceId = String(formData.get('invoiceId') || '').trim()
    const paymentDate = String(formData.get('paymentDate') || '').trim()
    const amountRaw = String(formData.get('amount') || '').trim()
    const amount = Number.parseFloat(amountRaw)
    const paymentMethod = String(formData.get('paymentMethod') || '').trim()
    const reference = String(formData.get('reference') || '').trim()
    const notes = String(formData.get('notes') || '').trim()
    const refusal = await invoicingRefusal(invoiceId)
    if (refusal) return { error: refusal }
    // The tick on the Record Payment page. Absent means send, so a caller that predates the
    // tick behaves as it always did. When it is present only the exact string 'true' sends:
    // anything else is a no, because the choice is the member of staff's and is enforced here.
    const sendReceiptField = formData.get('send_receipt')
    const receiptWanted = sendReceiptField === null || String(sendReceiptField).trim() === 'true'

    if (!invoiceId || !paymentDate || !paymentMethod || !amountRaw) {
      return { error: 'Missing required fields' }
    }

    if (!Number.isFinite(amount) || amount <= 0) {
      return { error: 'Payment amount must be greater than zero' }
    }

    if (Number.isNaN(Date.parse(paymentDate))) {
      return { error: 'Payment date is invalid' }
    }

    const { data: invoiceBeforePayment, error: invoiceBeforeError } = await supabase
      .from('invoices')
      .select('status')
      .eq('id', invoiceId)
      .is('deleted_at', null)
      .maybeSingle()

    if (invoiceBeforeError || !invoiceBeforePayment) {
      return { error: invoiceBeforeError?.message || 'Invoice not found' }
    }

    const [payment, { data: { user } }] = await Promise.all([
      InvoiceService.recordPayment({
        invoice_id: invoiceId,
        amount,
        payment_date: paymentDate,
        payment_method: paymentMethod,
        reference: reference || undefined,
        notes: notes || undefined
      }),
      supabase.auth.getUser()
    ])

    await logAuditEvent({
      operation_type: 'create',
      resource_type: 'invoice_payment',
      resource_id: payment.id,
      operation_status: 'success',
      new_values: { 
        invoice_id: invoiceId,
        amount,
        payment_method: paymentMethod
      }
    })

    // The payment is saved by this point whatever happens to its receipt. Nothing below may
    // turn that into an error: a receipt problem comes back as a warning beside `success`.
    let receipt: RecordPaymentReceipt | null = null
    if (!receiptWanted) {
      receipt = { outcome: 'not_requested' }
    } else {
      try {
        const { data: invoiceAfterPayment, error: invoiceAfterError } = await supabase
          .from('invoices')
          .select('status')
          .eq('id', invoiceId)
          .is('deleted_at', null)
          .maybeSingle()

        if (invoiceAfterError) {
          console.error('Error checking invoice status after payment:', invoiceAfterError)
          receipt = {
            outcome: 'refused',
            error: 'the invoice could not be re-read after the payment',
            attemptLogged: false,
          }
        } else if (
          invoiceBeforePayment.status !== 'paid' &&
          (invoiceAfterPayment?.status === 'paid' || invoiceAfterPayment?.status === 'partially_paid')
        ) {
          // The admin client, not the signed-in user's: the email log and the contact tables
          // are closed to everyone but super admins. Permission was checked at the top.
          receipt = await sendInvoiceReceipt(createAdminClient(), {
            invoiceId,
            paymentId: payment.id,
            sentByUserId: user?.id || null,
          })
        }
      } catch (receiptError: unknown) {
        // The sender does not throw, but building its client can. Nothing was sent.
        console.error('Error sending payment receipt:', receiptError)
        receipt = { outcome: 'refused', error: getErrorMessage(receiptError), attemptLogged: false }
      }
    }

    const warning = receipt ? receiptWarning(receipt) : undefined

    revalidatePath('/invoices')
    revalidatePath(`/invoices/${invoiceId}`)
    revalidateTag('dashboard', { expire: 0 })

    revalidatePath('/private-bookings', 'layout')
    // Two plain returns rather than a spread, so `warning` is only present when there is one
    // and callers can still read `result.error` and `result.warning` off the union.
    if (warning) {
      return { payment, success: true, receipt, warning }
    }
    return { payment, success: true, receipt }
  } catch (error: unknown) {
    console.error('Error in recordPayment:', error)
    return { error: getErrorMessage(error) }
  }
}

/**
 * Voids an invoice. The one void path: the invoice page (through updateInvoiceStatus) and agents
 * both come here, so the same rules apply to both.
 *
 * - Needs invoices delete, and a reason, which is kept in the internal notes and the audit log.
 * - Refused once any payment has been recorded (paid_amount or an invoice_payments row): issue a
 *   credit note instead.
 * - Refused from a status that cannot move to void (paid, written off, already void).
 * - An invoice with linked OJ Projects items also needs oj_projects manage, and is refused with
 *   code OJ_LINKED_ITEMS until the caller confirms with `force: true`; those items then go back
 *   to unbilled.
 * - The update only applies if the status is still the one checked, so a payment or another
 *   change that lands in between is not overwritten.
 */
export async function voidInvoice(
  invoiceId: string,
  reason: string,
  options: { force?: boolean } = {}
): Promise<{ success?: boolean; error?: string; code?: 'OJ_LINKED_ITEMS' }> {
  try {
    const refusal = await invoicingRefusal(invoiceId)
    if (refusal) return { error: refusal }
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Unauthorized' }

    // Void requires delete permission on invoices
    const hasDeletePermission = await checkUserPermission('invoices', 'delete')
    if (!hasDeletePermission) {
      return { error: 'You do not have permission to void invoices' }
    }

    const trimmedReason = String(reason || '').trim()
    if (!invoiceId || !trimmedReason) {
      return { error: 'Invoice ID and void reason are required' }
    }

    const adminClient = createAdminClient()

    // Fetch the invoice
    const { data: invoice, error: fetchError } = await adminClient
      .from('invoices')
      .select('id, invoice_number, status, paid_amount, internal_notes')
      .eq('id', invoiceId)
      .is('deleted_at', null)
      .maybeSingle()

    if (fetchError || !invoice) {
      return { error: 'Invoice not found' }
    }

    if (invoice.status === 'void') {
      return { error: 'Invoice is already voided' }
    }

    if (!isInvoiceStatusTransitionAllowed(invoice.status as InvoiceStatus, 'void')) {
      return { error: `A ${String(invoice.status).replace(/_/g, ' ')} invoice cannot be voided. Issue a credit note instead.` }
    }

    const [
      { count: paymentCount, error: paymentError },
      { count: entryCount, error: entryError },
      { count: recurringCount, error: recurringError },
    ] = await Promise.all([
      adminClient
        .from('invoice_payments')
        .select('id', { count: 'exact', head: true })
        .eq('invoice_id', invoiceId),
      adminClient
        .from('oj_entries')
        .select('id', { count: 'exact', head: true })
        .eq('invoice_id', invoiceId),
      adminClient
        .from('oj_recurring_charge_instances')
        .select('id', { count: 'exact', head: true })
        .eq('invoice_id', invoiceId),
    ])

    if (paymentError) {
      return { error: paymentError.message || 'Failed to check invoice payments' }
    }

    // ABSOLUTE GUARD: Cannot void an invoice with any payments
    if (Number(invoice.paid_amount || 0) > 0 || (paymentCount ?? 0) > 0) {
      return { error: 'Cannot void an invoice with payments. Issue a credit note instead.' }
    }

    if (entryError) {
      return { error: entryError.message || 'Failed to check linked OJ Projects entries' }
    }
    if (recurringError) {
      return { error: recurringError.message || 'Failed to check linked OJ Projects recurring charges' }
    }

    // A cron-made draft holds its rows by billing_run_id, not invoice_id.
    const runHeld = await countOjRowsHeldByRunsForInvoice(adminClient, invoiceId)
    if ('error' in runHeld) return { error: runHeld.error }

    const linkedCount = (entryCount ?? 0) + (recurringCount ?? 0) + runHeld.count
    if (linkedCount > 0) {
      // Reversing OJ entries requires oj_projects manage permission
      const hasOjPermission = await checkUserPermission('oj_projects', 'manage')
      if (!hasOjPermission) {
        return { error: 'You do not have permission to manage OJ Projects entries (required for voiding)' }
      }
      if (!options.force) {
        return {
          error: 'This invoice has linked OJ Projects items. Voiding it will revert those entries/charges to unbilled and remove the invoice link.',
          code: 'OJ_LINKED_ITEMS',
        }
      }
    }

    // Update invoice status to void and record reason in internal_notes
    const voidNote = `[VOIDED ${new Date().toISOString()}] Reason: ${trimmedReason}`
    const updatedNotes = invoice.internal_notes
      ? `${invoice.internal_notes}\n\n${voidNote}`
      : voidNote

    const { data: voidedRow, error: updateError } = await adminClient
      .from('invoices')
      .update({
        status: 'void',
        internal_notes: updatedNotes,
        updated_at: new Date().toISOString(),
      })
      .eq('id', invoiceId)
      .eq('status', invoice.status)
      .is('deleted_at', null)
      .select('id')
      .maybeSingle()

    if (updateError) {
      return { error: updateError.message || 'Failed to void invoice' }
    }
    if (!voidedRow) {
      return { error: 'The invoice changed while it was being voided. Reload it and try again.' }
    }

    const reverseResult = await reverseLinkedOjRowsForVoid(invoiceId)
    if ('error' in reverseResult) return reverseResult

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'update',
      resource_type: 'invoice',
      resource_id: invoiceId,
      operation_status: 'success',
      old_values: { status: invoice.status },
      new_values: { status: 'void', void_reason: trimmedReason },
      additional_info: {
        action: 'void_invoice',
        invoice_number: invoice.invoice_number,
        unbilled_oj_items: linkedCount,
      },
    })

    revalidatePath('/invoices')
    revalidatePath(`/invoices/${invoiceId}`)
    revalidatePath('/private-bookings', 'layout')
    revalidateTag('dashboard', { expire: 0 })

    return { success: true }
  } catch (error: unknown) {
    console.error('Error in voidInvoice:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function createCreditNote(
  invoiceId: string,
  amountExVat: number,
  reason: string
): Promise<{ success?: boolean; creditNote?: { id: string; credit_note_number: string; amount_inc_vat: number }; error?: string }> {
  try {
    const refusal = await invoicingRefusal(invoiceId)
    if (refusal) return { error: refusal }
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Unauthorized' }

    const hasPermission = await checkUserPermission('invoices', 'create')
    if (!hasPermission) {
      return { error: 'You do not have permission to create credit notes' }
    }

    if (!invoiceId || !reason.trim()) {
      return { error: 'Invoice ID and reason are required' }
    }

    if (!Number.isFinite(amountExVat) || amountExVat <= 0) {
      return { error: 'Credit note amount must be greater than zero' }
    }

    // Fetch the invoice to get vendor_id and VAT rate
    const { data: invoice, error: fetchError } = await supabase
      .from('invoices')
      .select('id, invoice_number, vendor_id, vat_amount, subtotal_amount, total_amount')
      .eq('id', invoiceId)
      .is('deleted_at', null)
      .single()

    if (fetchError || !invoice) {
      return { error: 'Invoice not found' }
    }

    // Routed through the service role deliberately. The permission check above
    // is the gate; calling as `authenticated` gained nothing (the function is
    // SECURITY DEFINER either way) and forced an EXECUTE grant that also let
    // any signed-in user POST to the RPC directly, past that check.
    const adminForCreditNote = createAdminClient()
    const { data: creditNoteResult, error: insertError } = await adminForCreditNote.rpc('create_credit_note_atomic', {
      p_invoice_id: invoiceId,
      p_amount_ex_vat: amountExVat,
      p_reason: reason.trim(),
      p_created_by: user.id,
    })

    const creditNote = Array.isArray(creditNoteResult) ? creditNoteResult[0] : creditNoteResult

    if (insertError || !creditNote) {
      console.error('[Invoices] Failed to create credit note:', insertError)
      return { error: insertError?.message || 'Failed to create credit note' }
    }

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'create',
      resource_type: 'credit_note',
      resource_id: creditNote.id,
      operation_status: 'success',
      new_values: {
        credit_note_number: creditNote.credit_note_number,
        invoice_id: invoiceId,
        invoice_number: invoice.invoice_number,
        amount_ex_vat: amountExVat,
        amount_inc_vat: creditNote.amount_inc_vat,
        reason: reason.trim(),
      },
    })

    revalidatePath('/invoices')
    revalidatePath(`/invoices/${invoiceId}`)
    revalidateTag('dashboard', { expire: 0 })

    return { success: true, creditNote }
  } catch (error: unknown) {
    console.error('Error in createCreditNote:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function updateInvoice(formData: FormData) {
  const refusal = readOnlyRefusal('invoicing')
  if (refusal) return { error: refusal }
  try {
    const hasPermission = await checkUserPermission('invoices', 'edit')
    if (!hasPermission) {
      return { error: 'You do not have permission to edit invoices' }
    }

    const invoiceId = formData.get('invoiceId') as string
    if (!invoiceId) {
      return { error: 'Invoice ID is required' }
    }

    // Check if invoice exists and is draft
    const supabase = await createClient()
    const [{ data: { user } }, { data: existingInvoice, error: fetchError }] = await Promise.all([
      supabase.auth.getUser(),
      supabase
        .from('invoices')
        .select('id, status')
        .eq('id', invoiceId)
        .is('deleted_at', null)
        .single()
    ])
    if (!user) return { error: 'Unauthorized' }

    if (fetchError || !existingInvoice) {
      return { error: 'Invoice not found' }
    }

    if (existingInvoice.status !== 'draft') {
      return { error: 'Only draft invoices can be edited' }
    }

    // Validate the main invoice data
    const validatedData = CreateInvoiceSchema.parse({
      vendor_id: formData.get('vendor_id'),
      invoice_date: formData.get('invoice_date'),
      due_date: formData.get('due_date'),
      reference: formData.get('reference') || undefined,
      invoice_discount_percentage: parseFloat(formData.get('invoice_discount_percentage') as string) || 0,
      notes: formData.get('notes') || undefined,
      internal_notes: formData.get('internal_notes') || undefined
    })

    if (!isOnOrAfter(validatedData.due_date, validatedData.invoice_date)) {
      return { error: 'The due date cannot be before the invoice date' }
    }

    // Parse and validate line items on the server: the form's checks can be bypassed.
    const parsedLines = parseLineItems(formData.get('line_items'))
    if (!parsedLines.success) {
      return { error: parsedLines.error }
    }
    const lineItems = parsedLines.lineItems

    const updatedInvoice = await InvoiceService.updateInvoice(invoiceId, {
      ...validatedData,
      line_items: lineItems
    });

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'update',
      resource_type: 'invoice',
      resource_id: invoiceId,
      operation_status: 'success',
      new_values: {
        invoice_number: updatedInvoice.invoice_number,
        total: updatedInvoice.total_amount
      }
    })

    revalidatePath('/invoices')
    revalidatePath(`/invoices/${invoiceId}`)
    
    return { invoice: updatedInvoice, success: true }
  } catch (error: unknown) {
    console.error('Error in updateInvoice:', error)
    if (error instanceof z.ZodError) {
      return { error: error.errors[0].message }
    }
    return { error: getErrorMessage(error) }
  }
}

/**
 * Change an invoice's due date after it has been issued.
 *
 * `updateInvoice` refuses anything that is not a draft, which is right for line
 * items: the customer holds a document and the figures on it must not move
 * underneath them. A due date is a payment term rather than a figure, and
 * extending one is an ordinary, benign thing to do.
 *
 * The gap showed up on INV-003WK. An invoice re-issued inside the SOP window
 * (balance due 14 days before the event) has its due date clamped to the issue
 * date, because a due date must never be raised in the past. That leaves the
 * customer no window at all and the invoice goes overdue the next morning, with
 * nothing in the UI able to correct it.
 */
export async function updateInvoiceDueDate(formData: FormData) {
  try {
    if (!(await checkUserPermission('invoices', 'edit'))) {
      return { error: 'You do not have permission to edit invoices' }
    }

    const invoiceId = String(formData.get('invoiceId') || '')
    const newDueDate = String(formData.get('dueDate') || '')
    const reason = String(formData.get('reason') || '').trim()
    const refusal = await invoicingRefusal(invoiceId)
    if (refusal) return { error: refusal }

    if (!invoiceId || !newDueDate) {
      return { error: 'Invoice ID and a new due date are required' }
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(newDueDate) || Number.isNaN(Date.parse(newDueDate))) {
      return { error: 'That is not a valid date' }
    }

    const supabase = await createClient()
    const [{ data: { user } }, { data: invoice, error: fetchError }] = await Promise.all([
      supabase.auth.getUser(),
      supabase
        .from('invoices')
        .select('id, invoice_number, status, invoice_date, due_date, paid_amount, internal_notes')
        .eq('id', invoiceId)
        .is('deleted_at', null)
        .single(),
    ])

    if (!user) return { error: 'Unauthorized' }
    if (fetchError || !invoice) return { error: 'Invoice not found' }

    if (invoice.status === 'void' || invoice.status === 'written_off') {
      return { error: 'This invoice has been withdrawn, so its due date cannot be changed.' }
    }
    if (invoice.status === 'paid') {
      return { error: 'This invoice is already paid, so its due date cannot be changed.' }
    }
    if (newDueDate < invoice.invoice_date) {
      return { error: 'The due date cannot be before the invoice date.' }
    }
    if (newDueDate === invoice.due_date) {
      return { error: 'That is already the due date.' }
    }

    const today = getTodayIsoDate()

    // An invoice parked at `overdue` keeps being chased by the reminders cron
    // and keeps reading as overdue in the UI. Giving the customer more time has
    // to release that too, or the extension is cosmetic.
    const releasedStatus =
      invoice.status === 'overdue' && newDueDate >= today
        ? (Number(invoice.paid_amount || 0) > 0 ? 'partially_paid' : 'sent')
        : null

    const note = `[${today}] Due date changed from ${invoice.due_date} to ${newDueDate}.${reason ? ` Reason: ${reason}` : ''}`
    const internalNotes = (invoice.internal_notes || '').trim()
      ? `${invoice.internal_notes}\n\n${note}`
      : note

    const admin = createAdminClient()
    const { data: updated, error: updateError } = await admin
      .from('invoices')
      .update({
        due_date: newDueDate,
        ...(releasedStatus ? { status: releasedStatus } : {}),
        internal_notes: internalNotes,
        updated_at: new Date().toISOString(),
      })
      .eq('id', invoiceId)
      // Guarded on the date we read, so two people editing at once cannot
      // silently overwrite each other.
      .eq('due_date', invoice.due_date)
      .select('id, due_date, status')
      .maybeSingle()

    if (updateError || !updated) {
      return { error: 'The invoice changed while you were editing it. Reload and try again.' }
    }

    await logAuditEvent({
      user_id: user.id,
      operation_type: 'update',
      resource_type: 'invoice',
      resource_id: invoiceId,
      operation_status: 'success',
      old_values: { due_date: invoice.due_date, status: invoice.status },
      new_values: {
        action: 'due_date_changed',
        invoice_number: invoice.invoice_number,
        due_date: newDueDate,
        status: updated.status,
        reason: reason || null,
      },
    })

    revalidatePath(`/invoices/${invoiceId}`)
    revalidatePath('/invoices')
    revalidateTag('dashboard', { expire: 0 })

    return { success: true, dueDate: updated.due_date, status: updated.status }
  } catch (error: unknown) {
    console.error('Error in updateInvoiceDueDate:', error)
    return { error: getErrorMessage(error) }
  }
}

/** Longest customer reference accepted; a PO number is far shorter. */
const INVOICE_REFERENCE_MAX_LENGTH = 100

/**
 * References starting with this belong to the OJ Projects billing run, which
 * finds its own invoices by them (`OJ Projects 2026-10`). Renaming one would
 * make the run lose the invoice and raise a duplicate.
 */
const OJ_PROJECTS_REFERENCE_PREFIX = 'oj projects'

/**
 * Change the customer's reference (their PO number) on an invoice after it has
 * been issued.
 *
 * `updateInvoice` refuses anything that is not a draft. A reference is not a
 * figure: customers often give or correct a PO number after the invoice has
 * gone out, and their accounts team will not pay without it. An empty value
 * clears the reference. Nothing is emailed: the copy the customer already
 * holds keeps the old reference until the invoice is sent again.
 *
 * Refused on withdrawn invoices, and on OJ Projects billing invoices, whose
 * reference is the key the billing run looks them up by.
 *
 * Form fields: `invoiceId` and `reference` (up to 100 characters). Optional
 * `expectedReference`: the reference the caller was looking at (empty for
 * none). When sent, the change is refused if the invoice no longer carries it,
 * so an editor left open cannot overwrite someone else's correction.
 */
export async function updateInvoiceReference(formData: FormData) {
  const refusal = readOnlyRefusal('invoicing')
  if (refusal) return { error: refusal }
  try {
    if (!(await checkUserPermission('invoices', 'edit'))) {
      return { error: 'You do not have permission to edit invoices' }
    }

    const invoiceId = String(formData.get('invoiceId') || '')
    const newReference = String(formData.get('reference') || '').trim() || null
    const expectedRaw = formData.get('expectedReference')
    const expectedReference = expectedRaw === null ? undefined : String(expectedRaw).trim() || null

    if (!invoiceId) {
      return { error: 'Invoice ID is required' }
    }
    if (newReference && newReference.length > INVOICE_REFERENCE_MAX_LENGTH) {
      return { error: `A reference can be at most ${INVOICE_REFERENCE_MAX_LENGTH} characters.` }
    }
    if (newReference && newReference.toLowerCase().startsWith(OJ_PROJECTS_REFERENCE_PREFIX)) {
      return { error: 'References starting "OJ Projects" are reserved for the billing run.' }
    }

    const supabase = await createClient()
    const [{ data: { user } }, { data: invoice, error: fetchError }] = await Promise.all([
      supabase.auth.getUser(),
      supabase
        .from('invoices')
        .select('id, invoice_number, status, reference, internal_notes')
        .eq('id', invoiceId)
        .is('deleted_at', null)
        .single(),
    ])

    if (!user) return { error: 'Unauthorized' }
    if (fetchError || !invoice) return { error: 'Invoice not found' }

    if (invoice.status === 'void' || invoice.status === 'written_off') {
      return { error: 'This invoice has been withdrawn, so its reference cannot be changed.' }
    }

    const oldReference = (invoice.reference || '').trim() || null
    if (expectedReference !== undefined && expectedReference !== oldReference) {
      return { error: 'The invoice changed while you were editing it. Reload and try again.' }
    }
    if (oldReference && oldReference.toLowerCase().startsWith(OJ_PROJECTS_REFERENCE_PREFIX)) {
      return { error: 'This is an OJ Projects billing invoice. Its reference is set by the billing run and cannot be changed.' }
    }
    if (newReference === oldReference) {
      return { error: 'That is already the reference.' }
    }

    const note = `[${getTodayIsoDate()}] Reference changed from ${oldReference ?? 'none'} to ${newReference ?? 'none'}.`
    const internalNotes = (invoice.internal_notes || '').trim()
      ? `${invoice.internal_notes}\n\n${note}`
      : note

    const admin = createAdminClient()
    const update = admin
      .from('invoices')
      .update({
        reference: newReference,
        internal_notes: internalNotes,
        updated_at: new Date().toISOString(),
      })
      .eq('id', invoiceId)

    // Guarded on the reference we read, so two people editing at once cannot
    // silently overwrite each other. A null needs `is`: `eq` never matches it.
    const guarded = invoice.reference === null
      ? update.is('reference', null)
      : update.eq('reference', invoice.reference)

    const { data: updated, error: updateError } = await guarded
      .select('id, reference')
      .maybeSingle()

    if (updateError || !updated) {
      return { error: 'The invoice changed while you were editing it. Reload and try again.' }
    }

    await logAuditEvent({
      user_id: user.id,
      operation_type: 'update',
      resource_type: 'invoice',
      resource_id: invoiceId,
      operation_status: 'success',
      old_values: { reference: oldReference },
      new_values: {
        action: 'reference_changed',
        invoice_number: invoice.invoice_number,
        reference: newReference,
      },
    })

    revalidatePath(`/invoices/${invoiceId}`)
    revalidatePath('/invoices')

    return { success: true, reference: updated.reference }
  } catch (error: unknown) {
    console.error('Error in updateInvoiceReference:', error)
    return { error: getErrorMessage(error) }
  }
}
