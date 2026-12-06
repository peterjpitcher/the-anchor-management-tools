/**
 * The "Date signed" text on an uploaded document, formatted exactly as the database does it:
 * the London calendar date as `DD Mon YYYY` (to_char(..., 'DD Mon YYYY'), for example 04 Dec 2026).
 *
 * The month names are a fixed table, never toLocale*: en-GB prints "Sept" in V8 where Postgres
 * prints "Sep". Send stamps this text onto the owner-signed copy before the database fills the
 * same field, and refuses to send if the two differ.
 */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

const LONDON_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  day: 'numeric',
  month: 'numeric',
  year: 'numeric',
})

export function formatUploadSignedDate(instant: Date): string {
  const parts = LONDON_PARTS.formatToParts(instant)
  const read = (type: 'day' | 'month' | 'year'): number => {
    const value = Number(parts.find((part) => part.type === type)?.value)
    if (!Number.isInteger(value)) throw new Error('Could not read the London date')
    return value
  }
  const day = read('day')
  const month = MONTHS[read('month') - 1]
  if (!month) throw new Error('Could not read the London month')
  return `${String(day).padStart(2, '0')} ${month} ${String(read('year')).padStart(4, '0')}`
}
