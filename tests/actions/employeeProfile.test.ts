// The employee record's on-demand loaders (src/app/actions/employee-profile.ts).
//
// The record page used to read every tab's data before it showed anything: pay, overrides, every
// leave request in every year, leave days, rota settings, reliability, signing and till. Then it
// read the current rate, which read the pay settings and overrides again. The heavier tabs now
// load themselves when opened, the Pay tab reads its rate alongside its settings and reuses them,
// the Holidays tab reads one year of requests at a time, and notes and documents come a page at
// a time.
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/app/actions/pay-bands', () => ({
  getEmployeePaySettings: vi.fn(),
  getEmployeeRateOverrides: vi.fn(),
}))
vi.mock('@/lib/rota/pay-calculator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rota/pay-calculator')>()),
  getAgeBandRate: vi.fn(),
  getHourlyRate: vi.fn(),
}))
vi.mock('@/app/actions/leave', () => ({ getLeaveRequests: vi.fn(), getEmployeeLeaveDays: vi.fn() }))
vi.mock('@/app/actions/rota-settings', () => ({ getRotaSettings: vi.fn() }))
vi.mock('@/services/employee-reliability', () => ({ getEmployeeReliabilityData: vi.fn() }))
vi.mock('@/services/employees', () => ({
  EmployeeService: { getEmployeeNotesPage: vi.fn(), getEmployeeAttachmentsPage: vi.fn() },
}))
vi.mock('@/lib/dateUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dateUtils')>()),
  getTodayIsoDate: () => '2026-12-19',
}))

import { checkUserPermission } from '@/app/actions/rbac'
import { getEmployeePaySettings, getEmployeeRateOverrides } from '@/app/actions/pay-bands'
import { getAgeBandRate, getHourlyRate } from '@/lib/rota/pay-calculator'
import { getEmployeeLeaveDays, getLeaveRequests } from '@/app/actions/leave'
import { getRotaSettings } from '@/app/actions/rota-settings'
import { getEmployeeReliabilityData } from '@/services/employee-reliability'
import { EmployeeService } from '@/services/employees'
import {
  getEmployeeAttachmentsPage,
  getEmployeeHolidaysTabData,
  getEmployeeNotesPage,
  getEmployeePayTabData,
  getEmployeeReliabilityTabData,
} from '@/app/actions/employee-profile'

const EMPLOYEE_ID = '00000000-0000-4000-8000-000000000001'
const permission = checkUserPermission as unknown as Mock

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  permission.mockResolvedValue(true)
})

describe('getEmployeePayTabData', () => {
  it('reads the settings, the overrides and the age-band rate side by side, and never re-reads them', async () => {
    const settings = deferred<unknown>()
    const overrides = deferred<unknown>()
    const ageBand = deferred<unknown>()
    ;(getEmployeePaySettings as Mock).mockReturnValue(settings.promise)
    ;(getEmployeeRateOverrides as Mock).mockReturnValue(overrides.promise)
    ;(getAgeBandRate as Mock).mockReturnValue(ageBand.promise)

    const pending = getEmployeePayTabData(EMPLOYEE_ID)
    await vi.waitFor(() => expect(getAgeBandRate).toHaveBeenCalledWith(EMPLOYEE_ID, '2026-12-19'))
    // All three started before any of them answered.
    expect(getEmployeePaySettings).toHaveBeenCalledTimes(1)
    expect(getEmployeeRateOverrides).toHaveBeenCalledTimes(1)

    settings.resolve({ success: true, data: { pay_type: 'hourly' } })
    overrides.resolve({
      success: true,
      data: [
        { id: 'o2', hourly_rate: 14, effective_from: '2027-01-01' },
        { id: 'o1', hourly_rate: 13.5, effective_from: '2026-10-01' },
      ],
    })
    ageBand.resolve({ success: true, data: { rate: 12.21, source: 'age_band' } })

    const result = await pending
    expect(result.data?.currentRate).toEqual({ rate: 13.5, source: 'override' })
    expect(result.data?.overrides).toHaveLength(2)
    expect(getHourlyRate).not.toHaveBeenCalled()
  })

  it('shows a failed settings read as the load error, with no rate guessed', async () => {
    ;(getEmployeePaySettings as Mock).mockResolvedValue({ success: false, error: 'Settings failed.' })
    ;(getEmployeeRateOverrides as Mock).mockResolvedValue({ success: true, data: [] })
    ;(getAgeBandRate as Mock).mockResolvedValue({ success: true, data: { rate: 12.21, source: 'age_band' } })

    const result = await getEmployeePayTabData(EMPLOYEE_ID)
    expect(result.data).toMatchObject({ loadError: 'Settings failed.', currentRate: null, currentRateError: null })
  })

  it('refuses a viewer with neither employees view nor payroll view, before reading anything', async () => {
    permission.mockResolvedValue(false)
    const result = await getEmployeePayTabData(EMPLOYEE_ID)
    expect(result.error).toMatch(/permission/)
    expect(getEmployeePaySettings).not.toHaveBeenCalled()
    expect(getAgeBandRate).not.toHaveBeenCalled()
  })
})

describe('getEmployeeHolidaysTabData', () => {
  beforeEach(() => {
    ;(getRotaSettings as Mock).mockResolvedValue({
      holidayYearStartMonth: 4,
      holidayYearStartDay: 1,
      defaultHolidayDays: 28,
      managerEmail: 'manager@example.com',
      accountantEmail: 'accounts@example.com',
    })
    ;(getLeaveRequests as Mock).mockResolvedValue({ success: true, data: [] })
    ;(getEmployeeLeaveDays as Mock).mockResolvedValue({ success: true, data: [] })
    ;(getEmployeePaySettings as Mock).mockResolvedValue({ success: true, data: null })
  })

  it('reads only the current holiday year of requests, and hands on only the year settings', async () => {
    const result = await getEmployeeHolidaysTabData(EMPLOYEE_ID)

    // 19 December 2026 falls in the holiday year that began on 1 April 2026.
    expect(getLeaveRequests).toHaveBeenCalledWith({ employeeId: EMPLOYEE_ID, holidayYear: 2026 })
    expect(result.data?.holidayYear).toBe(2026)
    expect(result.data?.rotaSettings).toEqual({ holidayYearStartMonth: 4, holidayYearStartDay: 1, defaultHolidayDays: 28 })
    expect(result.data?.canCreateLeave).toBe(true)
    expect(permission).toHaveBeenCalledWith('leave', 'create')
  })

  it('says so when the requests could not be loaded', async () => {
    ;(getLeaveRequests as Mock).mockResolvedValue({ success: false, error: 'Requests failed.' })
    const result = await getEmployeeHolidaysTabData(EMPLOYEE_ID)
    expect(result.data?.loadError).toBe('Requests failed.')
  })

  it('refuses a viewer without employees view', async () => {
    permission.mockResolvedValue(false)
    const result = await getEmployeeHolidaysTabData(EMPLOYEE_ID)
    expect(result.error).toMatch(/permission/)
    expect(getRotaSettings).not.toHaveBeenCalled()
  })
})

describe('getEmployeeReliabilityTabData', () => {
  it('checks employees view before reading', async () => {
    permission.mockResolvedValue(false)
    expect((await getEmployeeReliabilityTabData(EMPLOYEE_ID)).error).toMatch(/permission/)
    expect(getEmployeeReliabilityData).not.toHaveBeenCalled()
  })

  it('rejects an id that is not a uuid', async () => {
    expect((await getEmployeeReliabilityTabData('not-an-id')).error).toBe('Employee not found.')
  })
})

describe('older notes and documents', () => {
  it('reads the next page of notes from the offset given', async () => {
    ;(EmployeeService.getEmployeeNotesPage as Mock).mockResolvedValue({ notes: [], hasMore: false })
    const result = await getEmployeeNotesPage(EMPLOYEE_ID, 50)
    expect(EmployeeService.getEmployeeNotesPage).toHaveBeenCalledWith(EMPLOYEE_ID, 50)
    expect(result.data).toEqual({ notes: [], hasMore: false })
  })

  it('reads older documents only for holders of view documents', async () => {
    permission.mockImplementation(async (_module: string, action: string) => action !== 'view_documents')
    const result = await getEmployeeAttachmentsPage(EMPLOYEE_ID, 50)
    expect(result.error).toMatch(/permission/)
    expect(EmployeeService.getEmployeeAttachmentsPage).not.toHaveBeenCalled()
  })
})
