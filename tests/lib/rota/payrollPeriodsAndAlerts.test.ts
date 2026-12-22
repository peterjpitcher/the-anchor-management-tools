import { describe, expect, it } from 'vitest'

import { planNewPayrollPeriodDates } from '@/lib/rota/payroll-periods'
import { parsePayrollMonthParams } from '@/lib/rota/payroll-guards'
import { earningsOverThreshold } from '@/lib/rota/payroll-earnings-alert'
import { payrollRateLabel } from '@/lib/rota/email-templates'
import { shiftEditAffectsPay } from '@/lib/rota/payroll-approval-invalidation'

describe('planNewPayrollPeriodDates', () => {
  it('uses the 25th to 24th when the month has no neighbours', () => {
    expect(planNewPayrollPeriodDates(2027, 3, null, null)).toEqual({ period_start: '2027-02-25', period_end: '2027-03-24' })
  })

  it('starts the day after the previous month ends, so a moved end leaves no gap', () => {
    // December was cut to end on 17 December; January must start on the 18th, not the 25th.
    expect(planNewPayrollPeriodDates(2027, 1, { period_end: '2026-12-17' }, null)).toEqual({
      period_start: '2026-12-18',
      period_end: '2027-01-24',
    })
  })

  it('ends the day before the next month starts, so it never overlaps it', () => {
    expect(planNewPayrollPeriodDates(2027, 2, { period_end: '2027-01-24' }, { period_start: '2027-02-20' })).toEqual({
      period_start: '2027-01-25',
      period_end: '2027-02-19',
    })
  })

  it('keeps a month a month long when the previous month ended after the usual end date', () => {
    expect(planNewPayrollPeriodDates(2027, 2, { period_end: '2027-02-26' }, null)).toEqual({
      period_start: '2027-02-27',
      period_end: '2027-03-26',
    })
  })

  it('refuses when the neighbours leave no room', () => {
    expect(planNewPayrollPeriodDates(2027, 2, { period_end: '2027-02-10' }, { period_start: '2027-02-11' })).toBeNull()
  })
})

describe('parsePayrollMonthParams', () => {
  it('reads a real month', () => {
    expect(parsePayrollMonthParams({ year: '2026', month: '12' })).toEqual({ year: 2026, month: 12 })
  })

  it('rejects month 13, month 0, junk and a missing half', () => {
    expect(parsePayrollMonthParams({ year: '2026', month: '13' })).toBeNull()
    expect(parsePayrollMonthParams({ year: '2026', month: '0' })).toBeNull()
    expect(parsePayrollMonthParams({ year: '2026abc', month: '5' })).toBeNull()
    expect(parsePayrollMonthParams({ year: '2026' })).toBeNull()
  })
})

describe('earningsOverThreshold', () => {
  it('compares pay including 12.07% holiday pay, and reports that figure', () => {
    // £760 basic is £851.73 with holiday pay: over £833, which basic alone hid.
    expect(earningsOverThreshold([
      { name: 'Busy Bee', totalPay: 760 },
      { name: 'Steady Eddie', totalPay: 700 },
      { name: 'Salaried', totalPay: null },
    ])).toEqual([{ name: 'Busy Bee', totalPay: 851.73 }])
  })
})

describe('payrollRateLabel', () => {
  it('shows one rate, or Varies with every rate', () => {
    expect(payrollRateLabel({ hourlyRate: 12.71, hourlyRates: [12.71] })).toBe('£12.71')
    expect(payrollRateLabel({ hourlyRate: 10.85, hourlyRates: [10.85, 12.71] })).toBe('Varies (£10.85, £12.71)')
    // A snapshot frozen before hourlyRates existed.
    expect(payrollRateLabel({ hourlyRate: 12 })).toBe('£12.00')
  })
})

describe('shiftEditAffectsPay', () => {
  const shift = { shift_date: '2026-11-03', start_time: '18:00:00', end_time: '23:00:00', unpaid_break_minutes: 0, is_overnight: false, status: 'scheduled', employee_id: 'e1' }

  it('ignores a re-save with the same times written differently', () => {
    expect(shiftEditAffectsPay(shift, { ...shift, start_time: '18:00' })).toBe(false)
  })

  it('sees a time, break, status or employee change', () => {
    expect(shiftEditAffectsPay(shift, { ...shift, end_time: '22:00' })).toBe(true)
    expect(shiftEditAffectsPay(shift, { ...shift, unpaid_break_minutes: 30 })).toBe(true)
    expect(shiftEditAffectsPay(shift, { ...shift, status: 'sick' })).toBe(true)
    expect(shiftEditAffectsPay(shift, { ...shift, status: 'cancelled' })).toBe(true)
    expect(shiftEditAffectsPay(shift, { ...shift, employee_id: 'e2' })).toBe(true)
  })
})
