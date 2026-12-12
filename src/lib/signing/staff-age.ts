import { eachIsoDateInRange, shiftIsoDate } from '@/lib/dateUtils'

/**
 * Whole-year ages on the London calendar, for the staff documents that depend on being 18.
 * Pure: dates are ISO `YYYY-MM-DD` strings and are compared as text, never through a Date, so the
 * server's zone cannot move a birthday.
 *
 * A birthday on 29 February is counted on 28 February in a year that has none (owner rule,
 * 12 December 2026). The pay calculator (`differenceInYears`) counts it from 1 March, so for those
 * two days the document rule and the pay band can differ; see tasks/spec-2026-12-12-automated-onboarding.md.
 */

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function parts(isoDate: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate ?? '')
  if (!match) return null
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }
}

/** The date someone born on `dateOfBirth` turns 18, or null when the date of birth cannot be read. */
export function eighteenthBirthday(dateOfBirth: string | null | undefined): string | null {
  const dob = parts(dateOfBirth ?? '')
  if (!dob) return null
  const year = dob.year + 18
  const day = dob.month === 2 && dob.day === 29 && !isLeapYear(year) ? 28 : dob.day
  return `${String(year).padStart(4, '0')}-${String(dob.month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** True when the person is 18 or over on the given London date. Unknown date of birth is false. */
export function isEighteenOrOver(dateOfBirth: string | null | undefined, onDate: string): boolean {
  const birthday = eighteenthBirthday(dateOfBirth)
  return birthday !== null && birthday <= onDate
}

/** True when the person turns 18 on exactly this London date. */
export function turnsEighteenOn(dateOfBirth: string | null | undefined, onDate: string): boolean {
  return eighteenthBirthday(dateOfBirth) === onDate
}

/** The London dates from `lookbackDays` ago up to and including `today`, oldest first. */
export function datesBackFrom(today: string, lookbackDays: number): string[] {
  const days = Math.max(0, Math.floor(lookbackDays))
  const start = shiftIsoDate(today, -days)
  return start ? eachIsoDateInRange(start, today) : []
}
