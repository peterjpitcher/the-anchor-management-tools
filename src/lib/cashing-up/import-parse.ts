// src/lib/cashing-up/import-parse.ts
//
// Reading the cells of a cash-up history spreadsheet. Shared by the import screen (which reads the
// CSV in the browser) and the import action (which checks again before anything is written).

/**
 * A money cell as pounds, rounded to whole pence. "£1,234.50", "1234.5", " £250 " and "-£3.20"
 * all read; a blank cell is undefined; anything else (letters, two decimal points, "1.2.3") is
 * null, so the caller can refuse the row rather than guess. parseFloat is never used: it reads
 * "£1,234.50" as NaN and "1,234.50" as 1.
 */
export function parseImportMoney(raw: string | null | undefined): number | null | undefined {
  if (raw === null || raw === undefined) return undefined
  const text = String(raw).trim()
  if (text === '') return undefined

  const match = /^(-)?\s*£?\s*(-)?\s*(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d+))?$/.exec(text)
  if (!match) return null
  const [, signBefore, signAfter, whole, fraction] = match
  if (!whole && !fraction) return null
  if (signBefore && signAfter) return null

  const value = Number(`${(whole ?? '0').replace(/,/g, '')}.${fraction ?? '0'}`)
  if (!Number.isFinite(value)) return null
  const rounded = Math.round(value * 100) / 100
  return signBefore || signAfter ? -rounded : rounded
}

function isRealDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return day <= daysInMonth
}

const pad = (value: number) => String(value).padStart(2, '0')

/**
 * A date cell as YYYY-MM-DD, or null when it cannot be read without guessing.
 *
 * Read: YYYY-MM-DD (or with / or .), and the UK day-first DD/MM/YYYY (with /, - or ., one or two
 * digit day and month). Refused: two-digit years, month names, and anything that is not a real
 * date, so a US-style 12/25/2026 is refused rather than read as the 12th of a 25th month, and
 * new Date()'s month-first guessing never decides a day's takings.
 */
export function parseImportDate(raw: string | null | undefined): string | null {
  const text = String(raw ?? '').trim()

  const isoLike = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text)
  if (isoLike) {
    const [year, month, day] = isoLike.slice(1).map(Number)
    return isRealDate(year, month, day) ? `${year}-${pad(month)}-${pad(day)}` : null
  }

  const dayFirst = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text)
  if (dayFirst) {
    const [day, month, year] = dayFirst.slice(1).map(Number)
    return isRealDate(year, month, day) ? `${year}-${pad(month)}-${pad(day)}` : null
  }

  return null
}
