import { describe, expect, it } from 'vitest'

import { hasPayrollVariance, payrollApprovalBlockers, planAdjacentPayrollPeriodEdges, validatePayrollPeriodRange } from './payroll-guards'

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

describe('planAdjacentPayrollPeriodEdges', () => {
  const december = { year: 2026, month: 12, period_start: '2026-11-25', period_end: '2026-12-24' }
  const january = { year: 2027, month: 1, period_start: '2026-12-25', period_end: '2027-01-24' }
  const november = { year: 2026, month: 11, period_start: '2026-10-25', period_end: '2026-11-24' }

  it('moves the next month start when this month ends early, so no days fall between them', () => {
    expect(planAdjacentPayrollPeriodEdges('2026-11-25', '2026-12-17', november, january)).toEqual({
      ok: true,
      previousEnd: null,
      nextStart: '2026-12-18',
    })
  })

  it('moves the previous month end when this month starts earlier, so the periods do not overlap', () => {
    expect(planAdjacentPayrollPeriodEdges('2026-12-18', '2027-01-24', december, null)).toEqual({
      ok: true,
      previousEnd: '2026-12-17',
      nextStart: null,
    })
  })

  it('changes nothing when the periods already join', () => {
    expect(planAdjacentPayrollPeriodEdges('2026-11-25', '2026-12-24', november, january)).toEqual({
      ok: true,
      previousEnd: null,
      nextStart: null,
    })
  })

  it('refuses dates that would leave a neighbouring month with no days', () => {
    const result = planAdjacentPayrollPeriodEdges('2026-11-25', '2027-01-30', november, january)
    expect(result.ok).toBe(false)
  })

  it('refuses dates that would leave a neighbouring month with a single day, which the table forbids', () => {
    const result = planAdjacentPayrollPeriodEdges('2026-11-25', '2027-01-23', november, january)
    expect(result.ok).toBe(false)
  })
})
