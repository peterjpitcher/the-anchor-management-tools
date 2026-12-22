import { describe, expect, it } from 'vitest'
import { applicationsToCsv, recruitmentCsvCell } from '../csv'

describe('recruitment CSV export', () => {
  it('quotes cells and doubles embedded quotes', () => {
    expect(recruitmentCsvCell('Say "hi"')).toBe('"Say ""hi"""')
    expect(recruitmentCsvCell(null)).toBe('""')
    expect(recruitmentCsvCell(82)).toBe('"82"')
  })

  it.each(['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', ' =1+1', '\r=1+1'])(
    'stops %j being read as a formula',
    (value) => {
      const cell = recruitmentCsvCell(value)
      expect(cell.startsWith('"\t')).toBe(true)
    }
  )

  it('writes a row per application with every field made safe', () => {
    const csv = applicationsToCsv([
      {
        candidate: { first_name: '=cmd', last_name: 'Smith', email: 'a@example.com', phone_e164: '+447700900123' },
        job_posting: { title: 'Bar staff' },
        ai_score: 7,
        ai_recommendation: 'interview',
        status: 'new',
        created_at: '2026-11-01T10:00:00Z',
      },
    ])
    const [header, row] = csv.split('\n')
    expect(header).toBe('"candidate","email","phone","role","score","recommendation","status","applied_at"')
    expect(row).toBe('"\t=cmd Smith","a@example.com","\t+447700900123","Bar staff","7","interview","new","2026-11-01T10:00:00Z"')
  })
})
