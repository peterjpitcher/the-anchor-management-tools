'use server'

import { z } from 'zod'
import { checkUserPermission } from '@/app/actions/rbac'
import {
  getEmployeePaySettings,
  getEmployeeRateOverrides,
  type EmployeePaySettings,
  type EmployeeRateOverride,
} from '@/app/actions/pay-bands'
import { getEmployeeLeaveDays, getLeaveRequests, type EmployeeLeaveDay, type LeaveRequest } from '@/app/actions/leave'
import { getRotaSettings } from '@/app/actions/rota-settings'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { getHolidayYear } from '@/lib/leave/working-days'
import { getAgeBandRate, resolveHourlyRate } from '@/lib/rota/pay-calculator'
import { getEmployeeReliabilityData, type EmployeeReliabilityData } from '@/services/employee-reliability'
import { EmployeeService, type EmployeeNoteWithAuthor } from '@/services/employees'
import { getErrorMessage } from '@/lib/errors'
import type { EmployeeAttachment } from '@/types/database'

/**
 * Loaders for the parts of an employee record that are read on demand: the heavier tabs (Pay,
 * Holidays, Reliability), each read when it is opened, and the older notes and documents. The
 * record page no longer reads every tab's data up front. Every loader checks permission itself.
 */

const EmployeeIdSchema = z.string().uuid()
const NOT_FOUND = 'Employee not found.'

export interface EmployeePayTabData {
  paySettings: EmployeePaySettings | null
  overrides: EmployeeRateOverride[]
  currentRate: { rate: number; source: 'override' | 'age_band' } | null
  /** Why the current rate could not be worked out. Shown instead of a rate, never a guessed one. */
  currentRateError: string | null
  /** Why the settings or overrides could not be loaded. The tab then shows only this. */
  loadError: string | null
}

/**
 * The Pay tab: the pay settings, the rate overrides and today's rate. The rate is worked out from
 * the settings and overrides just read, with the age-band rate read alongside them, so nothing is
 * read twice and nothing waits on anything else.
 */
export async function getEmployeePayTabData(employeeId: string): Promise<{ data?: EmployeePayTabData; error?: string }> {
  if (!EmployeeIdSchema.safeParse(employeeId).success) return { error: NOT_FOUND }
  const [canViewEmployees, canViewPayroll] = await Promise.all([
    checkUserPermission('employees', 'view'),
    checkUserPermission('payroll', 'view'),
  ])
  if (!canViewEmployees && !canViewPayroll) return { error: 'You do not have permission to view pay details.' }

  const today = getTodayIsoDate()
  const [settingsResult, overridesResult, ageBand] = await Promise.all([
    getEmployeePaySettings(employeeId),
    getEmployeeRateOverrides(employeeId),
    getAgeBandRate(employeeId, today),
  ])

  const loadError =
    (settingsResult.success ? null : settingsResult.error) ??
    (overridesResult.success ? null : overridesResult.error)
  const paySettings = settingsResult.success ? settingsResult.data : null
  const overrides = overridesResult.success ? overridesResult.data : []

  // A failed read is shown as an error on the Pay tab, never as the age-band rate in its place.
  const rate = loadError
    ? null
    : resolveHourlyRate({ payType: paySettings?.pay_type ?? null, overrides, shiftDate: today, ageBand })

  return {
    data: {
      paySettings,
      overrides,
      currentRate: rate?.success ? rate.data : null,
      currentRateError: rate && !rate.success ? rate.error : null,
      loadError,
    },
  }
}

export interface EmployeeHolidaysTabData {
  /** Requests for `holidayYear` only. Other years load when they are chosen. */
  leaveRequests: LeaveRequest[]
  holidayYear: number
  leaveDays: EmployeeLeaveDay[]
  paySettings: EmployeePaySettings | null
  rotaSettings: { holidayYearStartMonth: number; holidayYearStartDay: number; defaultHolidayDays: number }
  canCreateLeave: boolean
  /** Why the leave or the allowance could not be loaded. The tab then says so. */
  loadError: string | null
}

/**
 * The Holidays tab: the dated leave rows (for the totals and the year list), the allowance, and
 * the requests for the current holiday year. The requests for another year come from
 * getLeaveRequests when that year is chosen.
 */
export async function getEmployeeHolidaysTabData(
  employeeId: string,
): Promise<{ data?: EmployeeHolidaysTabData; error?: string }> {
  if (!EmployeeIdSchema.safeParse(employeeId).success) return { error: NOT_FOUND }
  if (!(await checkUserPermission('employees', 'view'))) {
    return { error: 'You do not have permission to view this employee.' }
  }

  const settingsPromise = getRotaSettings()
  // The current holiday year depends on the settings; the requests start as soon as they arrive,
  // alongside the other reads.
  const requestsPromise = settingsPromise.then(async (settings) => {
    const holidayYear = getHolidayYear(getTodayIsoDate(), settings.holidayYearStartMonth, settings.holidayYearStartDay)
    return { holidayYear, result: await getLeaveRequests({ employeeId, holidayYear }) }
  })

  const [settings, requests, leaveDaysResult, paySettingsResult, canCreateLeave] = await Promise.all([
    settingsPromise,
    requestsPromise,
    getEmployeeLeaveDays(employeeId),
    getEmployeePaySettings(employeeId),
    checkUserPermission('leave', 'create'),
  ])

  // The pay settings hold the employee's own allowance, so a failed read there is a failure too.
  const loadError =
    (requests.result.success ? null : requests.result.error) ??
    (leaveDaysResult.success ? null : leaveDaysResult.error) ??
    (paySettingsResult.success ? null : paySettingsResult.error)

  return {
    data: {
      leaveRequests: requests.result.success ? requests.result.data : [],
      holidayYear: requests.holidayYear,
      leaveDays: leaveDaysResult.success ? leaveDaysResult.data : [],
      paySettings: paySettingsResult.success ? paySettingsResult.data : null,
      // Only what the tab uses: the rota settings also hold staff email addresses.
      rotaSettings: {
        holidayYearStartMonth: settings.holidayYearStartMonth,
        holidayYearStartDay: settings.holidayYearStartDay,
        defaultHolidayDays: settings.defaultHolidayDays,
      },
      canCreateLeave,
      loadError,
    },
  }
}

/** The Reliability tab: the employee's reliability scores and recent events. */
export async function getEmployeeReliabilityTabData(
  employeeId: string,
): Promise<{ data?: EmployeeReliabilityData; error?: string }> {
  if (!EmployeeIdSchema.safeParse(employeeId).success) return { error: NOT_FOUND }
  if (!(await checkUserPermission('employees', 'view'))) {
    return { error: 'You do not have permission to view this employee.' }
  }
  return { data: await getEmployeeReliabilityData(employeeId) }
}

const PageSchema = z.object({
  employeeId: z.string().uuid(),
  offset: z.number().int().min(0).max(100000),
})

/** Older notes on an employee record, for "Show older notes": the next page from `offset`. */
export async function getEmployeeNotesPage(
  employeeId: string,
  offset: number,
): Promise<{ data?: { notes: EmployeeNoteWithAuthor[]; hasMore: boolean }; error?: string }> {
  if (!PageSchema.safeParse({ employeeId, offset }).success) return { error: NOT_FOUND }
  if (!(await checkUserPermission('employees', 'view'))) {
    return { error: 'You do not have permission to view this employee.' }
  }
  try {
    return { data: await EmployeeService.getEmployeeNotesPage(employeeId, offset) }
  } catch (error) {
    return { error: getErrorMessage(error) }
  }
}

/** Older documents on an employee record, for "Show older documents": the next page from `offset`. */
export async function getEmployeeAttachmentsPage(
  employeeId: string,
  offset: number,
): Promise<{ data?: { attachments: EmployeeAttachment[]; hasMore: boolean }; error?: string }> {
  if (!PageSchema.safeParse({ employeeId, offset }).success) return { error: NOT_FOUND }
  if (!(await checkUserPermission('employees', 'view_documents'))) {
    return { error: 'You do not have permission to view employee documents.' }
  }
  try {
    return { data: await EmployeeService.getEmployeeAttachmentsPage(employeeId, offset) }
  } catch (error) {
    return { error: getErrorMessage(error) }
  }
}
