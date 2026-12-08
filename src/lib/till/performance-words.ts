import { formatCurrency } from '@/lib/format'
import { formatDateInLondon, formatDateTimeInLondon } from '@/lib/dateUtils'
import type { TillAgainstTarget, TillHours, TillTabologyDates } from './performance'

/**
 * The words the Performance page shows for the till's figures. Pure, so it is tested on its own.
 * Every amount here is integer pence, as the till sends it.
 */

/** Pence as pounds: 123456 is "£1,234.56". */
export function formatPence(pence: number): string {
  return formatCurrency(pence / 100)
}

/**
 * How the takings stand against the target. A null target is "No target set", never a target of
 * zero. Days with no target are named, because the target then covers only part of the period.
 */
export function targetWords(figures: TillAgainstTarget): string {
  const { target, takings, daysWithoutTarget } = figures
  if (target === null) return 'No target set'
  const toGo = figures.toGo ?? target - takings
  const targetText = formatPence(target)
  let words: string
  if (toGo > 0) words = `${formatPence(toGo)} to go to the ${targetText} target`
  else if (toGo === 0) words = `Target of ${targetText} reached`
  else words = `Target of ${targetText} reached, ${formatPence(-toGo)} ahead`
  if (daysWithoutTarget > 0) {
    words += daysWithoutTarget === 1 ? ' (1 day has no target)' : ` (${daysWithoutTarget} days have no target)`
  }
  return words
}

/** The progress bar's fill: a whole percent from 0 to 100, or null when there is no target. */
export function progressPercent(figures: TillAgainstTarget): number | null {
  if (figures.target === null || figures.percent === null) return null
  return Math.min(100, Math.max(0, Math.round(figures.percent)))
}

export function hoursWords(hours: TillHours): string {
  if ('opens' in hours) return `Open ${hours.opens} to ${hours.closes}`
  if ('closed' in hours) return 'Closed today'
  return 'Opening hours not known yet'
}

/** A trading date such as "Monday 30 November". */
export function tradingDateWords(isoDate: string): string {
  return formatDateInLondon(`${isoDate}T12:00:00Z`, { weekday: 'long', day: 'numeric', month: 'long' })
}

/**
 * Which dates' takings came from Tabology, the old till, imported into the new one:
 * "Includes takings imported from Tabology, Monday 9 November to Saturday 28 November."
 */
export function tabologyWords(dates: TillTabologyDates): string {
  const span =
    dates.from === dates.to
      ? `on ${tradingDateWords(dates.from)}`
      : `${tradingDateWords(dates.from)} to ${tradingDateWords(dates.to)}`
  return `Includes takings imported from Tabology, ${span}.`
}

/** When the till last copied hours and targets, on the London clock: "30 Nov 2026, 14:05". */
export function syncedAtWords(instant: string): string {
  return formatDateTimeInLondon(instant, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
