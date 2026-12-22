import { describe, expect, it } from 'vitest'

import { allowanceDaysByRequestYear, overAllowanceWarning, summariseHolidayUsage, type UsageDayRow } from '@/lib/leave/holiday-usage'

const consuming = new Set(['holiday'])
const day = (leave_date: string, status: string, request_id = 'r1', leave_type: string | null = 'holiday', employee_id = 'e1'): UsageDayRow =>
  ({ employee_id, leave_date, request_id, status, leave_type })

describe('summariseHolidayUsage', () => {
  it('counts approved and pending allowance days for one employee inside the year only', () => {
    const rows = [
      day('2026-03-31', 'approved'), // previous holiday year
      day('2026-04-01', 'approved'),
      day('2026-04-02', 'approved'),
      day('2026-05-01', 'pending', 'r2'),
      day('2026-05-02', 'approved', 'r3', 'unavailable'), // does not consume allowance
      day('2026-05-03', 'approved', 'r4', 'holiday', 'e2'), // someone else
    ]
    expect(summariseHolidayUsage(rows, 'e1', { startDate: '2026-04-01', endDate: '2027-03-31' }, consuming)).toEqual({
      count: 2,
      pendingCount: 1,
    })
  })
})

describe('allowanceDaysByRequestYear', () => {
  it('charges a request across a year boundary to the year each day falls in', () => {
    const rows = [day('2027-03-30', 'pending'), day('2027-03-31', 'pending'), day('2027-04-01', 'pending')]
    expect(allowanceDaysByRequestYear(rows, consuming, { month: 4, day: 1 })).toEqual({ 'r1:2026': 2, 'r1:2027': 1 })
  })
})

describe('overAllowanceWarning', () => {
  it('warns only when over the allowance', () => {
    expect(overAllowanceWarning('Sam', 28, 28)).toBeNull()
    expect(overAllowanceWarning('Sam', 30, 28)).toBe('Sam has now used 30 of 28 holiday days this year, 2 days over their allowance.')
    expect(overAllowanceWarning('Sam', 30, 0)).toBeNull()
  })
})
