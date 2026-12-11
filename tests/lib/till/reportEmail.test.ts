import { describe, expect, it } from 'vitest'

import {
  answerFor,
  chooseRecipients,
  parseAllowedRecipients,
  refusedRecipients,
  readReportEmailMode,
  reportEmailBodySchema,
  subjectFor,
} from '@/lib/till/report-email'

const cashup = {
  kind: 'cashup',
  period: '2027-01-14',
  to: ['owner@example.test'],
  subject: 'Cash-up for Thursday 14 January 2027',
  html: '<p>Takings were 1,234.56</p>',
  text: 'Takings were 1,234.56',
  idempotency_key: 'cashup:2027-01-14:1',
}

const weekly = {
  kind: 'weekly_sales',
  period: '2027-01-11',
  to: [],
  subject: 'Weekly sales for the week of 11 January 2027',
  html: '<p>Sales</p>',
  text: 'Sales',
  idempotency_key: 'weekly_sales:2027-01-11:1',
}

const priceChange = {
  kind: 'price_change',
  period: '2027-01-15',
  to: ['manager@example.test'],
  subject: 'Fixture Inn: prices changed today (Friday 15 January), 2 prices',
  html: '<p>Prices</p>',
  text: 'Prices',
  idempotency_key: 'price-change:2027-01-15:fixture-review',
}

describe('reportEmailBodySchema', () => {
  it('accepts a price change body from a scheduled price review', () => {
    expect(reportEmailBodySchema.safeParse(priceChange).success).toBe(true)
  })

  it('accepts a full cash-up body and a full weekly body', () => {
    expect(reportEmailBodySchema.safeParse(cashup).success).toBe(true)
    expect(reportEmailBodySchema.safeParse(weekly).success).toBe(true)
  })

  it('lower-cases and de-duplicates the recipients', () => {
    const parsed = reportEmailBodySchema.parse({ ...cashup, to: ['Owner@Example.test', 'owner@example.test', 'b@example.test'] })
    expect(parsed.to).toEqual(['owner@example.test', 'b@example.test'])
  })

  it('refuses an unknown key', () => {
    expect(reportEmailBodySchema.safeParse({ ...cashup, bcc: ['x@example.test'] }).success).toBe(false)
  })

  it('refuses an 11th recipient', () => {
    const to = Array.from({ length: 11 }, (_, i) => `person${i}@example.test`)
    expect(reportEmailBodySchema.safeParse({ ...cashup, to }).success).toBe(false)
    expect(reportEmailBodySchema.safeParse({ ...cashup, to: to.slice(0, 10) }).success).toBe(true)
  })

  it('refuses a bad address', () => {
    expect(reportEmailBodySchema.safeParse({ ...cashup, to: ['not-an-address'] }).success).toBe(false)
  })

  it('refuses a subject with a line break, or an empty one', () => {
    expect(reportEmailBodySchema.safeParse({ ...cashup, subject: 'One\nTwo' }).success).toBe(false)
    expect(reportEmailBodySchema.safeParse({ ...cashup, subject: 'One\rTwo' }).success).toBe(false)
    expect(reportEmailBodySchema.safeParse({ ...cashup, subject: '   ' }).success).toBe(false)
  })

  it('refuses an empty html or text body', () => {
    expect(reportEmailBodySchema.safeParse({ ...cashup, html: '' }).success).toBe(false)
    expect(reportEmailBodySchema.safeParse({ ...cashup, text: '' }).success).toBe(false)
  })

  it('refuses a short or oddly spelt idempotency key', () => {
    expect(reportEmailBodySchema.safeParse({ ...cashup, idempotency_key: 'short' }).success).toBe(false)
    expect(reportEmailBodySchema.safeParse({ ...cashup, idempotency_key: 'has space in it' }).success).toBe(false)
  })

  it('refuses a period that is not a real date, and an unknown kind', () => {
    expect(reportEmailBodySchema.safeParse({ ...cashup, period: '2027-02-30' }).success).toBe(false)
    expect(reportEmailBodySchema.safeParse({ ...cashup, period: '14/01/2027' }).success).toBe(false)
    expect(reportEmailBodySchema.safeParse({ ...cashup, kind: 'monthly' }).success).toBe(false)
  })
})

describe('readReportEmailMode', () => {
  it('is off when unset, empty, or not exactly test or live', () => {
    expect(readReportEmailMode({})).toBe('off')
    expect(readReportEmailMode({ TILL_REPORT_EMAIL_MODE: '' })).toBe('off')
    expect(readReportEmailMode({ TILL_REPORT_EMAIL_MODE: 'LIVE' })).toBe('off')
    expect(readReportEmailMode({ TILL_REPORT_EMAIL_MODE: 'on' })).toBe('off')
    expect(readReportEmailMode({ TILL_REPORT_EMAIL_MODE: 'off' })).toBe('off')
  })

  it('passes test and live', () => {
    expect(readReportEmailMode({ TILL_REPORT_EMAIL_MODE: 'test' })).toBe('test')
    expect(readReportEmailMode({ TILL_REPORT_EMAIL_MODE: 'live' })).toBe('live')
  })
})

describe('chooseRecipients', () => {
  const alert = 'alerts@example.test'

  it('test mode ignores the till list', () => {
    expect(chooseRecipients('test', ['a@example.test', 'b@example.test'], alert)).toEqual([alert])
  })

  it('live with an empty list uses the alert address', () => {
    expect(chooseRecipients('live', [], alert)).toEqual([alert])
  })

  it('live with two addresses keeps both in order', () => {
    expect(chooseRecipients('live', ['b@example.test', 'a@example.test'], alert)).toEqual(['b@example.test', 'a@example.test'])
  })

  it('a missing alert address gives null only when it is needed', () => {
    expect(chooseRecipients('test', ['a@example.test'], undefined)).toBeNull()
    expect(chooseRecipients('test', [], '  ')).toBeNull()
    expect(chooseRecipients('live', [], undefined)).toBeNull()
    expect(chooseRecipients('live', ['a@example.test'], undefined)).toEqual(['a@example.test'])
  })
})

describe('subjectFor', () => {
  it('adds TEST: in test mode only', () => {
    expect(subjectFor('test', 'Cash-up')).toBe('TEST: Cash-up')
    expect(subjectFor('live', 'Cash-up')).toBe('Cash-up')
  })
})

describe('answerFor', () => {
  it('maps every row of the table', () => {
    expect(answerFor({ success: true })).toEqual({ ok: true })
    expect(answerFor({ success: false, uncertain: true })).toMatchObject({ ok: false, status: 409, code: 'REPORT_EMAIL_UNCERTAIN' })
    expect(answerFor({ success: false, uncertain: true, code: 'email_suspended' })).toMatchObject({ status: 409, code: 'REPORT_EMAIL_UNCERTAIN' })
    for (const code of ['recipient_suppressed', 'recipient_rejected']) {
      expect(answerFor({ success: false, code })).toMatchObject({ status: 409, code: 'REPORT_EMAIL_REFUSED' })
    }
    for (const code of ['email_suspended', 'email_not_configured', 'email_sign_in_failed']) {
      expect(answerFor({ success: false, code })).toMatchObject({ status: 503, code: 'REPORT_EMAIL_UNAVAILABLE' })
    }
    expect(answerFor({ success: false })).toMatchObject({ status: 502, code: 'REPORT_EMAIL_FAILED' })
    expect(answerFor({ success: false, code: 'something_else' })).toMatchObject({ status: 502, code: 'REPORT_EMAIL_FAILED' })
  })

  it('has the uncertain wording from the spec', () => {
    const answer = answerFor({ success: false, uncertain: true })
    expect(answer.ok === false && answer.message).toBe('It may have been sent. Check the inbox before sending again.')
  })
})

describe('parseAllowedRecipients', () => {
  it('splits on commas, trims, lower-cases and drops blanks and repeats', () => {
    expect(parseAllowedRecipients(' Owner@Example.test, ,a@example.test,owner@example.test ')).toEqual([
      'owner@example.test',
      'a@example.test',
    ])
  })

  it('is an empty list when unset or empty', () => {
    expect(parseAllowedRecipients(undefined)).toEqual([])
    expect(parseAllowedRecipients('')).toEqual([])
  })
})

describe('refusedRecipients', () => {
  const list = ['owner@example.test', 'alerts@example.test']

  it('returns nothing when every address is on the list, whatever its case', () => {
    expect(refusedRecipients(['Owner@example.test', 'alerts@example.test'], list)).toEqual([])
  })

  it('returns each address that is not on the list', () => {
    expect(refusedRecipients(['owner@example.test', 'x@example.test', 'y@example.test'], list)).toEqual([
      'x@example.test',
      'y@example.test',
    ])
  })

  it('refuses everything when the list is empty', () => {
    expect(refusedRecipients(['owner@example.test'], [])).toEqual(['owner@example.test'])
  })
})
