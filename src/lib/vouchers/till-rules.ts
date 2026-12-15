// The till's rules on a voucher type (A14): which products or categories the voucher may come
// off, and on which days and at what times. They are held on `voucher_types` (till_* columns),
// chosen in AMS from the till's own product list, enforced by the till, and printed in words on
// the card and in the email. Empty lists and null times mean "no rule of that kind".

import { z } from 'zod'

/** What the database check allows for the stored words: 1 to 300 characters. */
export const TILL_RULES_TEXT_MAX = 300

/**
 * The most the words made from the rules run to. Shorter than the database allows because the
 * words are printed on the card, under "Before you order", beside the booking box and the two QR
 * codes: 160 characters is four lines there, and a longer list is cut to "and 4 more items".
 */
export const TILL_RULES_WORDS_MAX = 160

/** Shown when the till's product list cannot be read: the rules are never changed against nothing. */
export const TILL_PRODUCT_LIST_UNREADABLE =
  "The till's product list could not be read, so the rules cannot be changed now."

const MAX_PRODUCTS = 500
const MAX_CATEGORIES = 100

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time such as 12:00')

function unique<T>(values: T[]): boolean {
  return new Set(values).size === values.length
}

export const tillRulesInputSchema = z
  .object({
    productIds: z
      .array(z.string().uuid())
      .max(MAX_PRODUCTS)
      .refine(unique, 'A product is chosen twice'),
    categoryCodes: z
      .array(z.string().trim().min(1).max(80))
      .max(MAX_CATEGORIES)
      .refine(unique, 'A category is chosen twice'),
    weekdays: z
      .array(z.number().int().min(0).max(6))
      .max(7)
      .refine(unique, 'A day is chosen twice'),
    timeFrom: clockTime.nullable(),
    timeTo: clockTime.nullable(),
  })
  .refine((rules) => (rules.timeFrom === null) === (rules.timeTo === null), {
    message: 'Give both ends of the time window, or neither',
    path: ['timeTo'],
  })

export type TillRulesInput = z.infer<typeof tillRulesInputSchema>

/** What the till reads on a voucher item. `null` on the item means the type has no rules. */
export interface VoucherTillRules {
  productIds: string[]
  categoryCodes: string[]
  /** 0 Sunday to 6 Saturday. */
  weekdays: number[]
  /** `HH:MM` on the London clock, both or neither. */
  timeFrom: string | null
  timeTo: string | null
  /** The words printed on the card, written when the rules are saved. */
  text: string | null
}

/** The rule columns of `voucher_types`, as the database returns them. */
export interface VoucherTypeRulesRow {
  till_product_ids?: string[] | null
  till_category_codes?: string[] | null
  till_weekdays?: number[] | null
  till_time_from?: string | null
  till_time_to?: string | null
  till_rules_text?: string | null
}

/** The rule columns to select, for every query that reads them. */
export const VOUCHER_TYPE_RULE_COLUMNS =
  'till_product_ids, till_category_codes, till_weekdays, till_time_from, till_time_to, till_rules_text'

/** `HH:MM:SS` from a Postgres time column becomes `HH:MM`. */
function clock(value: string | null | undefined): string | null {
  if (!value) return null
  const match = /^(\d{2}:\d{2})/.exec(value)
  return match ? match[1] : null
}

/** True when no rule of any kind is set. */
export function hasNoRules(rules: Pick<VoucherTillRules, 'productIds' | 'categoryCodes' | 'weekdays' | 'timeFrom' | 'timeTo'>): boolean {
  return (
    rules.productIds.length === 0 &&
    rules.categoryCodes.length === 0 &&
    rules.weekdays.length === 0 &&
    rules.timeFrom === null &&
    rules.timeTo === null
  )
}

/** The rules on a voucher type row, or null when it has none (the printed terms only). */
export function rulesFromRow(row: VoucherTypeRulesRow | null | undefined): VoucherTillRules | null {
  if (!row) return null
  const rules: VoucherTillRules = {
    productIds: [...(row.till_product_ids ?? [])],
    categoryCodes: [...(row.till_category_codes ?? [])],
    weekdays: [...(row.till_weekdays ?? [])].sort((a, b) => a - b),
    timeFrom: clock(row.till_time_from),
    timeTo: clock(row.till_time_to),
    text: row.till_rules_text?.trim() ? row.till_rules_text.trim() : null,
  }
  return hasNoRules(rules) ? null : rules
}

/** The names the words use. A product or category not in these maps is counted, not named. */
export interface RuleNames {
  products: Record<string, string>
  categories: Record<string, string>
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

// Monday first, so Monday to Friday and Saturday and Sunday read as runs.
const DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0]

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

function daysInWords(weekdays: number[]): string {
  if (weekdays.length === 0) return 'Any day'
  if (weekdays.length === 7) return 'Any day'
  const chosen = new Set(weekdays)
  const runs: number[][] = []
  for (const day of DISPLAY_ORDER) {
    if (!chosen.has(day)) continue
    const last = runs[runs.length - 1]
    const previous = last ? last[last.length - 1] : null
    if (last && previous !== null && DISPLAY_ORDER.indexOf(day) === DISPLAY_ORDER.indexOf(previous) + 1) {
      last.push(day)
    } else {
      runs.push([day])
    }
  }
  const parts = runs.flatMap((run) =>
    run.length >= 3
      ? [`${WEEKDAY_NAMES[run[0]]} to ${WEEKDAY_NAMES[run[run.length - 1]]}`]
      : run.map((day) => WEEKDAY_NAMES[day])
  )
  return joinList(parts)
}

function timesInWords(from: string | null, to: string | null): string {
  if (from === null || to === null) return 'any time'
  return `${from} to ${to}`
}

function itemsInWords(rules: VoucherTillRules, names: RuleNames, limit: number): string | null {
  const named: string[] = []
  let others = 0
  for (const code of rules.categoryCodes) {
    const name = names.categories[code]
    if (name) named.push(name)
    else others += 1
  }
  for (const id of rules.productIds) {
    const name = names.products[id]
    if (name) named.push(name)
    else others += 1
  }
  if (named.length === 0 && others === 0) return null

  const build = (shown: string[], hidden: number): string => {
    const list = [...shown]
    if (hidden > 0) list.push(hidden === 1 ? '1 more item' : `${hidden} more items`)
    return `Only on: ${joinList(list)}.`
  }

  let shown = named
  let hidden = others
  let text = build(shown, hidden)
  while (text.length > limit && shown.length > 0) {
    shown = shown.slice(0, -1)
    hidden += 1
    text = build(shown, hidden)
  }
  return text
}

/**
 * The rules as a short sentence for the card, the email and the types page, for example
 * "Only on: Starters and Mains. Monday to Friday, 12:00 to 15:00.". Names come from the till's
 * product list. Always at most TILL_RULES_WORDS_MAX (160) characters (a long list is cut to "and 4 more items").
 * Returns null when there are no rules.
 */
export function rulesInWords(
  rules: Pick<VoucherTillRules, 'productIds' | 'categoryCodes' | 'weekdays' | 'timeFrom' | 'timeTo'>,
  names: RuleNames
): string | null {
  if (hasNoRules(rules)) return null
  const full: VoucherTillRules = { ...rules, text: null }
  const when = `${daysInWords(rules.weekdays)}, ${timesInWords(rules.timeFrom, rules.timeTo)}.`
  const itemLimit = TILL_RULES_WORDS_MAX - when.length - 1
  const items = itemsInWords(full, names, itemLimit)
  const sentence = [items ?? 'Any item.', when].join(' ')
  return sentence.length <= TILL_RULES_WORDS_MAX ? sentence : sentence.slice(0, TILL_RULES_WORDS_MAX)
}

// ---------------------------------------------------------------------------
// What a voucher takes off (L15 part C). Without an offer a voucher is its printed value in money.
// With one, the till reads `offer` from the live voucher type and it decides the worth.
// ---------------------------------------------------------------------------

const MAX_OFFER_ITEMS = 50

/** What the till reads on a voucher item as `offer`. `null` on the item means "its value, as printed". */
export interface VoucherOffer {
  kind: 'free' | 'percent'
  /** percent only, a whole number 1 to 100; null for free. */
  percent: number | null
  /** The most units it covers, 1 to 50: required for free; null for percent means no limit. */
  maxItems: number | null
  /** free only: one extra unit (a mixer) of `productIds` comes free with each free unit whose category is in `withCategoryCodes`. */
  extra: { withCategoryCodes: string[]; productIds: string[] } | null
}

/** The offer columns of `voucher_types`, as the database returns them. Rows from before the migration lack them. */
export interface VoucherTypeOfferRow {
  till_offer_kind?: string | null
  till_offer_percent?: number | null
  till_offer_max_items?: number | null
  till_extra_with_category_codes?: string[] | null
  till_extra_product_ids?: string[] | null
  till_rules_printed?: boolean | null
}

/** The offer columns to select, for every query that reads them. */
export const VOUCHER_TYPE_OFFER_COLUMNS =
  'till_offer_kind, till_offer_percent, till_offer_max_items, till_extra_with_category_codes, till_extra_product_ids'

/**
 * The offer on a voucher type row, or null when it has none (the value as printed). A row without
 * the columns (before the migration) or with a kind the code does not know, or one that breaks the
 * contract, gives null: the till then treats the voucher exactly as it always did.
 */
export function offerFromRow(row: VoucherTypeOfferRow | null | undefined): VoucherOffer | null {
  if (!row) return null
  const kind = row.till_offer_kind
  const maxItems = row.till_offer_max_items ?? null
  const percent = row.till_offer_percent ?? null
  const categories = [...(row.till_extra_with_category_codes ?? [])]
  const products = [...(row.till_extra_product_ids ?? [])]
  const hasExtra = categories.length > 0 && products.length > 0

  if (kind === 'free') {
    if (maxItems === null) return null
    return {
      kind: 'free',
      percent: null,
      maxItems,
      extra: hasExtra ? { withCategoryCodes: categories, productIds: products } : null,
    }
  }
  if (kind === 'percent') {
    if (percent === null) return null
    return { kind: 'percent', percent, maxItems, extra: null }
  }
  return null
}

/** Whether the card and the email print the rules words. Anything but an explicit false prints them. */
export function rulesArePrinted(row: Pick<VoucherTypeOfferRow, 'till_rules_printed'> | null | undefined): boolean {
  return row?.till_rules_printed !== false
}

/**
 * The rules words the card prints, by voucher type id: the stored words, or none for a type set
 * not to print its rules. The till and the types page read the words from the type itself.
 */
export function printedRulesByType(
  rows: Array<{ id: string; till_rules_text: string | null; till_rules_printed?: boolean | null }>
): Record<string, string | null> {
  const printed: Record<string, string | null> = {}
  for (const row of rows) printed[row.id] = rulesArePrinted(row) ? row.till_rules_text : null
  return printed
}

function unitsInWords(count: number): string {
  return count === 1 ? '1 item' : `${count} items`
}

/** The offer in plain words for the types page and the form, or null when the value is as printed. */
export function offerInWords(offer: VoucherOffer | null): string | null {
  if (!offer) return null
  if (offer.kind === 'free') {
    const base = `${unitsInWords(offer.maxItems ?? 1)} free`
    return offer.extra ? `${base}, with a mixer` : base
  }
  const base = `${offer.percent ?? 0}% off`
  return offer.maxItems === null ? base : `${base} up to ${unitsInWords(offer.maxItems)}`
}

/** What the Till rules form and the action send for an offer. */
export const offerInputSchema = z
  .object({
    kind: z.enum(['free', 'percent']),
    percent: z.number().int().min(1).max(100).nullable(),
    maxItems: z.number().int().min(1).max(MAX_OFFER_ITEMS).nullable(),
    extra: z
      .object({
        withCategoryCodes: z
          .array(z.string().trim().min(1).max(80))
          .min(1, 'Choose the categories the mixer goes with')
          .max(MAX_CATEGORIES)
          .refine(unique, 'A category is chosen twice'),
        productIds: z
          .array(z.string().uuid())
          .min(1, 'Choose the mixer products')
          .max(MAX_PRODUCTS)
          .refine(unique, 'A product is chosen twice'),
      })
      .nullable(),
  })
  .superRefine((offer, ctx) => {
    if (offer.kind === 'free') {
      if (offer.maxItems === null) ctx.addIssue({ code: 'custom', message: 'Say how many items are free', path: ['maxItems'] })
      if (offer.percent !== null) ctx.addIssue({ code: 'custom', message: 'Free items have no percentage', path: ['percent'] })
    } else {
      if (offer.percent === null) ctx.addIssue({ code: 'custom', message: 'Give the percentage', path: ['percent'] })
      if (offer.extra !== null) ctx.addIssue({ code: 'custom', message: 'Only free items can have a free mixer', path: ['extra'] })
    }
  })

export type OfferInput = z.infer<typeof offerInputSchema>

/** All five offer columns for a write. Every write of the offer sets every column, so a switch from one kind to another cannot trip a check. */
export function offerColumns(offer: OfferInput | null): {
  till_offer_kind: 'free' | 'percent' | null
  till_offer_percent: number | null
  till_offer_max_items: number | null
  till_extra_with_category_codes: string[]
  till_extra_product_ids: string[]
} {
  if (!offer) {
    return {
      till_offer_kind: null,
      till_offer_percent: null,
      till_offer_max_items: null,
      till_extra_with_category_codes: [],
      till_extra_product_ids: [],
    }
  }
  return {
    till_offer_kind: offer.kind,
    till_offer_percent: offer.kind === 'percent' ? offer.percent : null,
    till_offer_max_items: offer.maxItems,
    till_extra_with_category_codes: offer.kind === 'free' && offer.extra ? offer.extra.withCategoryCodes : [],
    till_extra_product_ids: offer.kind === 'free' && offer.extra ? offer.extra.productIds : [],
  }
}
