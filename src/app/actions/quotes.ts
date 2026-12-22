'use server'

import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from './audit'
import { z } from 'zod'
import { revalidatePath, revalidateTag } from 'next/cache'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { addDaysIsoDate } from '@/lib/recurringInvoiceSchedule'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import { isOnOrAfter, parseLineItems } from '@/lib/invoices/line-item-validation'
import { QuoteService, isQuoteStatusTransitionAllowed } from '@/services/quotes'
import { displayQuoteStatus, moneyOrZero, summariseQuotes, type QuoteSummary } from '@/lib/quotes/summary'
import type { 
  Quote, 
  Invoice,
  QuoteWithDetails, 
  QuoteListItem,
  QuoteStatus,
  InvoiceLineItemInput
} from '@/types/invoices'

const EDITABLE_QUOTE_STATUSES: QuoteStatus[] = ['draft', 'sent', 'expired']

type QuoteAmountFields = {
  subtotal_amount?: number | string | null
  discount_amount?: number | string | null
  vat_amount?: number | string | null
  total_amount?: number | string | null
}

function normalizeQuoteAmountFields<T extends QuoteAmountFields>(quote: T): T {
  return {
    ...quote,
    subtotal_amount: moneyOrZero(quote.subtotal_amount),
    discount_amount: moneyOrZero(quote.discount_amount),
    vat_amount: moneyOrZero(quote.vat_amount),
    total_amount: moneyOrZero(quote.total_amount),
  }
}

function quoteCanBeEdited(status: QuoteStatus): boolean {
  return EDITABLE_QUOTE_STATUSES.includes(status)
}

// Quote validation schema
const CreateQuoteSchema = z.object({
  vendor_id: z.string().uuid('Invalid vendor ID'),
  quote_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format'),
  valid_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format'),
  reference: z.string().optional(),
  quote_discount_percentage: z.number().min(0).max(100).default(0),
  notes: z.string().optional(),
  internal_notes: z.string().optional()
})

// Quotes are hard deleted. The quotes table has no deleted_at or deleted_by column,
// so no read here filters on one: PostgREST answers a filter on a missing column
// with a 400, which took the whole Quotes list down (found 13 October 2026).

// Get quote summary
export async function getQuoteSummary() {
  try {
    const supabase = await createClient()
    
    // Check permissions
    const hasPermission = await checkUserPermission('invoices', 'view')
    if (!hasPermission) {
      return { error: 'You do not have permission to view quotes' }
    }

    // Get all quotes for summary
    const { data: quotes, error } = await supabase
      .from('quotes')
      .select('status, total_amount, valid_until')

    if (error) {
      console.error('Error fetching quote summary:', error)
      return { error: 'Failed to fetch quote summary' }
    }

    const summary = summariseQuotes(quotes || [], getTodayIsoDate())

    return { summary }
  } catch (error) {
    console.error('Error in getQuoteSummary:', error)
    return { error: 'An unexpected error occurred' }
  }
}

export async function getQuotes(status?: QuoteStatus) {
  try {
    const supabase = await createClient()
    
    const hasPermission = await checkUserPermission('invoices', 'view')
    if (!hasPermission) {
      return { error: 'You do not have permission to view quotes' }
    }

    let query = supabase
      .from('quotes')
      .select(`
        *,
        vendor:invoice_vendors(*),
        converted_invoice:invoices(id, invoice_number)
      `)
      .order('quote_date', { ascending: false })

    if (status) {
      query = query.eq('status', status)
    }

    const { data: quotes, error } = await query

    if (error) {
      console.error('Error fetching quotes:', error)
      return { error: 'Failed to fetch quotes' }
    }

    const visibleQuotes = quotes || []

    // Update expired status for sent quotes
    const today = getTodayIsoDate()
    const updatedQuotes = visibleQuotes.map(quote => ({
      ...normalizeQuoteAmountFields(quote),
      status: displayQuoteStatus(quote.status as QuoteStatus, quote.valid_until, today)
    }))

    return { quotes: updatedQuotes as QuoteWithDetails[] }
  } catch (error) {
    console.error('Error in getQuotes:', error)
    return { error: 'An unexpected error occurred' }
  }
}

/**
 * The Quotes page in one read: the list (optionally one status) and the summary figures.
 *
 * Every quote is read once with only the fields the list draws. The summary is totalled from the
 * stored rows before a lapsed sent quote is relabelled expired, so it matches getQuoteSummary
 * exactly. The status filter is applied to the status the list shows: a sent quote past its
 * valid-until date counts as expired, not sent. The Quotes page loads every quote once and
 * filters and pages in the browser, so changing the filter costs no round trip.
 */
export async function getQuotesPageData(
  status?: QuoteStatus
): Promise<{ quotes?: QuoteListItem[]; summary?: QuoteSummary; error?: string }> {
  try {
    const supabase = await createClient()

    const hasPermission = await checkUserPermission('invoices', 'view')
    if (!hasPermission) {
      return { error: 'You do not have permission to view quotes' }
    }

    // Paged so the list and summary see every quote, not just the newest 1,000: the status
    // filter runs here in memory, so a capped read could hide older matching quotes.
    let rows
    try {
      rows = await fetchAllRows(
        (from, to) =>
          supabase
            .from('quotes')
            .select(`
              id,
              quote_number,
              reference,
              quote_date,
              valid_until,
              status,
              total_amount,
              converted_to_invoice_id,
              vendor:invoice_vendors(id, name)
            `)
            .order('quote_date', { ascending: false })
            .order('id', { ascending: true })
            .range(from, to),
        { label: 'quotes page data' }
      )
    } catch (error) {
      console.error('Error fetching quotes page data:', error)
      return { error: 'Failed to fetch quotes' }
    }

    const today = getTodayIsoDate()
    const summary = summariseQuotes(rows, today)

    const quotes: QuoteListItem[] = rows
      .map((row) => {
        const vendor = Array.isArray(row.vendor) ? row.vendor[0] : row.vendor
        return {
          id: row.id,
          quote_number: row.quote_number,
          reference: row.reference ?? undefined,
          quote_date: row.quote_date,
          valid_until: row.valid_until,
          status: displayQuoteStatus(row.status as QuoteStatus, row.valid_until, today),
          total_amount: moneyOrZero(row.total_amount),
          converted_to_invoice_id: row.converted_to_invoice_id ?? undefined,
          vendor: vendor ? { id: vendor.id, name: vendor.name } : null,
        }
      })
      // Filtered on the status the list shows, so "Expired" lists lapsed sent quotes too and
      // "Sent" no longer lists quotes that show as expired.
      .filter((quote) => !status || quote.status === status)

    return { quotes, summary }
  } catch (error) {
    console.error('Error in getQuotesPageData:', error)
    return { error: 'An unexpected error occurred' }
  }
}

export async function getQuote(quoteId: string) {
  try {
    const supabase = await createClient()
    
    const hasPermission = await checkUserPermission('invoices', 'view')
    if (!hasPermission) {
      return { error: 'You do not have permission to view quotes' }
    }

    const { data: quote, error } = await supabase
      .from('quotes')
      .select(`
        *,
        vendor:invoice_vendors(*),
        line_items:quote_line_items(*),
        converted_invoice:invoices(id, invoice_number)
      `)
      .eq('id', quoteId)
      .single()

    if (error) {
      console.error('Error fetching quote:', error)
      return { error: 'Failed to fetch quote' }
    }

    if (!quote) {
      return { error: 'Quote not found' }
    }

    // Update expired status if needed
    const today = getTodayIsoDate()
    if (quote.status === 'sent' && quote.valid_until < today) {
      quote.status = 'expired' as QuoteStatus
    }

    return { quote: normalizeQuoteAmountFields(quote) as QuoteWithDetails }
  } catch (error) {
    console.error('Error in getQuote:', error)
    return { error: 'An unexpected error occurred' }
  }
}

export async function createQuote(formData: FormData) {
  try {
    const hasPermission = await checkUserPermission('invoices', 'create')
    if (!hasPermission) {
      return { error: 'You do not have permission to create quotes' }
    }

    // Parse and validate form data
    const validatedData = CreateQuoteSchema.parse({
      vendor_id: formData.get('vendor_id'),
      quote_date: formData.get('quote_date'),
      valid_until: formData.get('valid_until'),
      reference: formData.get('reference') || undefined,
      quote_discount_percentage: parseFloat(formData.get('quote_discount_percentage') as string) || 0,
      notes: formData.get('notes') || undefined,
      internal_notes: formData.get('internal_notes') || undefined
    })

    if (!isOnOrAfter(validatedData.valid_until, validatedData.quote_date)) {
      return { error: 'The valid until date cannot be before the quote date' }
    }

    // Parse and validate line items on the server: the form's checks can be bypassed.
    const parsedLines = parseLineItems(formData.get('line_items'))
    if (!parsedLines.success) {
      return { error: parsedLines.error }
    }
    const lineItems = parsedLines.lineItems

    const quote = await QuoteService.createQuote({
        vendor_id: validatedData.vendor_id,
        quote_date: validatedData.quote_date,
        valid_until: validatedData.valid_until,
        reference: validatedData.reference,
        quote_discount_percentage: validatedData.quote_discount_percentage,
        notes: validatedData.notes,
        internal_notes: validatedData.internal_notes,
        line_items: lineItems
      })

    await logAuditEvent({
      operation_type: 'create',
      resource_type: 'quote',
      resource_id: quote.id,
      operation_status: 'success',
      new_values: { 
        quote_number: quote.quote_number,
        vendor_id: quote.vendor_id,
        total_amount: quote.total_amount
      }
    })

    revalidatePath('/quotes')
    revalidateTag('dashboard', { expire: 0 })
    
    return { quote, success: true }
  } catch (error) {
    console.error('Error in createQuote:', error)
    if (error instanceof z.ZodError) {
      return { error: error.errors[0].message }
    }
    return { error: 'An unexpected error occurred' }
  }
}

export async function updateQuoteStatus(formData: FormData) {
  try {
    const supabase = await createClient()
    
    const hasPermission = await checkUserPermission('invoices', 'edit')
    if (!hasPermission) {
      return { error: 'You do not have permission to update quotes' }
    }

    const quoteId = formData.get('quoteId') as string
    const newStatus = formData.get('status') as QuoteStatus

    if (!quoteId || !newStatus) {
      return { error: 'Quote ID and status are required' }
    }

    // Get current quote
    const { data: currentQuote, error: fetchError } = await supabase
      .from('quotes')
      .select('id, quote_number, status, converted_to_invoice_id')
      .eq('id', quoteId)
      .single()

    if (fetchError || !currentQuote) {
      return { error: 'Quote not found' }
    }

    if (currentQuote.status === newStatus) {
      return { success: true }
    }

    if (!isQuoteStatusTransitionAllowed(currentQuote.status as QuoteStatus, newStatus)) {
      return { error: `Invalid quote status transition from ${currentQuote.status} to ${newStatus}` }
    }

    if (currentQuote.converted_to_invoice_id) {
      return { error: 'Converted quotes cannot have their status changed' }
    }

    // Update status
    const { data: updatedQuote, error: updateError } = await supabase
      .from('quotes')
      .update({
        status: newStatus,
        updated_at: new Date().toISOString()
      })
      .eq('id', quoteId)
      .eq('status', currentQuote.status)
      .select('id')
      .maybeSingle()

    if (updateError) {
      console.error('Error updating quote status:', updateError)
      return { error: 'Failed to update quote status' }
    }

    if (!updatedQuote) {
      return { error: 'Quote status changed before this update could be applied' }
    }

    await logAuditEvent({
      operation_type: 'update',
      resource_type: 'quote',
      resource_id: quoteId,
      operation_status: 'success',
      old_values: { status: currentQuote.status },
      new_values: { status: newStatus },
      additional_info: { quote_number: currentQuote.quote_number }
    })

    revalidatePath('/quotes')
    revalidatePath(`/quotes/${quoteId}`)
    revalidateTag('dashboard', { expire: 0 })
    
    return { success: true }
  } catch (error) {
    console.error('Error in updateQuoteStatus:', error)
    return { error: 'An unexpected error occurred' }
  }
}

export async function updateQuote(formData: FormData) {
  try {
    const supabase = await createClient()
    
    const hasPermission = await checkUserPermission('invoices', 'edit')
    if (!hasPermission) {
      return { error: 'You do not have permission to update quotes' }
    }

    const quoteId = formData.get('quote_id') as string
    if (!quoteId) {
      return { error: 'Quote ID is required' }
    }

    // Get current quote
    const { data: currentQuote, error: fetchError } = await supabase
      .from('quotes')
      .select(`
        id,
        status,
        vendor_id,
        quote_date,
        valid_until,
        reference,
        quote_discount_percentage,
        subtotal_amount,
        discount_amount,
        vat_amount,
        total_amount,
        converted_to_invoice_id,
        notes,
        internal_notes,
        line_items:quote_line_items(
          id,
          quote_id,
          catalog_item_id,
          description,
          quantity,
          unit_price,
          discount_percentage,
          vat_rate
        )
      `)
      .eq('id', quoteId)
      .single()

    if (fetchError || !currentQuote) {
      return { error: 'Quote not found' }
    }

    const currentStatus = currentQuote.status as QuoteStatus
    if (!quoteCanBeEdited(currentStatus) || currentQuote.converted_to_invoice_id) {
      return { error: 'Only draft, sent, or expired unconverted quotes can be edited' }
    }

    // Parse and validate form data
    const validatedData = CreateQuoteSchema.parse({
      vendor_id: formData.get('vendor_id'),
      quote_date: formData.get('quote_date'),
      valid_until: formData.get('valid_until'),
      reference: formData.get('reference') || undefined,
      quote_discount_percentage: parseFloat(formData.get('quote_discount_percentage') as string) || 0,
      notes: formData.get('notes') || undefined,
      internal_notes: formData.get('internal_notes') || undefined
    })

    if (!isOnOrAfter(validatedData.valid_until, validatedData.quote_date)) {
      return { error: 'The valid until date cannot be before the quote date' }
    }

    // Parse and validate line items on the server: the form's checks can be bypassed.
    const parsedLines = parseLineItems(formData.get('line_items'))
    if (!parsedLines.success) {
      return { error: parsedLines.error }
    }
    const lineItems = parsedLines.lineItems

    const totals = calculateInvoiceTotals(lineItems, validatedData.quote_discount_percentage)

    const previousQuoteValues = {
      vendor_id: currentQuote.vendor_id,
      quote_date: currentQuote.quote_date,
      valid_until: currentQuote.valid_until,
      reference: currentQuote.reference,
      quote_discount_percentage: currentQuote.quote_discount_percentage,
      subtotal_amount: moneyOrZero(currentQuote.subtotal_amount),
      discount_amount: moneyOrZero(currentQuote.discount_amount),
      vat_amount: moneyOrZero(currentQuote.vat_amount),
      total_amount: moneyOrZero(currentQuote.total_amount),
      notes: currentQuote.notes,
      internal_notes: currentQuote.internal_notes,
    }

    const previousLineItems = Array.isArray(currentQuote.line_items)
      ? currentQuote.line_items.map((item: any) => ({
          quote_id: quoteId,
          catalog_item_id: item.catalog_item_id || null,
          description: item.description,
          quantity: item.quantity,
          unit_price: item.unit_price,
          discount_percentage: item.discount_percentage,
          vat_rate: item.vat_rate
        }))
      : []

    const quoteUpdatePayload = {
      vendor_id: validatedData.vendor_id,
      quote_date: validatedData.quote_date,
      valid_until: validatedData.valid_until,
      reference: validatedData.reference,
      quote_discount_percentage: validatedData.quote_discount_percentage,
      subtotal_amount: totals.subtotalBeforeInvoiceDiscount,
      discount_amount: totals.invoiceDiscountAmount,
      vat_amount: totals.vatAmount,
      total_amount: totals.totalAmount,
      notes: validatedData.notes,
      internal_notes: validatedData.internal_notes,
      updated_at: new Date().toISOString()
    }

    // Update quote
    const { data: updatedQuote, error: updateError } = await supabase
      .from('quotes')
      .update(quoteUpdatePayload)
      .eq('id', quoteId)
      .in('status', EDITABLE_QUOTE_STATUSES)
      .is('converted_to_invoice_id', null)
      .select('id')
      .maybeSingle()

    if (updateError) {
      console.error('Error updating quote:', updateError)
      return { error: 'Failed to update quote' }
    }

    if (!updatedQuote) {
      return { error: 'Quote changed before this update could be applied' }
    }

    // Delete existing line items
    const { error: deleteError } = await supabase
      .from('quote_line_items')
      .delete()
      .eq('quote_id', quoteId)

    if (deleteError) {
      console.error('Error deleting line items:', deleteError)
      const { data: rolledBackQuote, error: rollbackQuoteError } = await supabase
        .from('quotes')
        .update({
          ...previousQuoteValues,
          updated_at: new Date().toISOString()
        })
        .eq('id', quoteId)
        .in('status', EDITABLE_QUOTE_STATUSES)
        .is('converted_to_invoice_id', null)
        .select('id')
        .maybeSingle()

      if (rollbackQuoteError) {
        console.error('Failed to roll back quote after line-item delete failure:', rollbackQuoteError)
      } else if (!rolledBackQuote) {
        console.error('Failed to roll back quote after line-item delete failure: quote no longer draft')
      }
      return { error: 'Failed to update line items' }
    }

    // Create new line items
    const lineItemsToInsert = lineItems.map(item => ({
      quote_id: quoteId,
      catalog_item_id: item.catalog_item_id || null,
      description: item.description,
      quantity: item.quantity,
      unit_price: item.unit_price,
      discount_percentage: item.discount_percentage,
      vat_rate: item.vat_rate
      // Note: subtotal_amount, discount_amount, vat_amount, and total_amount are GENERATED columns
      // and will be automatically calculated by the database
    }))

    const { error: lineItemsError } = await supabase
      .from('quote_line_items')
      .insert(lineItemsToInsert)

    if (lineItemsError) {
      console.error('Error creating line items:', lineItemsError)
      const { data: rolledBackQuote, error: rollbackQuoteError } = await supabase
        .from('quotes')
        .update({
          ...previousQuoteValues,
          updated_at: new Date().toISOString()
        })
        .eq('id', quoteId)
        .in('status', EDITABLE_QUOTE_STATUSES)
        .is('converted_to_invoice_id', null)
        .select('id')
        .maybeSingle()

      if (rollbackQuoteError) {
        console.error('Failed to roll back quote after line-item insert failure:', rollbackQuoteError)
      } else if (!rolledBackQuote) {
        console.error('Failed to roll back quote after line-item insert failure: quote no longer draft')
      }

      if (previousLineItems.length > 0) {
        const { error: rollbackLineItemsError } = await supabase
          .from('quote_line_items')
          .insert(previousLineItems)
        if (rollbackLineItemsError) {
          console.error('Failed to restore prior quote line items after insert failure:', rollbackLineItemsError)
        }
      }
      return { error: 'Failed to create quote line items' }
    }

    await logAuditEvent({
      operation_type: 'update',
      resource_type: 'quote',
      resource_id: quoteId,
      operation_status: 'success',
      old_values: { 
        total_amount: moneyOrZero(currentQuote.total_amount),
        vendor_id: currentQuote.vendor_id
      },
      new_values: { 
        total_amount: totals.totalAmount,
        vendor_id: validatedData.vendor_id
      }
    })

    revalidatePath('/quotes')
    revalidatePath(`/quotes/${quoteId}`)
    revalidateTag('dashboard', { expire: 0 })
    
    return { success: true }
  } catch (error) {
    console.error('Error in updateQuote:', error)
    if (error instanceof z.ZodError) {
      return { error: error.errors[0].message }
    }
    return { error: 'An unexpected error occurred' }
  }
}

// Delete quote
export async function deleteQuote(formData: FormData) {
  try {
    const supabase = await createClient()

    const hasPermission = await checkUserPermission('invoices', 'delete')
    if (!hasPermission) {
      return { error: 'You do not have permission to delete quotes' }
    }

    const quoteId = formData.get('quoteId') as string
    if (!quoteId) {
      return { error: 'Quote ID is required' }
    }

    // Check if quote can be deleted (only draft quotes)
    const { data: quote, error: fetchError } = await supabase
      .from('quotes')
      .select('id, status')
      .eq('id', quoteId)
      .single()

    if (fetchError || !quote) {
      return { error: 'Quote not found' }
    }

    if (quote.status !== 'draft') {
      return { error: 'Only draft quotes can be deleted' }
    }

    // One guarded delete. The line items go with the quote (quote_line_items.quote_id
    // is ON DELETE CASCADE), so a quote that was sent a moment ago keeps its lines:
    // the status guard fails and nothing is removed.
    const { data: deletedQuote, error: deleteError } = await supabase
      .from('quotes')
      .delete()
      .eq('id', quoteId)
      .eq('status', 'draft')
      .select('id')
      .maybeSingle()

    if (deleteError) {
      console.error('Error deleting quote:', deleteError)
      return { error: 'Failed to delete quote' }
    }

    if (!deletedQuote) {
      return { error: 'Quote is no longer deletable' }
    }

    await logAuditEvent({
      operation_type: 'delete',
      resource_type: 'quote',
      resource_id: quoteId,
      operation_status: 'success'
    })

    revalidatePath('/quotes')
    revalidateTag('dashboard', { expire: 0 })
    
    return { success: true }
  } catch (error) {
    console.error('Error in deleteQuote:', error)
    return { error: 'An unexpected error occurred' }
  }
}

export async function convertQuoteToInvoice(quoteId: string) {
  try {
    const supabase = await createClient()
    
    const hasPermission = await checkUserPermission('invoices', 'create')
    if (!hasPermission) {
      return { error: 'You do not have permission to convert quotes to invoices' }
    }

    // The invoice is due on the client's own payment terms, as every other invoice is; 30 days
    // only when the client has none set.
    const { data: quoteForTerms, error: termsError } = await supabase
      .from('quotes')
      .select('id, vendor:invoice_vendors(payment_terms)')
      .eq('id', quoteId)
      .maybeSingle()

    if (termsError) {
      console.error('Error loading quote for conversion:', termsError)
      return { error: 'Failed to convert quote to invoice' }
    }
    if (!quoteForTerms) {
      return { error: 'Quote not found' }
    }

    const vendorForTerms = (Array.isArray(quoteForTerms.vendor) ? quoteForTerms.vendor[0] : quoteForTerms.vendor) as
      | { payment_terms?: number | null }
      | null
    const paymentTerms = typeof vendorForTerms?.payment_terms === 'number' && vendorForTerms.payment_terms >= 0
      ? vendorForTerms.payment_terms
      : 30
    const invoiceDateIso = getTodayIsoDate()

    const { data: conversionResult, error: conversionError } = await supabase
      .rpc('convert_quote_to_invoice_atomic', {
        p_quote_id: quoteId,
        p_invoice_date: invoiceDateIso,
        p_due_date: addDaysIsoDate(invoiceDateIso, paymentTerms)
      })

    if (conversionError || !conversionResult) {
      const message = conversionError?.message || ''
      if (message.includes('Quote not found')) {
        return { error: 'Quote not found' }
      }
      if (message.includes('Only accepted quotes can be converted to invoices')) {
        return { error: 'Only accepted quotes can be converted to invoices' }
      }
      if (message.includes('This quote has already been converted to an invoice')) {
        return { error: 'This quote has already been converted to an invoice' }
      }
      if (message.includes('Quote has no line items')) {
        return { error: 'Quote has no line items and cannot be converted' }
      }
      if (message.includes('Quote conversion could not be finalized')) {
        return { error: 'Quote conversion could not be finalized. Please retry.' }
      }

      console.error('Error converting quote to invoice:', conversionError)
      return { error: 'Failed to convert quote to invoice' }
    }

    const conversion = conversionResult as {
      invoice?: Invoice
      quote_number?: string
    }
    const invoice = conversion.invoice

    if (!invoice?.id || !invoice.invoice_number) {
      console.error('Quote conversion returned an invalid payload:', conversionResult)
      return { error: 'Failed to convert quote to invoice' }
    }

    await logAuditEvent({
      operation_type: 'create',
      resource_type: 'invoice',
      resource_id: invoice.id,
      operation_status: 'success',
      additional_info: { 
        converted_from_quote: conversion.quote_number,
        invoice_number: invoice.invoice_number
      }
    })

    revalidatePath('/quotes')
    revalidatePath('/invoices')
    revalidateTag('dashboard', { expire: 0 })
    
    return { invoice, success: true }
  } catch (error) {
    console.error('Error in convertQuoteToInvoice:', error)
    return { error: 'An unexpected error occurred' }
  }
}
