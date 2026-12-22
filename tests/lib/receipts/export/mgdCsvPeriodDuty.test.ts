import { describe, expect, it } from 'vitest'
import { buildMgdCsv } from '@/lib/receipts/export/mgd-csv'

function clientWith(rows: unknown[]) {
  const chain: any = {
    select: () => chain,
    gte: () => chain,
    lte: () => chain,
    order: () => Promise.resolve({ data: rows, error: null }),
  }
  return { from: () => chain } as any
}

describe('buildMgdCsv', () => {
  it('works out the duty on the period total, as the HMRC return does', async () => {
    // Each collection's duty rounds to £20.01 on its own (£60.03 in all), but 20% of £300.09 is £60.02.
    const rows = ['2026-02-10', '2026-03-10', '2026-04-10'].map((date, i) => ({
      id: `c${i}`,
      collection_date: date,
      net_take: 100.03,
      mgd_amount: 20.01,
      vat_on_supplier: 0,
    }))

    const { summary, csv } = await buildMgdCsv(clientWith(rows), 2026, 2)

    expect(summary.totalMgd).toBe(60.02)
    expect(csv.toString('utf8')).toContain('60.02')
  })
})
