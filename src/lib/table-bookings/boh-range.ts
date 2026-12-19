import { getTodayIsoDate } from '@/lib/dateUtils'

// Moving the back-of-house board by one period. Client-safe (no server imports), so the BOH page
// and its screen work out the previous period the same way.

function toDateMidday(dateIso: string): Date {
  const date = new Date(`${dateIso}T12:00:00Z`)
  if (!Number.isFinite(date.getTime())) {
    const fallback = new Date(`${getTodayIsoDate()}T12:00:00Z`)
    if (Number.isFinite(fallback.getTime())) {
      return fallback
    }
    return new Date(Date.UTC(1970, 0, 1, 12, 0, 0))
  }
  return date
}

function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function shiftBohFocusDate(dateIso: string, view: 'day' | 'week' | 'month', direction: 1 | -1): string {
  const date = toDateMidday(dateIso)

  if (view === 'day') {
    date.setUTCDate(date.getUTCDate() + direction)
    return toIsoDate(date)
  }

  if (view === 'week') {
    date.setUTCDate(date.getUTCDate() + direction * 7)
    return toIsoDate(date)
  }

  date.setUTCMonth(date.getUTCMonth() + direction)
  return toIsoDate(date)
}
