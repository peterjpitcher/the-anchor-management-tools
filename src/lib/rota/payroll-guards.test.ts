import { describe, expect, it } from 'vitest'

import { hasPayrollVariance, payrollApprovalBlockers, validatePayrollPeriodRange } from './payroll-guards'

describe('hasPayrollVariance', () => {
  it('flags past planned shifts with no clocked time as variance', () => {
    expect(hasPayrollVariance(6, null, '2026-06-23', '2026-06-24')).toBe(true)
  })

  it('does not flag today or future planned shifts with no clocked time', () => {
    expect(hasPayrollVariance(6, null, '2026-06-24', '2026-06-24')).toBe(false)
    expect(hasPayrollVariance(6, null, '2026-06-25', '2026-06-24')).toBe(false)
  })

  it('uses the half-hour tolerance when actual time exists', () => {
    expect(hasPayrollVariance(6, 5.5, '2026-06-23', '2026-06-24')).toBe(false)
    expect(hasPayrollVariance(6, 5.49, '2026-06-23', '2026-06-24')).toBe(true)
  })
})

describe('validatePayrollPeriodRange', () => {
  it('rejects invalid date values', () => {
    expect(validatePayrollPeriodRange('2026-6-01', '2026-06-30')).toBe('Payroll period dates must be valid YYYY-MM-DD dates')
  })

  it('rejects an end date before the start date', () => {
    expect(validatePayrollPeriodRange('2026-06-30', '2026-06-01')).toBe('Payroll period end date must be on or after the start date')
  })

  it('allows a same-day or forward period', () => {
    expect(validatePayrollPeriodRange('2026-06-01', '2026-06-01')).toBeNull()
    expect(validatePayrollPeriodRange('2026-06-01', '2026-06-30')).toBeNull()
  })
})

describe('payrollApprovalBlockers', () => {
  const row = (overrides: Record<string, unknown>) => ({
    employeeName: 'Ryan B', employeeId: 'e1', date: '2026-11-27', department: 'bar',
    plannedHours: 5, actualHours: null, hourlyRate: 12.71, totalPay: null, flags: '',
    plannedStart: '19:00', plannedEnd: '00:00', actualStart: null, actualEnd: null,
    shiftId: 's1', sessionId: null, note: null, sessionNote: null,
    ...overrides,
  }) as Parameters<typeof payrollApprovalBlockers>[0][number]

  it('allows approval when everything is checked and closed', () => {
    expect(payrollApprovalBlockers([row({ flags: 'variance', sessionId: 'x' })])).toBeNull()
  })

  it('blocks a shift with no clock-in until it has a note', () => {
    expect(payrollApprovalBlockers([row({ flags: 'no_clock_in' })])).toContain('1 rota shift with no clock-in (Ryan B on 2026-11-27)')
    expect(payrollApprovalBlockers([row({ flags: 'no_clock_in', note: 'Called in sick, no cover' })])).toBeNull()
  })

  it('blocks unchecked and still-open clock-ins', () => {
    const result = payrollApprovalBlockers([
      row({ flags: 'not_checked', sessionId: 'a' }),
      row({ flags: 'still_clocked_in, not_checked', sessionId: 'b', employeeName: 'Mandy J' }),
    ])
    expect(result).toContain('1 still clocked in (Mandy J on 2026-11-27)')
    expect(result).toContain('1 clock-in not checked (Ryan B on 2026-11-27)')
  })
})
