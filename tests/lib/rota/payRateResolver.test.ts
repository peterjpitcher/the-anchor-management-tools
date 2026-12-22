// The one rate rule (owner decision, December 2026): pay the higher of the personal rate and the
// age-band rate in force on the date. A personal rate used to win for ever, so a minimum wage rise
// or a birthday into a higher band left someone paid below the band rate.
import { describe, expect, it } from 'vitest'

import { latestEffective, resolveHourlyRateOn, type EmployeeRateInputs } from '@/lib/rota/pay-rate-resolver'

const bands = [
  { id: 'under21', min_age: 18, max_age: 20 },
  { id: 'adult', min_age: 21, max_age: null },
]

function inputs(overrides: EmployeeRateInputs['overrides'], dateOfBirth: string | null = '2005-06-15'): EmployeeRateInputs {
  return {
    overrides,
    dateOfBirth,
    bands,
    bandRates: new Map([
      ['under21', [{ hourly_rate: '10.00', effective_from: '2025-04-01' }, { hourly_rate: 10.85, effective_from: '2026-04-01' }]],
      ['adult', [{ hourly_rate: 12.21, effective_from: '2025-04-01' }, { hourly_rate: '12.71', effective_from: '2026-04-01' }]],
    ]),
  }
}

describe('resolveHourlyRateOn', () => {
  it('pays the personal rate when it is above the band rate', () => {
    expect(resolveHourlyRateOn(inputs([{ hourly_rate: 13.5, effective_from: '2025-01-01' }]), '2026-05-01')).toMatchObject({
      rate: 13.5,
      source: 'override',
    })
  })

  it('pays the band rate once a minimum wage rise overtakes the personal rate', () => {
    const personal = [{ hourly_rate: 10.5, effective_from: '2025-01-01' }]
    expect(resolveHourlyRateOn(inputs(personal), '2026-03-31')).toMatchObject({ rate: 10.5, source: 'override' })
    expect(resolveHourlyRateOn(inputs(personal), '2026-04-01')).toMatchObject({ rate: 10.85, source: 'age_band' })
  })

  it('pays the adult band from the 21st birthday even with a lower personal rate', () => {
    const personal = [{ hourly_rate: 11, effective_from: '2025-01-01' }]
    expect(resolveHourlyRateOn(inputs(personal), '2026-06-14')).toMatchObject({ rate: 11, source: 'override' })
    expect(resolveHourlyRateOn(inputs(personal), '2026-06-15')).toMatchObject({ rate: 12.71, source: 'age_band', sourceKey: 'band:adult' })
  })

  it('uses only rates already in force on the date, whatever order they arrive in', () => {
    const personal = [
      { hourly_rate: 14, effective_from: '2026-09-01' },
      { hourly_rate: 13, effective_from: '2026-01-01' },
    ]
    expect(resolveHourlyRateOn(inputs(personal), '2026-08-31')).toMatchObject({ rate: 13 })
    expect(resolveHourlyRateOn(inputs(personal), '2026-09-01')).toMatchObject({ rate: 14 })
  })

  it('falls back to the personal rate when there is no date of birth, and to null with neither', () => {
    expect(resolveHourlyRateOn(inputs([{ hourly_rate: 12, effective_from: '2025-01-01' }], null), '2026-05-01')).toMatchObject({ rate: 12 })
    expect(resolveHourlyRateOn(inputs([], null), '2026-05-01')).toBeNull()
  })

  it('treats a tie as the personal rate', () => {
    expect(resolveHourlyRateOn(inputs([{ hourly_rate: 10.85, effective_from: '2025-01-01' }]), '2026-05-01')?.source).toBe('override')
  })
})

describe('latestEffective', () => {
  it('returns null when nothing is in force yet', () => {
    expect(latestEffective([{ effective_from: '2027-01-01' }], '2026-12-31')).toBeNull()
  })
})
