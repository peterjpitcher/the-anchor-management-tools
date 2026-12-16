'use client'

import { Alert, Button, LinkButton } from '@/ds'
import type { ClassificationRuleSuggestion } from '@/app/actions/receipts'
import { ruleSuggestionHref } from './ruleSuggestionParam'

interface RuleSuggestionCardProps {
  suggestion: ClassificationRuleSuggestion
  onDismiss: () => void
}

/**
 * What the list offers after someone classifies a payment by hand: make a rule so the next
 * one is tagged for them. The New Rule form now lives on the Rules tab, so "Set up rule" opens
 * that tab with the form prefilled from this suggestion.
 */
export function RuleSuggestionCard({ suggestion, onDismiss }: RuleSuggestionCardProps): React.JSX.Element {
  return (
    <Alert
      tone="success"
      size="sm"
      role="status"
      title={`Suggestion ready for ${suggestion.setVendorName ?? suggestion.setExpenseCategory ?? 'this payment'}`}
    >
      <p>Set up a rule to tag similar transactions for you next time.</p>
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          Dismiss
        </Button>
        <LinkButton size="sm" variant="secondary" href={ruleSuggestionHref(suggestion)}>
          Set up rule
        </LinkButton>
      </div>
    </Alert>
  )
}
