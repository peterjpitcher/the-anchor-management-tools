import { describe, expect, it } from 'vitest'
import { RECEIPTS_NAV, RECEIPTS_REPORTS, receiptsNav, type ReceiptsView } from '@/app/(authenticated)/receipts/_shared/nav'

function activeLabels(view: ReceiptsView, canManage = true): string[] {
  return receiptsNav({ view }, { canManage }).filter((item) => item.active).map((item) => item.label)
}

describe('the Receipts tab row', () => {
  it('has five tabs, in order', () => {
    expect(RECEIPTS_NAV.map((item) => [item.label, item.href])).toEqual([
      ['Transactions', '/receipts'],
      ['Rules', '/receipts/rules'],
      ['Vendors', '/receipts/vendors'],
      ['Reports', '/receipts/monthly'],
      ['Bulk classify', '/receipts/bulk'],
    ])
  })

  it('no longer has Needs Vendor, Needs Expense or Expense Gaps tabs', () => {
    const labels = RECEIPTS_NAV.map((item) => item.label)
    expect(labels).not.toContain('Needs Vendor')
    expect(labels).not.toContain('Needs Expense')
    expect(labels).not.toContain('Expense Gaps')
    expect(RECEIPTS_NAV.some((item) => (item.href ?? '').includes('missing-expense'))).toBe(false)
  })

  it.each([
    ['workspace', 'Transactions'],
    ['rules', 'Rules'],
    ['vendors', 'Vendors'],
    ['bulk', 'Bulk classify'],
    ['monthly', 'Reports'],
    ['bank-balance', 'Reports'],
    ['pnl', 'Reports'],
  ] as const)('marks exactly the %s page tab: %s', (view, label) => {
    expect(activeLabels(view)).toEqual([label])
  })

  it('hides Bulk classify from people without manage, and only that tab', () => {
    const labels = receiptsNav({ view: 'workspace' }, { canManage: false }).map((item) => item.label)
    expect(labels).toEqual(['Transactions', 'Rules', 'Vendors', 'Reports'])
  })

  it('lists the three reports at their existing addresses', () => {
    expect(RECEIPTS_REPORTS.map((report) => [report.label, report.href])).toEqual([
      ['Monthly', '/receipts/monthly'],
      ['Bank balance', '/receipts/bank-balance'],
      ['Business health', '/receipts/pnl'],
    ])
  })
})
