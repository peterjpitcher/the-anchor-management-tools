import type { AIUsageBreakdown } from '@/app/actions/receipts'
import type { ReceiptStatChip } from './ReceiptStatStrip'

/** OpenAI charges in US dollars, and the figure is stored as charged. It is not pounds. */
export function formatUsd(value: number): string {
  const amount = value ?? 0
  // Under a cent the figure would read "US$0.00" for a month that did cost something.
  const digits = amount > 0 && amount < 0.01 ? 4 : 2
  return new Intl.NumberFormat('en-GB', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amount)
}

/** The receipts AI spend as a chip. "?" when the figure could not be read, never $0. */
export function aiSpendChip(breakdown: AIUsageBreakdown | null | undefined, totalCost: number): ReceiptStatChip {
  if (!breakdown) {
    return { id: 'ai-spend', label: 'AI spend (US dollars)', value: '?', hint: 'Could not load', tone: 'danger' }
  }
  return {
    id: 'ai-spend',
    label: 'AI spend (US dollars)',
    value: formatUsd(totalCost),
    hint: breakdown.total_calls === 0 ? 'No spend yet' : `This month ${formatUsd(breakdown.this_month_cost)}, receipts only`,
  }
}
