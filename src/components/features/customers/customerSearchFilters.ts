import { generatePhoneVariants } from '@/lib/utils'

/**
 * PostgREST splits an .or() filter on commas and gives `(`, `)` and `.` meaning, so a raw
 * search term is both a broken-query risk and a filter-injection one. Quoting the value and
 * escaping what PostgREST treats as special inside quotes makes the term inert.
 */
export function quoteOrFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** `%value%`, quoted for an .or() filter. Column names stay written out so the query guard can read them. */
function contains(value: string): string {
  return quoteOrFilterValue(`%${value}%`)
}

export function isPhoneSearchTerm(term: string): boolean {
  return /^[0-9\s\-+()]+$/.test(term.trim())
}

/**
 * "John Smith" (or "Smith John") as first and last name. The first word is one name and the
 * rest the other, so a multi-part surname ("Adam Lloyd Jones") stays together. Empty for a
 * single word.
 */
function buildFullNameClauses(words: string[]): string[] {
  if (words.length < 2) return []
  const first = contains(words[0])
  const rest = contains(words.slice(1).join(' '))
  return [
    `and(first_name.ilike.${first},last_name.ilike.${rest})`,
    `and(first_name.ilike.${rest},last_name.ilike.${first})`,
  ]
}

/** The merge picker's filter: a phone search, or a name search across first and last name. */
export function buildCustomerSearchFilter(term: string): string {
  const trimmed = term.trim()

  if (isPhoneSearchTerm(trimmed)) {
    const variants = generatePhoneVariants(trimmed, { defaultCountryCode: '44' })
    const clauses = variants.flatMap((variant) => [
      `mobile_number.ilike.${contains(variant)}`,
      `mobile_e164.ilike.${contains(variant)}`,
    ])

    return Array.from(new Set(clauses)).join(',')
  }

  const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean)

  if (words.length === 1) {
    return `first_name.ilike.${contains(words[0])},last_name.ilike.${contains(words[0])}`
  }

  return buildFullNameClauses(words).join(',')
}

/**
 * The customer list's filter: name, email and phone.
 *
 * The whole term is matched against each column, so a partial email or number still finds
 * the customer. A term of two or more words also matches first name plus last name in either
 * order, so "John Smith" finds John Smith (matched against one column at a time it found
 * nobody). Numbers are stored E.164 (+447...), so a number typed the way a customer says it
 * (07...) also gets its phone variants.
 */
export function buildCustomerListSearchFilter(term: string): string {
  const trimmed = term.trim()
  if (!trimmed) return ''

  const clauses = [
    `first_name.ilike.${contains(trimmed)}`,
    `last_name.ilike.${contains(trimmed)}`,
    `email.ilike.${contains(trimmed)}`,
    `mobile_number.ilike.${contains(trimmed)}`,
  ]

  const words = trimmed.split(/\s+/).filter(Boolean)
  clauses.push(...buildFullNameClauses(words))

  // Only worth generating variants when the term looks like a phone number.
  if (/[0-9]/.test(trimmed) && trimmed.replace(/[^0-9]/g, '').length >= 5) {
    for (const variant of generatePhoneVariants(trimmed)) {
      clauses.push(`mobile_number.ilike.${contains(variant)}`)
    }
  }

  return Array.from(new Set(clauses)).join(',')
}
