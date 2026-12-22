/**
 * Small checks for values that arrive in a public API route's URL.
 *
 * A value Postgres cannot read (a category id that is not a uuid, a date like
 * "tomorrow") used to reach the query and come back as a database error, which
 * the routes answered with a 500. A caller's mistake is a 400, so the routes
 * check these before they query.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/** True for a uuid in its usual 8-4-4-4-12 hex form, any case. */
export function isUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

/** True for a real calendar date written YYYY-MM-DD (so 2026-02-30 is refused). */
export function isIsoDate(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false
  const match = ISO_DATE_PATTERN.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

/**
 * True for a date filter Postgres will read as a date: a calendar date written YYYY-MM-DD, which
 * may carry a time after it ("2026-12-19T00:00:00Z"). The time is allowed because a date column
 * compared with such a value has always worked, and a caller may already send one.
 */
export function isDateFilterValue(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false
  const datePart = value.slice(0, 10)
  if (!isIsoDate(datePart)) return false
  const rest = value.slice(10)
  if (rest === '') return true
  return /^[T ]/.test(rest) && !Number.isNaN(Date.parse(value.replace(' ', 'T')))
}
