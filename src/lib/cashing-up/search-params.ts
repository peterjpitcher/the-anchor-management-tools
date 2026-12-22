// src/lib/cashing-up/search-params.ts
//
// Checks for the cashing-up pages' URL parameters, so a hand-typed or stale value falls back to
// the page's default instead of reaching the queries.

/** A four-digit year from 2000 to 2100, else undefined. */
export function parseCashupYearParam(value: string | undefined | null): number | undefined {
  if (!value || !/^\d{4}$/.test(value)) return undefined
  const year = Number(value)
  return year >= 2000 && year <= 2100 ? year : undefined
}
