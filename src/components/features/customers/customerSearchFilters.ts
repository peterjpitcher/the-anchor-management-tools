import { generatePhoneVariants } from '@/lib/utils'

/**
 * PostgREST splits an .or() filter on commas and gives `(`, `)` and `.` meaning, so a raw
 * search term is both a broken-query risk and a filter-injection one. Quoting the value and
 * escaping what PostgREST treats as special inside quotes makes the term inert.
 */
export function quoteOrFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function ilike(column: string, value: string): string {
  return `${column}.ilike.${quoteOrFilterValue(`%${value}%`)}`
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
  const first = quoteOrFilterValue(`%${words[0]}%`)
  const rest = quoteOrFilterValue(`%${words.slice(1).join(' ')}%`)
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
      ilike('mobile_number', variant),
      ilike('mobile_e164', variant),
    ])

    return Array.from(new Set(clauses)).join(',')
  }

  const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean)

  if (words.length === 1) {
    return [ilike('first_name', words[0]), ilike('last_name', words[0])].join(',')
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
    ilike('first_name', trimmed),
    ilike('last_name', trimmed),
    ilike('email', trimmed),
    ilike('mobile_number', trimmed),
  ]

  const words = trimmed.split(/\s+/).filter(Boolean)
  clauses.push(...buildFullNameClauses(words))

  // Only worth generating variants when the term looks like a phone number.
  if (/[0-9]/.test(trimmed) && trimmed.replace(/[^0-9]/g, '').length >= 5) {
    for (const variant of generatePhoneVariants(trimmed)) {
      clauses.push(ilike('mobile_number', variant))
    }
  }

  return Array.from(new Set(clauses)).join(',')
}
