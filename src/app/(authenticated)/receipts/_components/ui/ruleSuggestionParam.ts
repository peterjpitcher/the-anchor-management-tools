import type { ClassificationRuleSuggestion } from '@/app/actions/receipts'
import { receiptExpenseCategorySchema } from '@/lib/validation'

/** The query parameter that carries a rule suggestion from the Receipts list to the Rules tab. */
export const RULE_SUGGESTION_PARAM = 'suggest'

/** The address of the Rules tab with the suggestion ready to prefill the New Rule form. */
export function ruleSuggestionHref(suggestion: ClassificationRuleSuggestion): string {
  return `/receipts/rules?${RULE_SUGGESTION_PARAM}=${encodeURIComponent(JSON.stringify(suggestion))}`
}

/**
 * Reads a suggestion back from the address. Anything that is not exactly the shape a suggestion
 * has gives null: the address is typed or pasted by people, so it is never trusted.
 */
export function parseRuleSuggestionParam(raw: string | null | undefined): ClassificationRuleSuggestion | null {
  if (!raw) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>

  const text = (field: string): string | null | undefined =>
    record[field] === null ? null : typeof record[field] === 'string' ? (record[field] as string) : undefined

  const suggestedName = text('suggestedName')
  const matchDescription = text('matchDescription')
  const details = text('details')
  const setVendorName = text('setVendorName')
  const rawCategory = record.setExpenseCategory
  const direction = record.direction
  const amountValue = record.amountValue

  if (typeof suggestedName !== 'string' || typeof details !== 'string') return null
  if (matchDescription === undefined || setVendorName === undefined) return null
  if (direction !== 'in' && direction !== 'out') return null
  if (typeof amountValue !== 'number' || !Number.isFinite(amountValue)) return null

  let setExpenseCategory: ClassificationRuleSuggestion['setExpenseCategory'] = null
  if (rawCategory !== null && rawCategory !== undefined) {
    const parsed = receiptExpenseCategorySchema.safeParse(rawCategory)
    if (!parsed.success) return null
    setExpenseCategory = parsed.data
  }

  return { suggestedName, matchDescription, direction, amountValue, details, setVendorName, setExpenseCategory }
}
