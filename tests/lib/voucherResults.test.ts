import { describe, expect, it } from 'vitest'
import {
  computeVoucherResults,
  formatUsedShare,
  madeHowOf,
  type ResultsBatchInfo,
  type ResultsVoucherRow,
} from '@/lib/vouchers/results'

const TODAY = '2026-12-15'
const TYPES = [
  { id: 'food-10', displayTitle: '£10 food' },
  { id: 'free-drink', displayTitle: 'Free drink' },
]
const BATCHES = new Map<string, ResultsBatchInfo>([
  ['a4', { slip: false, digital: false }],
  ['slip', { slip: true, digital: false }],
  ['mail', { slip: false, digital: true }],
])

function v(overrides: Partial<ResultsVoucherRow>): ResultsVoucherRow {
  return {
    status: 'issued',
    type_id: 'food-10',
    issued_at: '2026-12-01T10:00:00.000Z',
    expiry_date: '2027-01-01',
    batch_id: 'a4',
    ...overrides,
  }
}

describe('computeVoucherResults', () => {
  it('counts each outcome by type, with cancelled and replaced together', () => {
    const results = computeVoucherResults(
      [
        v({ status: 'redeemed' }),
        v({ status: 'redeemed' }),
        v({ status: 'redeemed' }),
        v({ status: 'expired' }),
        v({ status: 'cancelled' }),
        v({ status: 'replaced' }),
        v({ status: 'issued' }),
        v({ type_id: 'free-drink', status: 'issued' }),
      ],
      BATCHES,
      TYPES,
      TODAY
    )

    const food = results.byType.find((row) => row.key === 'food-10')!
    expect(food).toMatchObject({ handedOut: 7, used: 3, expired: 1, cancelled: 2, stillOut: 1, usedPercent: 75 })
    expect(results.byType.find((row) => row.key === 'free-drink')).toMatchObject({ handedOut: 1, stillOut: 1, usedPercent: null })
    expect(results.total.handedOut).toBe(8)
  })

  it('shows n/a when nothing has finished, and 0% when only expired ones have', () => {
    const none = computeVoucherResults([v({ status: 'issued' })], BATCHES, TYPES, TODAY)
    expect(formatUsedShare(none.byType[0].usedPercent)).toBe('n/a')
    const lost = computeVoucherResults([v({ status: 'expired' })], BATCHES, TYPES, TODAY)
    expect(formatUsedShare(lost.byType[0].usedPercent)).toBe('0%')
  })

  it('counts an issued voucher past its use by date as expired, as the voucher page does', () => {
    const results = computeVoucherResults([v({ status: 'issued', expiry_date: '2026-12-14' })], BATCHES, TYPES, TODAY)
    expect(results.byType[0]).toMatchObject({ expired: 1, stillOut: 0 })
    // On the use by date itself it is still out.
    const onTheDay = computeVoucherResults([v({ status: 'issued', expiry_date: TODAY })], BATCHES, TYPES, TODAY)
    expect(onTheDay.byType[0]).toMatchObject({ expired: 0, stillOut: 1 })
  })

  it('leaves out vouchers handed out more than 12 months ago and ones never handed out', () => {
    const results = computeVoucherResults(
      [
        v({ issued_at: '2025-12-14T10:00:00.000Z' }),
        v({ issued_at: '2025-12-15T10:00:00.000Z' }),
        v({ issued_at: null, status: 'generated' }),
      ],
      BATCHES,
      TYPES,
      TODAY
    )
    expect(results.total.handedOut).toBe(1)
    expect(results.windowStartIso).toBe('2025-12-15')
  })

  it('splits by how the voucher was made and totals the same vouchers', () => {
    const results = computeVoucherResults(
      [
        v({ batch_id: 'a4', status: 'redeemed' }),
        v({ batch_id: 'slip', status: 'redeemed' }),
        v({ batch_id: 'slip', status: 'expired' }),
        v({ batch_id: 'mail', status: 'issued' }),
        v({ batch_id: 'unknown-batch', status: 'issued' }),
      ],
      BATCHES,
      TYPES,
      TODAY
    )
    expect(results.byMethod.map((row) => [row.label, row.handedOut])).toEqual([
      ['A4 card', 2],
      ['Printed slip', 2],
      ['Emailed', 1],
    ])
    expect(results.byMethod.reduce((sum, row) => sum + row.handedOut, 0)).toBe(results.total.handedOut)
    expect(results.byMethod[1].usedPercent).toBe(50)
  })

  it('counts a voucher by the London day it was handed out, not the UTC day', () => {
    // 23:30 UTC on 14 December 2025 is 23:30 in London (GMT): outside. 00:30 London on 15 December is inside.
    const results = computeVoucherResults(
      [v({ issued_at: '2025-12-14T23:30:00.000Z' }), v({ issued_at: '2025-12-15T00:30:00.000Z' })],
      BATCHES,
      TYPES,
      TODAY
    )
    expect(results.total.handedOut).toBe(1)
  })

  it('treats a digital flag as emailed ahead of a slip flag', () => {
    expect(madeHowOf({ slip: false, digital: true })).toBe('emailed')
    expect(madeHowOf(undefined)).toBe('a4_card')
  })
})
