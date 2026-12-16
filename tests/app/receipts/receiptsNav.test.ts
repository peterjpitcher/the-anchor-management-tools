import { describe, expect, it } from 'vitest'
import { RECEIPTS_NAV, receiptsNav } from '@/app/(authenticated)/receipts/_shared/nav'

describe('the Receipts tab row', () => {
  it('has Rules straight after Receipts', () => {
    expect(RECEIPTS_NAV.slice(0, 2).map((item) => item.label)).toEqual(['Receipts', 'Rules'])
    expect(RECEIPTS_NAV[1].href).toBe('/receipts/rules')
  })

  it('marks Rules, and only Rules, on the Rules page', () => {
    const active = receiptsNav({ view: 'rules' }).filter((item) => item.active)

    expect(active.map((item) => item.label)).toEqual(['Rules'])
  })

  it('does not mark Rules on the Receipts page', () => {
    const active = receiptsNav({ view: 'workspace' }).filter((item) => item.active)

    expect(active.map((item) => item.label)).toEqual(['Receipts'])
  })
})
