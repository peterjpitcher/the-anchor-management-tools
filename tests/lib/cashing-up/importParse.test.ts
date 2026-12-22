import { describe, expect, it } from 'vitest'
import { parseImportDate, parseImportMoney } from '@/lib/cashing-up/import-parse'

describe('parseImportMoney', () => {
  it('reads pounds with a £ sign and thousands commas', () => {
    expect(parseImportMoney('£1,234.50')).toBe(1234.5)
    expect(parseImportMoney('£250')).toBe(250)
    expect(parseImportMoney(' 1234.5 ')).toBe(1234.5)
    expect(parseImportMoney('-£3.20')).toBe(-3.2)
    expect(parseImportMoney('.5')).toBe(0.5)
  })

  it('rounds to whole pence', () => {
    expect(parseImportMoney('10.005')).toBe(10.01)
  })

  it('is undefined for a blank cell and null for one it cannot read', () => {
    expect(parseImportMoney('')).toBeUndefined()
    expect(parseImportMoney(undefined)).toBeUndefined()
    expect(parseImportMoney('abc')).toBeNull()
    expect(parseImportMoney('1.2.3')).toBeNull()
    expect(parseImportMoney('12,34')).toBeNull()
    expect(parseImportMoney('£')).toBeNull()
  })
})

describe('parseImportDate', () => {
  it('reads ISO dates', () => {
    expect(parseImportDate('2026-03-04')).toBe('2026-03-04')
    expect(parseImportDate('2026/3/4')).toBe('2026-03-04')
  })

  it('reads UK day-first dates as day first', () => {
    expect(parseImportDate('03/04/2026')).toBe('2026-04-03')
    expect(parseImportDate('3-4-2026')).toBe('2026-04-03')
    expect(parseImportDate('25.12.2026')).toBe('2026-12-25')
  })

  it('refuses US-style, two-digit-year, worded and impossible dates', () => {
    expect(parseImportDate('12/25/2026')).toBeNull()
    expect(parseImportDate('03/04/26')).toBeNull()
    expect(parseImportDate('4 March 2026')).toBeNull()
    expect(parseImportDate('2026-02-30')).toBeNull()
    expect(parseImportDate('')).toBeNull()
  })
})
