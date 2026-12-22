import { describe, expect, it } from 'vitest'
import { csvCell } from '@/lib/invoices/export-csv'

describe('csvCell', () => {
  it('quotes every cell and doubles inner quotes', () => {
    expect(csvCell('The "Anchor", Stanwell')).toBe('"The ""Anchor"", Stanwell"')
    expect(csvCell(null)).toBe('""')
  })

  it('neutralises formulas in text columns', () => {
    expect(csvCell('=HYPERLINK("x")', { text: true })).toBe('"\t=HYPERLINK(""x"")"')
    expect(csvCell('@SUM(A1)', { text: true })).toBe('"\t@SUM(A1)"')
    expect(csvCell('+44', { text: true })).toBe('"\t+44"')
  })

  it('leaves money alone, minus sign included', () => {
    expect(csvCell('-12.50')).toBe('"-12.50"')
  })
})
