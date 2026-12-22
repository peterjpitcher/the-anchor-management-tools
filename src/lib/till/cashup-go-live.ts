/**
 * The till cash-up go-live switch (cross-app review, 19 December 2026).
 *
 * Once the till (OJ-EPOS) closes each day and sends its cash-up, a hand-typed row in Cashing Up for
 * the same date makes the till's PUT answer 409 (`manual_session`), and the till never retries, so
 * that day's till figures never arrive. From `TILL_CASHUP_FROM` (a London date, YYYY-MM-DD) a new
 * hand cash-up is refused. A day the till sent can still be taken over by hand (A16), and a hand
 * row that already exists can still be edited. Unset or invalid: every date is allowed, as before.
 */

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

function validIsoDate(value: string): boolean {
  const match = ISO_DATE.exec(value)
  if (!match) return false
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return date.toISOString().slice(0, 10) === value
}

/** The go-live date, or null when unset or not a real YYYY-MM-DD date. */
export function tillCashupFromDate(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.TILL_CASHUP_FROM?.trim()
  if (!raw || !validIsoDate(raw)) return null
  return raw
}

/** True when a new hand cash-up for this session date must be refused. */
export function isHandCashupBlockedForDate(
  sessionDate: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const from = tillCashupFromDate(env)
  if (!from || !validIsoDate(sessionDate)) return false
  return sessionDate >= from
}

function formatLongDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number)
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.UTC(year, month - 1, day)),
  )
}

/** What the manager is told when a hand cash-up is refused. */
export function handCashupBlockedMessage(env: Record<string, string | undefined> = process.env): string {
  const from = tillCashupFromDate(env)
  const since = from ? `From ${formatLongDate(from)}` : 'For this date'
  return `${since} the till sends each day's cash-up, so it cannot be typed in here. Close the day on the till. If the till's figures need correcting, open the day once it has arrived and take it over by hand.`
}
