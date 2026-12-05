import { describe, it, expect } from 'vitest'

import {
  TILL_RULES_TEXT_MAX,
  TILL_RULES_WORDS_MAX,
  rulesFromRow,
  rulesInWords,
  tillRulesInputSchema,
  type RuleNames,
} from '../till-rules'

const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'

const names: RuleNames = {
  products: { [P1]: 'Made-up Pie', [P2]: 'Made-up Pudding' },
  categories: { starters: 'Starters', mains: 'Mains' },
}

const none = { productIds: [], categoryCodes: [], weekdays: [], timeFrom: null, timeTo: null }

describe('tillRulesInputSchema', () => {
  it('accepts good rules and empty rules', () => {
    expect(
      tillRulesInputSchema.safeParse({ ...none, productIds: [P1], categoryCodes: ['mains'], weekdays: [1, 5], timeFrom: '12:00', timeTo: '15:00' }).success
    ).toBe(true)
    expect(tillRulesInputSchema.safeParse(none).success).toBe(true)
  })

  it.each([
    ['a product twice', { productIds: [P1, P1] }],
    ['a product that is not a uuid', { productIds: ['pie'] }],
    ['a category twice', { categoryCodes: ['mains', 'mains'] }],
    ['a blank category', { categoryCodes: ['  '] }],
    ['a weekday of 7', { weekdays: [7] }],
    ['a weekday of -1', { weekdays: [-1] }],
    ['a weekday twice', { weekdays: [2, 2] }],
    ['a time with one end', { timeFrom: '12:00' }],
    ['a time with the other end only', { timeTo: '15:00' }],
    ['a time that is not a time', { timeFrom: '25:00', timeTo: '26:00' }],
    ['a time with seconds', { timeFrom: '12:00:00', timeTo: '15:00:00' }],
  ])('refuses %s', (_label, change) => {
    expect(tillRulesInputSchema.safeParse({ ...none, ...change }).success).toBe(false)
  })

  it('refuses more than 500 products and more than 100 categories', () => {
    const many = Array.from({ length: 501 }, (_v, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect(tillRulesInputSchema.safeParse({ ...none, productIds: many }).success).toBe(false)
    const codes = Array.from({ length: 101 }, (_v, i) => `c${i}`)
    expect(tillRulesInputSchema.safeParse({ ...none, categoryCodes: codes }).success).toBe(false)
  })

  it('allows a window that runs past midnight', () => {
    expect(tillRulesInputSchema.safeParse({ ...none, timeFrom: '22:00', timeTo: '02:00' }).success).toBe(true)
  })
})

describe('rulesFromRow', () => {
  it('is null for a type with no rules, however the row shows it', () => {
    expect(rulesFromRow(null)).toBeNull()
    expect(rulesFromRow({})).toBeNull()
    expect(
      rulesFromRow({ till_product_ids: [], till_category_codes: [], till_weekdays: [], till_time_from: null, till_time_to: null, till_rules_text: null })
    ).toBeNull()
  })

  it('reads the columns, trims the times to HH:MM and sorts the days', () => {
    expect(
      rulesFromRow({
        till_product_ids: [P1],
        till_category_codes: ['mains'],
        till_weekdays: [5, 1, 3],
        till_time_from: '12:00:00',
        till_time_to: '15:30:00',
        till_rules_text: ' Only on: Mains. ',
      })
    ).toEqual({
      productIds: [P1],
      categoryCodes: ['mains'],
      weekdays: [1, 3, 5],
      timeFrom: '12:00',
      timeTo: '15:30',
      text: 'Only on: Mains.',
    })
  })

  it('keeps a rule that is only a day', () => {
    expect(rulesFromRow({ till_weekdays: [0] })?.weekdays).toEqual([0])
  })
})

describe('rulesInWords', () => {
  it('is null when there are no rules', () => {
    expect(rulesInWords(none, names)).toBeNull()
  })

  it('words items, days and times', () => {
    expect(
      rulesInWords({ ...none, categoryCodes: ['starters', 'mains'], weekdays: [1, 2, 3, 4, 5], timeFrom: '12:00', timeTo: '15:00' }, names)
    ).toBe('Only on: Starters and Mains. Monday to Friday, 12:00 to 15:00.')
  })

  it('lists products by name beside categories', () => {
    expect(rulesInWords({ ...none, categoryCodes: ['mains'], productIds: [P1, P2] }, names)).toBe(
      'Only on: Mains, Made-up Pie and Made-up Pudding. Any day, any time.'
    )
  })

  it('says Any day and any time when those are unset', () => {
    expect(rulesInWords({ ...none, productIds: [P1] }, names)).toBe('Only on: Made-up Pie. Any day, any time.')
  })

  it('says Any item when only a day or time is set', () => {
    expect(rulesInWords({ ...none, weekdays: [6, 0] }, names)).toBe('Any item. Saturday and Sunday, any time.')
    expect(rulesInWords({ ...none, timeFrom: '17:00', timeTo: '19:00' }, names)).toBe('Any item. Any day, 17:00 to 19:00.')
  })

  it('reads every day as Any day and a Sunday to Tuesday run in the order of the week', () => {
    expect(rulesInWords({ ...none, weekdays: [0, 1, 2, 3, 4, 5, 6] }, names)).toBe('Any item. Any day, any time.')
    expect(rulesInWords({ ...none, weekdays: [0, 2, 3, 4] }, names)).toBe('Any item. Tuesday to Thursday and Sunday, any time.')
  })

  it('counts an item the till no longer lists instead of naming it', () => {
    const gone = '33333333-3333-4333-8333-333333333333'
    expect(rulesInWords({ ...none, productIds: [P1, gone] }, names)).toBe('Only on: Made-up Pie and 1 more item. Any day, any time.')
  })

  it('cuts a long list to fit the card', () => {
    const many: Record<string, string> = {}
    const ids = Array.from({ length: 60 }, (_v, i) => {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
      many[id] = `Made-up Dish Number ${i}`
      return id
    })
    const text = rulesInWords({ ...none, productIds: ids, weekdays: [1, 2, 3, 4, 5], timeFrom: '12:00', timeTo: '15:00' }, { products: many, categories: {} })
    expect(text).not.toBeNull()
    expect((text as string).length).toBeLessThanOrEqual(TILL_RULES_WORDS_MAX)
    expect(TILL_RULES_WORDS_MAX).toBeLessThanOrEqual(TILL_RULES_TEXT_MAX)
    expect(text).toMatch(/more items\. Monday to Friday, 12:00 to 15:00\.$/)
  })

  it('never prints undefined, NaN or null', () => {
    const text = rulesInWords({ ...none, productIds: [P1], weekdays: [1], timeFrom: '12:00', timeTo: '15:00' }, names) as string
    expect(text).not.toMatch(/undefined|NaN|null|Invalid Date/)
  })
})
