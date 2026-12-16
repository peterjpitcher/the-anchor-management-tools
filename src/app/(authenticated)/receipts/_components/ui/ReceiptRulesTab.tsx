'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { useMemo } from 'react'
import type { ReceiptRulesPageData } from '@/app/actions/receipts'
import { ReceiptRules } from './ReceiptRules'
import { RULE_SUGGESTION_PARAM, parseRuleSuggestionParam } from './ruleSuggestionParam'

interface ReceiptRulesTabProps {
  data: Pick<ReceiptRulesPageData, 'rules' | 'ruleConflicts' | 'ruleSuggestions' | 'suggestionsTotal'>
  canGovernRules: boolean
}

/**
 * The Rules tab body. A server page cannot hand ReceiptRules its callbacks, so this wrapper does.
 * A suggestion arrives in the address (`?suggest=`) from the Receipts list; it prefills the New
 * Rule form once, and applying or dismissing it takes it out of the address again.
 */
export function ReceiptRulesTab({ data, canGovernRules }: ReceiptRulesTabProps): React.JSX.Element {
  const router = useRouter()
  const searchParams = useSearchParams()
  const raw = searchParams.get(RULE_SUGGESTION_PARAM)
  const pendingSuggestion = useMemo(() => parseRuleSuggestionParam(raw), [raw])

  function clearSuggestion(): void {
    const params = new URLSearchParams(searchParams.toString())
    params.delete(RULE_SUGGESTION_PARAM)
    const query = params.toString()
    router.replace(`/receipts/rules${query ? `?${query}` : ''}`, { scroll: false })
  }

  return (
    <ReceiptRules
      rules={data.rules}
      ruleConflicts={data.ruleConflicts}
      ruleSuggestions={data.ruleSuggestions}
      suggestionsTotal={data.suggestionsTotal}
      canGovernRules={canGovernRules}
      pendingSuggestion={pendingSuggestion}
      onApplySuggestion={clearSuggestion}
      onDismissSuggestion={clearSuggestion}
      defaultOpen
    />
  )
}
