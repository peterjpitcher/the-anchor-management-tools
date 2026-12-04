import { describe, expect, it } from 'vitest'
import { formatUploadSignedDate } from '@/lib/signing/uploads/dates'

describe('formatUploadSignedDate', () => {
  it('prints the London date as DD Mon YYYY', () => {
    expect(formatUploadSignedDate(new Date('2026-12-04T10:00:00Z'))).toBe('04 Dec 2026')
    expect(formatUploadSignedDate(new Date('2026-01-31T23:59:59Z'))).toBe('31 Jan 2026')
  })

  it('is the next London day just after midnight UTC in summer, in whichever zone the tests run', () => {
    // 23:30 UTC on 14 July is 00:30 BST on 15 July.
    expect(formatUploadSignedDate(new Date('2026-07-14T23:30:00Z'))).toBe('15 Jul 2026')
    // Just before midnight London (23:59 BST is 22:59 UTC) is still the same day.
    expect(formatUploadSignedDate(new Date('2026-07-14T22:59:00Z'))).toBe('14 Jul 2026')
    // The same wall-clock instant in winter is the same day in London and UTC.
    expect(formatUploadSignedDate(new Date('2026-01-14T23:30:00Z'))).toBe('14 Jan 2026')
  })

  it('prints September as Sep and every month with a fixed three letter name', () => {
    expect(formatUploadSignedDate(new Date('2026-09-09T12:00:00Z'))).toBe('09 Sep 2026')
    const months = Array.from({ length: 12 }, (_, index) => formatUploadSignedDate(new Date(Date.UTC(2026, index, 15, 12))).split(' ')[1])
    expect(months).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'])
  })

  it('changes day at the clock change, in London time', () => {
    // Clocks go forward at 01:00 UTC on 29 March 2026: 00:30 UTC is still 29 March at 00:30 GMT.
    expect(formatUploadSignedDate(new Date('2026-03-29T00:30:00Z'))).toBe('29 Mar 2026')
    // Clocks go back at 01:00 UTC on 25 October 2026, so 23:30 UTC on the 24th is 00:30 BST on the 25th.
    expect(formatUploadSignedDate(new Date('2026-10-24T23:30:00Z'))).toBe('25 Oct 2026')
  })
})
