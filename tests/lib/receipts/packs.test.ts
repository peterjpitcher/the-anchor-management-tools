import { describe, expect, it } from 'vitest'
import {
  buildChangesCsv,
  classifyLateChange,
  countLateChanges,
  describeChange,
  describeLateCounts,
  nextPackQuarter,
  overlapsSentPeriod,
  quarterRange,
  type LateChangeRow,
} from '@/lib/receipts/packs'

function row(overrides: Partial<LateChangeRow> = {}): LateChangeRow {
  return {
    transaction_id: 't1',
    transaction_date: '2026-09-10',
    details: 'CARD PAYMENT',
    amount: 12.5,
    status: 'pending',
    expense_category: 'Sundries',
    completed_reason: null,
    file_ids: [],
    previous_pack_id: 'p0',
    previous_status: 'pending',
    previous_expense_category: 'Sundries',
    previous_completed_reason: null,
    previous_file_ids: [],
    previous_file_names: [],
    is_new: false,
    is_removed: false,
    ...overrides,
  }
}

describe('nextPackQuarter', () => {
  it('is the quarter after the latest sent period', () => {
    const sent = [
      { periodStart: '2020-01-01', periodEnd: '2026-06-30' },
      { periodStart: '2026-07-01', periodEnd: '2026-09-30' },
    ]
    expect(nextPackQuarter(sent)).toEqual({ year: 2026, quarter: 4 })
  })

  it('rolls over the year from Q4 to Q1', () => {
    expect(nextPackQuarter([{ periodStart: '2026-10-01', periodEnd: '2026-12-31' }])).toEqual({ year: 2027, quarter: 1 })
  })

  it('is the last finished quarter when nothing has been sent', () => {
    expect(nextPackQuarter([], new Date('2026-12-16T12:00:00Z'))).toEqual({ year: 2026, quarter: 3 })
    expect(nextPackQuarter([], new Date('2027-01-05T12:00:00Z'))).toEqual({ year: 2026, quarter: 4 })
  })

  it('does not depend on the order the packs come in', () => {
    const sent = [
      { periodStart: '2026-07-01', periodEnd: '2026-09-30' },
      { periodStart: '2020-01-01', periodEnd: '2026-06-30' },
    ]
    expect(nextPackQuarter(sent)).toEqual({ year: 2026, quarter: 4 })
  })
})

describe('quarters and overlap', () => {
  it('gives the first and last day, leap years included', () => {
    expect(quarterRange({ year: 2026, quarter: 4 })).toEqual({ startDate: '2026-10-01', endDate: '2026-12-31' })
    expect(quarterRange({ year: 2028, quarter: 1 })).toEqual({ startDate: '2028-01-01', endDate: '2028-03-31' })
    expect(quarterRange({ year: 2026, quarter: 2 })).toEqual({ startDate: '2026-04-01', endDate: '2026-06-30' })
  })

  it('treats a quarter inside a long baseline period as already sent', () => {
    const sent = [{ periodStart: '2020-01-01', periodEnd: '2026-06-30' }]
    expect(overlapsSentPeriod(quarterRange({ year: 2026, quarter: 1 }), sent)).toBe(true)
    expect(overlapsSentPeriod(quarterRange({ year: 2026, quarter: 3 }), sent)).toBe(false)
  })
})

describe('classifyLateChange', () => {
  it('sees a receipt added', () => {
    const flags = classifyLateChange(row({ file_ids: ['a', 'b'], previous_file_ids: ['a'] }))
    expect(flags).toMatchObject({ receiptAdded: true, receiptRemoved: false })
  })

  it('sees a receipt removed', () => {
    const flags = classifyLateChange(row({ file_ids: [], previous_file_ids: ['a'] }))
    expect(flags).toMatchObject({ receiptAdded: false, receiptRemoved: true })
  })

  it('counts a replaced receipt as both', () => {
    const flags = classifyLateChange(row({ file_ids: ['b'], previous_file_ids: ['a'] }))
    expect(flags).toMatchObject({ receiptAdded: true, receiptRemoved: true })
  })

  it('sees status, category and reason changes, and null equals null', () => {
    const flags = classifyLateChange(
      row({ status: 'completed', expense_category: 'Water Rates', completed_reason: 'Cash', previous_completed_reason: null })
    )
    expect(flags).toMatchObject({ statusChanged: true, categoryChanged: true, reasonChanged: true })
    expect(classifyLateChange(row())).toMatchObject({ statusChanged: false, categoryChanged: false, reasonChanged: false })
  })

  it('treats a new or deleted payment as that and nothing else', () => {
    expect(classifyLateChange(row({ is_new: true, previous_pack_id: null, file_ids: ['a'] }))).toMatchObject({
      isNew: true,
      receiptAdded: false,
    })
    expect(classifyLateChange(row({ is_removed: true, status: null }))).toMatchObject({ isRemoved: true, statusChanged: false })
  })

  it('counts a payment under each change it has', () => {
    const counts = countLateChanges([
      row({ file_ids: ['a'], status: 'completed' }),
      row({ transaction_id: 't2', expense_category: 'Water Rates' }),
      row({ transaction_id: 't3', file_ids: [], previous_file_ids: ['z'] }),
      row({ transaction_id: 't4', is_new: true }),
      row({ transaction_id: 't5', is_removed: true }),
    ])
    expect(counts).toMatchObject({
      payments: 5,
      receiptsAdded: 1,
      receiptsRemoved: 1,
      statusChanged: 1,
      categoryChanged: 1,
      newPayments: 1,
      removedPayments: 1,
    })
    expect(describeLateCounts(counts)).toBe(
      '1 receipt added, 1 receipt removed, 1 status changed, 1 category changed, 1 new payment, 1 payment deleted'
    )
    expect(describeLateCounts(countLateChanges([]))).toBe('none')
  })
})

describe('describeChange', () => {
  it('writes plain English', () => {
    expect(describeChange(row({ file_ids: ['a'], status: 'completed' }))).toBe('Receipt added; was Outstanding')
    expect(describeChange(row({ file_ids: [], previous_file_ids: ['a'] }))).toBe('Receipt removed')
    expect(describeChange(row({ expense_category: 'Water Rates', previous_expense_category: 'Sundries' }))).toBe(
      'Category changed from Sundries to Water Rates'
    )
    expect(describeChange(row({ status: 'cant_find' }))).toBe("Status changed from Outstanding to Can't find")
    expect(describeChange(row({ completed_reason: 'Paid cash' }))).toBe('Reason changed from none to "Paid cash"')
    expect(describeChange(row({ is_new: true }))).toBe('New payment, imported after the quarter was sent')
    expect(describeChange(row({ is_removed: true }))).toBe('Payment deleted after it was sent')
  })
})

describe('buildChangesCsv', () => {
  it('has the agreed columns and escapes commas, quotes, pounds and formulas', () => {
    const csv = buildChangesCsv([
      row({
        details: 'SHOP, "BIG" £5 =HYPERLINK("x")',
        amount: 1234.5,
        file_ids: ['a'],
        status: 'completed',
      }),
    ]).toString('utf-8')
    const [header, line] = csv.replace('﻿', '').split('\n')

    expect(header).toBe('Date,Payment,Amount,What the accountant had,What it is now,Change')
    expect(line.startsWith('10/09/2026,')).toBe(true)
    expect(line).toContain('"SHOP, ""BIG"" £5 =HYPERLINK(""x"")"')
    expect(line).toContain('1,234.50')
    expect(line).toContain('Outstanding, Sundries, no receipt')
    expect(line).toContain('Completed, Sundries, 1 receipt')
    expect(line.endsWith('Receipt added; was Outstanding')).toBe(true)
  })

  it('neutralises a formula that starts a cell', () => {
    const csv = buildChangesCsv([row({ details: '=1+1' })]).toString('utf-8')
    expect(csv).toContain('\t=1+1')
  })
})
