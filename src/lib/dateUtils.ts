import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'

const LONDON_TIMEZONE = 'Europe/London'

function toDate(value: string | Date): Date {
  return value instanceof Date ? new Date(value.getTime()) : new Date(value)
}

const ISO_TIMEZONE_SUFFIX = /(?:z|[+-]\d{2}:?\d{2})$/i

export function parseLondonDateTimeLocal(value: string | null | undefined): Date | null {
  const trimmed = value?.trim()
  if (!trimmed) return null

  const parsed = ISO_TIMEZONE_SUFFIX.test(trimmed)
    ? new Date(trimmed)
    : fromZonedTime(trimmed, LONDON_TIMEZONE)

  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function parseLondonDateTimeLocalToIso(value: string | null | undefined): string | null {
  return parseLondonDateTimeLocal(value)?.toISOString() ?? null
}

export function toLondonDateTimeLocalValue(value: string | Date | null | undefined): string {
  if (!value) return ''
  const date = toDate(value)
  if (Number.isNaN(date.getTime())) return ''
  return formatInTimeZone(date, LONDON_TIMEZONE, "yyyy-MM-dd'T'HH:mm")
}

// UTC ISO instant → value for an <input type="datetime-local"> (London wall time, no seconds).
export function utcIsoToLondonLocalInput(iso: string): string {
  return formatInTimeZone(new Date(iso), LONDON_TIMEZONE, "yyyy-MM-dd'T'HH:mm")
}

// datetime-local value (London wall time) → UTC ISO instant, or null when blank.
export function londonLocalInputToUtcIso(local: string): string | null {
  return local ? fromZonedTime(local, LONDON_TIMEZONE).toISOString() : null
}

export function formatDateInLondon(
  date: string | Date,
  options?: Intl.DateTimeFormatOptions,
  locale: string = 'en-GB'
): string {
  const d = toDate(date)
  return d.toLocaleDateString(locale, { ...options, timeZone: LONDON_TIMEZONE })
}

/**
 * Formats an instant on the London clock with any Intl options, including time-only options
 * and dateStyle/timeStyle, which formatDateInLondon cannot take. Use it instead of
 * toLocaleString, toLocaleTimeString or Intl.DateTimeFormat without a timeZone: those read the
 * host's zone, which is UTC on the server, so a page rendered there shows times an hour early
 * during British Summer Time until the browser hydrates it.
 */
export function formatDateTimeInLondon(
  date: string | Date,
  options?: Intl.DateTimeFormatOptions,
  locale: string = 'en-GB'
): string {
  return toDate(date).toLocaleString(locale, { ...options, timeZone: LONDON_TIMEZONE })
}

export function formatDate(date: string | Date): string {
  const d = toDate(date)
  // British order, "15 January 2024", like every other date in the app (owner decision,
  // 27 September 2026; it was "January 15, 2024" before).
  return d.toLocaleDateString('en-GB', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: LONDON_TIMEZONE
  })
}

/**
 * The short British date the employee tabs use, "5 Jan 2026", on the London clock. One helper so
 * the Pay, Holidays and Reliability tabs print dates the same way.
 */
export function formatDateShort(date: string | Date): string {
  return formatDateInLondon(date, { day: 'numeric', month: 'short', year: 'numeric' })
}

/**
 * Returns today's date as YYYY-MM-DD in the Europe/London timezone.
 * On a UTC server during BST (UTC+1), e.g. 23:30 UTC = 00:30 London,
 * this correctly returns tomorrow's date.
 */
export function getTodayIsoDate(): string {
  return toLocalIsoDate(new Date())
}

/**
 * Converts a Date to YYYY-MM-DD in the Europe/London timezone.
 * Uses Intl.DateTimeFormat to get the correct London date regardless
 * of the host machine's timezone.
 */
export function toLocalIsoDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: LONDON_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)

  const year = parts.find(p => p.type === 'year')!.value
  const month = parts.find(p => p.type === 'month')!.value
  const day = parts.find(p => p.type === 'day')!.value

  return `${year}-${month}-${day}`
}

/**
 * Returns the Europe/London wall-clock time of an instant as HH:mm.
 *
 * Pairs with toLocalIsoDate: together they convert a timestamptz into the London
 * date and time parts, which is what every calendar surface renders.
 */
export function formatTimeInLondon(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: LONDON_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)

  const hour = parts.find(p => p.type === 'hour')!.value
  const minute = parts.find(p => p.type === 'minute')!.value

  return `${hour}:${minute}`
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const MS_PER_DAY = 24 * 60 * 60 * 1000

/**
 * Anchors a YYYY-MM-DD calendar date at midnight UTC, or null when it is not a real date.
 * Calendar dates carry no time or zone, so anchoring them in UTC keeps every operation on
 * them (comparison, iteration, weekday) identical on every machine. Building them with
 * `new Date(y, m, d)` instead would anchor them in the host's timezone, which shifts the
 * date by a day once it is read back in London.
 */
function isoDateToUtcMs(value: string): number | null {
  if (!ISO_DATE_PATTERN.test(value)) return null

  const [year, month, day] = value.split('-').map(Number)
  const ms = Date.UTC(year, month - 1, day)
  const date = new Date(ms)

  // Date.UTC rolls impossible dates forward (31 February becomes 3 March), so round-trip to reject them
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null
  }

  return ms
}

function utcMsToIsoDate(ms: number): string {
  const date = new Date(ms)
  const year = String(date.getUTCFullYear()).padStart(4, '0')
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * True when the value is a real YYYY-MM-DD calendar date. Rejects both bad formats and
 * impossible dates such as 2026-02-30. Never depends on the host machine's timezone.
 */
export function isValidIsoDate(value: string): boolean {
  return isoDateToUtcMs(value) !== null
}

export type StatementDateResult =
  | { ok: true; date: string }
  | { ok: false; reason: 'missing' | 'format' | 'impossible' | 'future' }

/**
 * Reads the date on a line of a bank or card statement and returns it as YYYY-MM-DD.
 *
 * Statements from UK banks and from American Express write DD/MM/YYYY. Only that and
 * YYYY-MM-DD are accepted, with a four-digit year. The date must exist on the calendar and
 * must not be more than one day ahead of today in London: a statement cannot hold a payment
 * that has not happened, and a date that far ahead means the columns were read as month first.
 *
 * The parser this replaces built the date with Date.UTC and no checks, so 02/13/2026 became
 * 2 January 2027, 31/02/2026 became 3 March and 01/02/26 became 1926.
 */
export function parseStatementDate(
  input: string | null | undefined,
  options: { today?: string } = {}
): StatementDateResult {
  const trimmed = (input ?? '').trim()
  if (!trimmed) return { ok: false, reason: 'missing' }

  let iso: string | null = null
  const dayFirst = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(trimmed)
  if (dayFirst) {
    iso = `${dayFirst[3]}-${dayFirst[2].padStart(2, '0')}-${dayFirst[1].padStart(2, '0')}`
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    iso = trimmed
  }

  if (!iso) return { ok: false, reason: 'format' }
  if (!isValidIsoDate(iso)) return { ok: false, reason: 'impossible' }

  const latestAllowed = shiftIsoDate(options.today ?? getTodayIsoDate(), 1)
  if (latestAllowed && iso > latestAllowed) return { ok: false, reason: 'future' }

  return { ok: true, date: iso }
}

/**
 * ISO weekday for a YYYY-MM-DD calendar date: 1 = Monday through 7 = Sunday.
 * Returns null for an invalid date.
 */
export function getIsoWeekday(isoDate: string): number | null {
  const ms = isoDateToUtcMs(isoDate)
  if (ms === null) return null
  const day = new Date(ms).getUTCDay() // 0 = Sunday
  return day === 0 ? 7 : day
}

/**
 * Every calendar date from start to end inclusive, as YYYY-MM-DD strings.
 * Returns [] when either date is invalid or the end falls before the start.
 */
export function eachIsoDateInRange(startIsoDate: string, endIsoDate: string): string[] {
  const start = isoDateToUtcMs(startIsoDate)
  const end = isoDateToUtcMs(endIsoDate)
  if (start === null || end === null || end < start) return []

  const dates: string[] = []
  for (let ms = start; ms <= end; ms += MS_PER_DAY) {
    dates.push(utcMsToIsoDate(ms))
  }
  return dates
}

/**
 * Moves a YYYY-MM-DD calendar date by a whole number of days, forwards or backwards.
 * Returns null when the input is not a real date. Anchored in UTC so the result never
 * depends on the host machine's timezone or on a DST boundary being crossed.
 */
export function shiftIsoDate(isoDate: string, days: number): string | null {
  const ms = isoDateToUtcMs(isoDate)
  if (ms === null || !Number.isInteger(days)) return null
  return utcMsToIsoDate(ms + days * MS_PER_DAY)
}

/**
 * Adds whole months (negative to go back) to a YYYY-MM-DD calendar date, clamping to the last
 * day of the target month: 31 January plus one month is 28 February, or 29 February in a leap
 * year, and 29 February plus twelve months is 28 February. Anchored in UTC like shiftIsoDate,
 * so the result never depends on the host machine's timezone. A value that is not shaped
 * YYYY-MM-DD comes back unchanged.
 *
 * Moved here from src/lib/oj-projects/recurring-periods.ts (which re-exports it) so training
 * refresher dates and recurring charges share one month rule.
 */
export function addMonthsToIsoDate(isoDate: string, months: number): string {
  const match = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return isoDate
  const year = Number(match[1])
  const monthIndex = Number(match[2]) - 1
  const day = Number(match[3])
  const lastDayOfTarget = new Date(Date.UTC(year, monthIndex + months + 1, 0)).getUTCDate()
  return utcMsToIsoDate(Date.UTC(year, monthIndex + months, Math.min(day, lastDayOfTarget)))
}

/**
 * Whole London calendar days from today to the London date of `instant`: 0 on the day itself,
 * 7 on the same weekday a week before. Returns null when `instant` is not a real time.
 *
 * Refund bands promise whole days ("7 or more days before"), so the count is of calendar dates
 * on the London clock, never elapsed hours: the evening a week before a 19:00 event is still 7
 * days, and a clock change does not move the band. Table deposits and event tickets share it.
 */
export function londonCalendarDaysUntil(instant: Date | string, now: Date = new Date()): number | null {
  const target = typeof instant === 'string' ? new Date(instant) : instant
  if (!(target instanceof Date) || !Number.isFinite(target.getTime())) return null
  const targetMs = isoDateToUtcMs(toLocalIsoDate(target))
  const todayMs = isoDateToUtcMs(toLocalIsoDate(now))
  if (targetMs === null || todayMs === null) return null
  return Math.round((targetMs - todayMs) / MS_PER_DAY)
}

const LONDON_WALL_CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: LONDON_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

/** What the London clock shows at an instant, written as milliseconds as if it were UTC. */
function londonWallClockMs(ms: number): number {
  const parts = LONDON_WALL_CLOCK.formatToParts(new Date(ms))
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(p => p.type === type)!.value)
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'))
}

const CLOCK_TIME_PATTERN = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/
const MS_PER_HOUR = 60 * 60 * 1000

/**
 * The first instant at which the London clock shows `time` ('HH:MM' or 'HH:MM:SS') on
 * `isoDate`, or null when either is not valid.
 *
 * Use this for opening and closing times, which are read off the clock on the wall. It
 * differs from parseLondonDateTimeLocal only on the two clock-change nights, and those are
 * exactly the nights a late close has to be right:
 *   - When the clocks go back in October, 01:00 to 01:59 happens twice. A 1am close is the
 *     first time the clock shows 1am. fromZonedTime picks the second, an hour too late.
 *   - When the clocks go forward in March, 01:00 to 01:59 never happens. The clock reaches
 *     1am at the instant it jumps to 2am. fromZonedTime lands an hour early, at midnight.
 * Every other date and time gives the same instant as fromZonedTime.
 */
export function whenLondonClockReaches(isoDate: string, time: string): Date | null {
  const dayMs = isoDateToUtcMs(isoDate)
  const match = CLOCK_TIME_PATTERN.exec(time.trim())
  if (dayMs === null || !match) return null

  const hours = Number(match[1])
  const minutes = Number(match[2])
  const seconds = Number(match[3] ?? '0')
  if (hours > 23 || minutes > 59 || seconds > 59) return null

  // The wall time written as if London kept UTC. London is on UTC or an hour ahead of it,
  // so the answer lies in the hour up to this. Summer time is tried first, which makes an
  // hour that happens twice resolve to its first occurrence.
  const wallMs = dayMs + ((hours * 60 + minutes) * 60 + seconds) * 1000
  for (const offsetMs of [MS_PER_HOUR, 0]) {
    if (londonWallClockMs(wallMs - offsetMs) === wallMs) return new Date(wallMs - offsetMs)
  }

  // The hour the clocks skip: this time never shows, and the clock passes it at the
  // instant it jumps forward. Bisect for that instant, to the second.
  let before = wallMs - MS_PER_HOUR // the clock still shows an earlier time
  let after = wallMs // the clock already shows a later time
  while (after - before > 1000) {
    const middle = before + Math.floor((after - before) / 2000) * 1000
    if (londonWallClockMs(middle) >= wallMs) after = middle
    else before = middle
  }
  return new Date(after)
}

/**
 * Easter Sunday for a year, YYYY-MM-DD (Gregorian, the anonymous computus). Ported from the
 * website's lib/recurring-dates.ts so both systems agree on the date.
 */
export function getEasterSunday(year: number): string {
  const a = year % 19
  const b = Math.floor(year / 100)
  const c = year % 100
  const d = Math.floor(b / 4)
  const e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4)
  const k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  const day = ((h + l - 7 * m + 114) % 31) + 1
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/**
 * Mothering Sunday, the UK Mother's Day: the fourth Sunday of Lent, three weeks before Easter
 * Sunday. 15 March 2026, 7 March 2027. Not the US Mother's Day in May.
 */
export function getMotheringSunday(year: number): string {
  return shiftIsoDate(getEasterSunday(year), -21) as string
}

/**
 * A stored date and London clock time (for example a private booking's event_date and
 * start_time) as an ISO instant. Midnight when there is no time; null when unreadable.
 *
 * Use this rather than `${date}T${time}`, which has no zone and is read in the server's zone,
 * UTC on the live site, so summer-time visits land an hour late (BK-211).
 */
export function londonVisitAtIso(date: string | null | undefined, time: string | null | undefined): string | null {
  const datePart = date?.slice(0, 10)
  if (!datePart) return null
  const timePart = time?.trim() || '00:00'
  return whenLondonClockReaches(datePart, timePart)?.toISOString() ?? null
}

/**
 * The London calendar date `days` days before today's London date, YYYY-MM-DD.
 * See getLocalIsoDateDaysAhead for why this is calendar arithmetic rather than elapsed time.
 */
export function getLocalIsoDateDaysAgo(days: number): string {
  return getLocalIsoDateDaysAhead(-days)
}

/**
 * The London calendar date `days` days after today's London date, YYYY-MM-DD.
 *
 * Moves the London date itself by whole calendar days, never the clock. These used to call
 * `setDate` on a Date, which on the UTC server is `days` x 24 hours, and that lands on the wrong
 * London date for one hour a night whenever a clock change falls inside the span: from 00:00 to
 * 00:59 BST on Sunday 25 October 2026, one day ahead came out as that same Sunday, and from
 * 23:00 to 23:59 GMT on Saturday 27 March 2027 it came out as Monday 29 March. The longer
 * windows callers use met that hour far more often: a 90-day window on about half the nights of
 * the year, a 180-day window on about four nights in five. On a London host (a staff browser)
 * the old code was right, which is why the bug only showed on the server.
 */
export function getLocalIsoDateDaysAhead(days: number): string {
  const target = shiftIsoDate(getTodayIsoDate(), days)
  if (!target) {
    // Only a fractional day count gets here, which is a programming error, not a clock problem.
    throw new Error(`London date arithmetic needs a whole number of days, got ${days}`)
  }
  return target
}

export function formatDateFull(date: string | Date | null): string {
  if (!date) return 'To be confirmed'
  return formatDateInLondon(date, {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  })
}

export function formatDateDdMmmmYyyy(date: string | Date | null | undefined): string {
  if (!date) return ''
  return formatDateInLondon(date, {
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  })
}

export function formatTime12Hour(time: string | null): string {
  if (!time) return 'TBC'
  
  // Handle time in HH:MM format
  const [hours, minutes] = time.split(':').slice(0, 2).map(num => parseInt(num, 10))
  
  if (isNaN(hours) || isNaN(minutes)) return time
  
  const period = hours >= 12 ? 'pm' : 'am'
  const displayHours = hours === 0 ? 12 : hours > 12 ? hours - 12 : hours
  
  // If minutes are 0, just show the hour (e.g., "7PM")
  // Otherwise show full time (e.g., "7:30PM")
  if (minutes === 0) {
    return `${displayHours}${period}`
  } else {
    return `${displayHours}:${minutes.toString().padStart(2, '0')}${period}`
  }
}

export function formatDateTime(date: string | Date): string {
  const d = toDate(date)
  return d.toLocaleString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: LONDON_TIMEZONE
  })
}

export function formatDateTime12Hour(date: string | Date): string {
  const d = toDate(date)
  const dateStr = d.toLocaleDateString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: LONDON_TIMEZONE
  })

  const londonTime = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: LONDON_TIMEZONE
  })
    .format(d)
    .split(':')

  const [hours, minutes] = londonTime.length === 2 ? londonTime : ['00', '00']
  const timeStr = formatTime12Hour(`${hours}:${minutes}`)

  return `${dateStr} at ${timeStr}`
}

/**
 * Returns the start of the current London calendar day as a UTC Date object.
 * During GMT (winter): midnight London = midnight UTC (e.g. 2026-01-15T00:00:00Z)
 * During BST (summer): midnight London = 23:00 UTC the previous day (e.g. 2026-07-14T23:00:00Z)
 */
export function startOfLondonDayUtc(now: Date = new Date()): Date {
  const londonDate = toLocalIsoDate(now) // YYYY-MM-DD in London
  // Start with midnight UTC on that London date
  const midnightUtc = new Date(`${londonDate}T00:00:00Z`)
  // Walk forward hour by hour from midnight UTC to find when London date starts
  // During GMT: midnight UTC = midnight London (offset 0)
  // During BST: 23:00 UTC previous day = midnight London (offset -1h)
  // Check if one hour earlier is still the same London date
  const oneHourBefore = new Date(midnightUtc.getTime() - 60 * 60 * 1000)
  const dateOneHourBefore = toLocalIsoDate(oneHourBefore)
  if (dateOneHourBefore === londonDate) {
    // BST: one hour before midnight UTC is already this London date
    // so the London day started at 23:00 UTC the previous day
    return oneHourBefore
  }
  return midnightUtc
}

/**
 * The last instant of a London calendar day, as a UTC Date.
 *
 * Use this for date-only deadlines a customer has been told about. `new
 * Date('2026-08-20')` is 00:00 UTC, which means a deadline "of 20 August"
 * actually expires at the very start of the 20th (and at 01:00 on the 19th
 * during BST), so a nightly job cancels it on the morning of the day the
 * customer was promised.
 */
export function endOfLondonDayUtc(date: string | Date): Date | null {
  const isoDate = typeof date === 'string' ? date.slice(0, 10) : toLocalIsoDate(date)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null
  return parseLondonDateTimeLocal(`${isoDate}T23:59:59`)
}

export function formatDateWithTimeForSms(date: string | Date, time?: string | null): string {
  const formattedDate = formatDateInLondon(date, {
    weekday: 'long',
    day: 'numeric',
    month: 'long'
  })

  if (!time) {
    return formattedDate
  }

  return `${formattedDate} at ${formatTime12Hour(time)}`
}
