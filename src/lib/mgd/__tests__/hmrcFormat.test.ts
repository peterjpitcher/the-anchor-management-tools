import { describe, expect, it } from 'vitest'
import { buildMgdHmrcLines, mgdDutyForNetTake } from '../hmrcFormat'

function box(lines: ReturnType<typeof buildMgdHmrcLines>, n: number): string | undefined {
  return lines.find((line) => line.box === n)?.value
}

describe('buildMgdHmrcLines', () => {
  it('uses the configured machine count and standard-rate totals', () => {
    const lines = buildMgdHmrcLines({ total_net_take: 1000, total_mgd: 200, machine_count: 3 })

    expect(box(lines, 1)).toBe('3')
    expect(box(lines, 4)).toBe('£1000.00')
    expect(box(lines, 5)).toBe('£200.00')
    expect(box(lines, 6)).toBe('£0.00')
    expect(box(lines, 7)).toBe('£0.00')
  })

  it('puts every return in the standard-rate boxes, whatever the stored duty', () => {
    // The venue pays the standard rate only; there is no lower or higher rate band to fall into.
    const lines = buildMgdHmrcLines({ total_net_take: 1000, total_mgd: 50, machine_count: 2 })

    expect(box(lines, 2)).toBe('£0.00')
    expect(box(lines, 3)).toBe('£0.00')
    expect(box(lines, 4)).toBe('£1000.00')
    expect(box(lines, 5)).toBe('£200.00')
    expect(box(lines, 6)).toBe('£0.00')
    expect(box(lines, 7)).toBe('£0.00')
  })

  it('reports the exact amount to the penny without rounding to whole pounds', () => {
    const lines = buildMgdHmrcLines({ total_net_take: 1234.56, total_mgd: 246.91, machine_count: 4 })

    expect(box(lines, 4)).toBe('£1234.56')
    expect(box(lines, 5)).toBe('£246.91')
    expect(box(lines, 8)).toBe('£246.91')
    expect(box(lines, 12)).toBe('£246.91')
  })

  it('works the duty out from the period total, not the sum of per-collection rounding', () => {
    // Three collections of £0.03 each: the database rounds each one's duty (0.006) to £0.01, so
    // the stored sum is £0.03. 20% of the £0.09 period total is £0.02, and that is what is due.
    const lines = buildMgdHmrcLines({ total_net_take: 0.09, total_mgd: 0.03, machine_count: 1 })

    expect(box(lines, 4)).toBe('£0.09')
    expect(box(lines, 5)).toBe('£0.02')
    expect(box(lines, 8)).toBe('£0.02')
    expect(box(lines, 12)).toBe('£0.02')
  })
})

describe('mgdDutyForNetTake', () => {
  it('is 20% to the penny, without float drift', () => {
    expect(mgdDutyForNetTake(33.33)).toBe(6.67)
    expect(mgdDutyForNetTake(0.1 + 0.2)).toBe(0.06)
    expect(mgdDutyForNetTake(1234.56)).toBe(246.91)
    expect(mgdDutyForNetTake(null)).toBe(0)
  })
})
