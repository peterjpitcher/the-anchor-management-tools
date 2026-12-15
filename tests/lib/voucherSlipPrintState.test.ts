import { describe, expect, it } from 'vitest'
import {
  NOT_COLLECTED_REASON,
  NO_ANSWER_REASON,
  PRINT_REQUEST_STALE_MS,
  derivePrintState,
  describePrintState,
  isPrintRequestActive,
  type PrintRequestRow,
} from '@/lib/vouchers/slip-print-state'

const NOW = new Date('2026-12-15T14:40:00.000Z')

function row(overrides: Partial<PrintRequestRow> = {}): PrintRequestRow {
  return {
    id: 'r-1',
    kind: 'reprint',
    state: 'waiting',
    asked_at: '2026-12-15T14:38:00.000Z',
    taken_at: null,
    finished_at: null,
    reason: null,
    ...overrides,
  }
}

describe('derivePrintState', () => {
  it('shows a recent waiting request as waiting for the till', () => {
    const state = derivePrintState(row(), NOW)
    expect(state.state).toBe('waiting')
    expect(describePrintState(state)).toBe('Waiting for the till')
    expect(isPrintRequestActive(state)).toBe(true)
  })

  it('shows a recently taken request as in progress', () => {
    const state = derivePrintState(row({ state: 'taken', taken_at: '2026-12-15T14:39:00.000Z' }), NOW)
    expect(state.state).toBe('taken')
    expect(isPrintRequestActive(state)).toBe(true)
  })

  it('treats a request taken more than 15 minutes ago with no result as "No answer from the till"', () => {
    const taken = new Date(NOW.getTime() - PRINT_REQUEST_STALE_MS - 1000).toISOString()
    const state = derivePrintState(row({ state: 'taken', taken_at: taken }), NOW)
    expect(state).toEqual({ state: 'not_printed', reason: NO_ANSWER_REASON, at: null })
    expect(describePrintState(state)).toBe('No answer from the till')
    expect(isPrintRequestActive(state)).toBe(false)
  })

  it('treats a request nobody collected for over 15 minutes as over, so the button is not blocked for good', () => {
    const asked = new Date(NOW.getTime() - PRINT_REQUEST_STALE_MS - 1000).toISOString()
    const state = derivePrintState(row({ asked_at: asked }), NOW)
    expect(state).toEqual({ state: 'not_printed', reason: NOT_COLLECTED_REASON, at: null })
    expect(isPrintRequestActive(state)).toBe(false)
  })

  it('words a printed request with the London time and date', () => {
    // 14:32 UTC on 15 December is 14:32 in London (GMT).
    const state = derivePrintState(row({ state: 'printed', finished_at: '2026-12-15T14:32:00.000Z' }), NOW)
    expect(describePrintState(state)).toBe('Printed at 14:32 on 15 Dec 2026')
  })

  it('words a summer time print in London time, not UTC', () => {
    const state = derivePrintState(row({ state: 'printed', finished_at: '2026-07-10T13:05:00.000Z' }), NOW)
    expect(describePrintState(state)).toBe('Printed at 14:05 on 10 Jul 2026')
  })

  it('words a not-printed request with the till reason', () => {
    const state = derivePrintState(row({ state: 'not_printed', reason: 'Printer out of paper', finished_at: '2026-12-15T14:39:00.000Z' }), NOW)
    expect(describePrintState(state)).toBe('Not printed: Printer out of paper')
    expect(isPrintRequestActive(state)).toBe(false)
  })

  it('never says undefined, NaN or Invalid Date, even for a row with odd values', () => {
    const states = [
      derivePrintState(row({ asked_at: 'nonsense' }), NOW),
      derivePrintState(row({ state: 'taken', taken_at: null, asked_at: 'nonsense' }), NOW),
      derivePrintState(row({ state: 'not_printed', reason: null }), NOW),
      derivePrintState(row({ state: 'printed', finished_at: null }), NOW),
    ]
    for (const state of states) {
      const words = describePrintState(state) ?? ''
      for (const bad of ['undefined', 'NaN', 'Invalid Date']) expect(words).not.toContain(bad)
    }
  })

  it('says nothing when there has been no request', () => {
    expect(describePrintState(null)).toBeNull()
    expect(isPrintRequestActive(null)).toBe(false)
  })
})
