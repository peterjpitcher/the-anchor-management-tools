// The words Cashing Up, Performance shows for the till's figures. Made-up amounts, in pence.
import { describe, expect, it } from 'vitest'
import {
  formatPence,
  hoursWords,
  progressPercent,
  syncedAtWords,
  targetWords,
  tabologyWords,
  tradingDateWords,
} from '@/lib/till/performance-words'
import type { TillAgainstTarget } from '@/lib/till/performance'

function figures(overrides: Partial<TillAgainstTarget>): TillAgainstTarget {
  return { takings: 50_000, target: 100_000, toGo: 50_000, percent: 50, daysWithoutTarget: 0, ...overrides }
}

describe('targetWords', () => {
  it('says how much is left to go', () => {
    expect(targetWords(figures({}))).toBe('£500.00 to go to the £1,000.00 target')
  })

  it('says the target is reached when nothing is left to go', () => {
    expect(targetWords(figures({ takings: 100_000, toGo: 0, percent: 100 }))).toBe('Target of £1,000.00 reached')
  })

  it('says how far ahead when the target is beaten', () => {
    expect(targetWords(figures({ takings: 123_450, toGo: -23_450, percent: 123 }))).toBe(
      'Target of £1,000.00 reached, £234.50 ahead',
    )
  })

  it('says no target is set for a null target, never a target of zero', () => {
    expect(targetWords(figures({ target: null, toGo: null, percent: null }))).toBe('No target set')
    expect(targetWords(figures({ target: null, toGo: null, percent: null, daysWithoutTarget: 3 }))).toBe('No target set')
  })

  it('names the days with no target', () => {
    expect(targetWords(figures({ daysWithoutTarget: 1 }))).toBe('£500.00 to go to the £1,000.00 target (1 day has no target)')
    expect(targetWords(figures({ toGo: 0, daysWithoutTarget: 2 }))).toBe('Target of £1,000.00 reached (2 days have no target)')
  })
})

describe('progressPercent', () => {
  it('caps the bar at 100 and gives none without a target', () => {
    expect(progressPercent(figures({ percent: 38 }))).toBe(38)
    expect(progressPercent(figures({ percent: 140 }))).toBe(100)
    expect(progressPercent(figures({ target: null, toGo: null, percent: null }))).toBeNull()
  })
})

describe('hoursWords', () => {
  it('reads each shape of opening hours', () => {
    expect(hoursWords({ opens: '12:00', closes: '22:00' })).toBe('Open 12:00 to 22:00')
    expect(hoursWords({ closed: true })).toBe('Closed today')
    expect(hoursWords({ unknown: true })).toBe('Opening hours not known yet')
  })
})

describe('dates', () => {
  it('names the trading date on the London calendar', () => {
    expect(tradingDateWords('2026-07-14')).toBe('Tuesday 14 July')
  })

  it('shows when targets were copied on the London clock, in summer time too', () => {
    // 21:05 UTC on 14 July is 22:05 in London (BST).
    expect(syncedAtWords('2026-07-14T21:05:00Z')).toBe('14 Jul 2026, 22:05')
  })

  it('formats pence as pounds', () => {
    expect(formatPence(123_456)).toBe('£1,234.56')
    expect(formatPence(0)).toBe('£0.00')
  })
})

describe('tabologyWords', () => {
  it('names the first and last dates from Tabology, or the one date', () => {
    expect(tabologyWords({ from: '2026-11-09', to: '2026-11-28' })).toBe(
      'Includes takings imported from Tabology, Monday 9 November to Saturday 28 November.',
    )
    expect(tabologyWords({ from: '2026-11-28', to: '2026-11-28' })).toBe(
      'Includes takings imported from Tabology, on Saturday 28 November.',
    )
  })
})
