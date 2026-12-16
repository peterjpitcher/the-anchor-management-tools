import { describe, expect, it } from 'vitest'
import {
  RULE_SUGGESTION_PARAM,
  parseRuleSuggestionParam,
  ruleSuggestionHref,
} from '@/app/(authenticated)/receipts/_components/ui/ruleSuggestionParam'

const SUGGESTION = {
  suggestedName: 'Tesco',
  matchDescription: 'TESCO',
  direction: 'out' as const,
  amountValue: 12.5,
  details: 'CARD PURCHASE TESCO',
  setVendorName: 'Tesco',
  setExpenseCategory: null,
}

describe('the rule suggestion carried to the Rules tab', () => {
  it('survives the trip through the address', () => {
    const href = ruleSuggestionHref(SUGGESTION)
    const raw = new URL(href, 'https://example.test').searchParams.get(RULE_SUGGESTION_PARAM)

    expect(href.startsWith('/receipts/rules?suggest=')).toBe(true)
    expect(parseRuleSuggestionParam(raw)).toEqual(SUGGESTION)
  })

  it.each([
    ['nothing', null],
    ['not JSON', 'not json'],
    ['a number', '5'],
    ['a missing field', JSON.stringify({ ...SUGGESTION, details: undefined })],
    ['a wrong direction', JSON.stringify({ ...SUGGESTION, direction: 'sideways' })],
    ['an unknown category', JSON.stringify({ ...SUGGESTION, setExpenseCategory: 'not a category' })],
  ])('refuses %s', (_name, raw) => {
    expect(parseRuleSuggestionParam(raw as string | null)).toBeNull()
  })
})
