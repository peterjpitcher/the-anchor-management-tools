import { z } from 'zod'
import type { InvoiceLineItemInput } from '@/types/invoices'

/**
 * Server-side rules for the lines of an invoice, quote or recurring invoice. The forms
 * check some of this in the browser, but a server action can be called directly (agents
 * through MCP, a stale tab), so every write path parses its lines through here.
 */

/** The UK VAT rates the business charges: zero, reduced and standard. */
export const ALLOWED_VAT_RATES = [0, 5, 20] as const

function hasAtMostTwoDecimals(value: number): boolean {
  return Math.abs(value * 100 - Math.round(value * 100)) < 1e-6
}

export const LineItemInputSchema = z.object({
  catalog_item_id: z.preprocess(
    (value) => (value ? value : undefined),
    z.string().uuid('Invalid catalogue item').optional()
  ),
  description: z
    .string({ invalid_type_error: 'Every line needs a description' })
    .trim()
    .min(1, 'Every line needs a description')
    .max(2000, 'A line description must be 2,000 characters or fewer'),
  quantity: z.coerce
    .number({ invalid_type_error: 'Quantity must be a number' })
    .finite('Quantity must be a number')
    .gt(0, 'Quantity must be greater than zero'),
  unit_price: z.coerce
    .number({ invalid_type_error: 'Unit price must be a number' })
    .finite('Unit price must be a number')
    .min(0, 'Unit price cannot be negative')
    .refine(hasAtMostTwoDecimals, 'Unit price must be in pounds and pence (at most 2 decimal places)'),
  discount_percentage: z.preprocess(
    (value) => (value === null || value === undefined || value === '' ? 0 : value),
    z.coerce
      .number({ invalid_type_error: 'Line discount must be a number' })
      .min(0, 'Line discount must be between 0 and 100%')
      .max(100, 'Line discount must be between 0 and 100%')
  ),
  vat_rate: z.coerce
    .number({ invalid_type_error: 'VAT rate must be a number' })
    .refine(
      (value) => (ALLOWED_VAT_RATES as readonly number[]).includes(value),
      `VAT rate must be one of ${ALLOWED_VAT_RATES.map((rate) => `${rate}%`).join(', ')}`
    ),
})

export const LineItemsSchema = z
  .array(LineItemInputSchema, { invalid_type_error: 'Invalid line items data' })
  .min(1, 'At least one line item is required')

export type LineItemsParseResult =
  | { success: true; lineItems: InvoiceLineItemInput[] }
  | { success: false; error: string }

/**
 * Parses line items from a form's JSON string (or an already-parsed array) and returns
 * them normalised, or the first problem as a message staff can act on.
 */
export function parseLineItems(raw: unknown): LineItemsParseResult {
  let value = raw
  if (typeof raw === 'string') {
    if (!raw.trim()) return { success: false, error: 'Line items are required' }
    try {
      value = JSON.parse(raw)
    } catch {
      return { success: false, error: 'Invalid line items data' }
    }
  }
  if (value === null || value === undefined) {
    return { success: false, error: 'Line items are required' }
  }

  const parsed = LineItemsSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.errors[0]
    const lineIndex = typeof issue?.path?.[0] === 'number' ? issue.path[0] : null
    const message = issue?.message || 'Invalid line items data'
    return {
      success: false,
      error: lineIndex === null ? message : `Line ${lineIndex + 1}: ${message}`,
    }
  }

  return {
    success: true,
    lineItems: parsed.data.map((item) => ({
      catalog_item_id: item.catalog_item_id,
      description: item.description,
      quantity: item.quantity,
      unit_price: item.unit_price,
      discount_percentage: item.discount_percentage,
      vat_rate: item.vat_rate,
    })),
  }
}

/** A due date (or valid-until date) may not come before the document's own date. */
export function isOnOrAfter(laterIso: string, earlierIso: string): boolean {
  return String(laterIso).slice(0, 10) >= String(earlierIso).slice(0, 10)
}
