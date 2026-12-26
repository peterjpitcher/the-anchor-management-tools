import { z } from 'zod'
import type { InvoiceLineItemInput } from '@/types/invoices'

function toNumber(value: unknown): unknown {
  if (typeof value === 'string' && value.trim() !== '') return Number(value)
  return value
}

/**
 * One quote line as the server accepts it. Mirrors the rules the invoice line form enforces:
 * a description, a quantity above zero, no negative price, a discount from 0 to 100% and a VAT
 * rate from 0 to 100%.
 */
export const QuoteLineItemSchema = z.object({
  catalog_item_id: z
    .union([z.string().uuid('Invalid catalogue item'), z.literal(''), z.null()])
    .optional()
    .transform((value) => value || undefined),
  description: z
    .string({ message: 'Each line item needs a description' })
    .trim()
    .min(1, 'Each line item needs a description')
    .max(1000, 'A line item description can be at most 1,000 characters'),
  quantity: z.preprocess(
    toNumber,
    z.number({ message: 'Quantity must be a number' }).finite().gt(0, 'Quantity must be more than 0')
  ),
  unit_price: z.preprocess(
    toNumber,
    z.number({ message: 'Unit price must be a number' }).finite().min(0, 'Unit price cannot be negative')
  ),
  discount_percentage: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? 0 : toNumber(value)),
    z
      .number({ message: 'Discount must be a number' })
      .finite()
      .min(0, 'Discount cannot be negative')
      .max(100, 'Discount cannot be more than 100%')
  ),
  vat_rate: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? 0 : toNumber(value)),
    z
      .number({ message: 'VAT rate must be a number' })
      .finite()
      .min(0, 'VAT rate cannot be negative')
      .max(100, 'VAT rate cannot be more than 100%')
  ),
})

export const QuoteLineItemsSchema = z
  .array(QuoteLineItemSchema, { message: 'Invalid line items data' })
  .min(1, 'At least one line item is required')

/**
 * Parses the `line_items` JSON a quote form posts. Returns the cleaned lines, or a plain error
 * naming the first problem (with its line number when there is more than one line).
 */
export function parseQuoteLineItems(
  json: string | null | undefined
): { lineItems: InvoiceLineItemInput[]; error?: undefined } | { lineItems?: undefined; error: string } {
  if (!json) return { error: 'Line items are required' }

  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return { error: 'Invalid line items data' }
  }

  const parsed = QuoteLineItemsSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const lineIndex = typeof issue?.path[0] === 'number' ? issue.path[0] : null
    const message = issue?.message ?? 'Invalid line items data'
    return {
      error: lineIndex !== null && Array.isArray(raw) && raw.length > 1 ? `Line ${lineIndex + 1}: ${message}` : message,
    }
  }

  return {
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

type OrderableQuoteLine = { display_order?: number | null; created_at?: string | null; id?: string | null }

/**
 * Quote lines in the order they were entered: display_order, then created_at and id for lines
 * saved before the column existed. PostgREST gives embedded rows in no promised order, so every
 * read that shows or copies quote lines sorts them with this.
 */
export function sortQuoteLineItems<T extends OrderableQuoteLine>(lines: readonly T[] | null | undefined): T[] {
  return [...(lines ?? [])].sort((a, b) =>
    (a.display_order ?? 0) - (b.display_order ?? 0)
    || String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''))
    || String(a.id ?? '').localeCompare(String(b.id ?? ''))
  )
}
