import { describe, expect, it } from 'vitest'

import { toContactsCsvValue } from '@/lib/marketing-contacts-csv'

/**
 * The contacts export goes straight into a spreadsheet, and its free text comes from imports.
 * A cell starting with a formula character must open as text, not run.
 */
describe('toContactsCsvValue', () => {
  it.each(['=HYPERLINK("http://x","click")', '+44 7700 900000', '-1+1', '@SUM(A1)'])(
    'neutralises %s',
    (value) => {
      const cell = toContactsCsvValue(value)
      expect(cell.replace(/^"/, '')[0]).toBe('\t')
    },
  )

  it('neutralises a formula hidden behind a tab or carriage return', () => {
    expect(toContactsCsvValue('\t=1+1')).toBe('"\t=1+1"')
    expect(toContactsCsvValue('\r=1+1')).toBe('"\t=1+1"')
  })

  it('leaves ordinary text alone and quotes commas and quotes', () => {
    expect(toContactsCsvValue('Acme Freight')).toBe('Acme Freight')
    expect(toContactsCsvValue('Smith, Jones & Co')).toBe('"Smith, Jones & Co"')
    expect(toContactsCsvValue('The "Best" Ltd')).toBe('"The ""Best"" Ltd"')
    expect(toContactsCsvValue(null)).toBe('')
  })
})
