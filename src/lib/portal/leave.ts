import type { LeaveRequest } from '@/app/actions/leave'
import { getRotaSettings } from '@/app/actions/rota-settings'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { consumesAllowance, getAllowanceConsumingTypes } from '@/lib/leave/leave-types'
import { countAllowanceDays, formatHolidayYear, getHolidayYear, getHolidayYearBounds } from '@/lib/leave/working-days'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * My Holiday's data, read once for the page. Not a server action: the caller passes the employee
 * id it resolved from the session (src/lib/portal/worker.ts), and every read is filtered to it
 * with the service-role client. Staff are on rolled-up holiday pay, so there is no allowance to
 * show: only the days taken this holiday year and their own requests.
 */

export type PortalLeaveData = {
  holidayYearLabel: string
  requests: LeaveRequest[] | null
  usedDays: number | null
  errors: string[]
}

const REQUEST_COLUMNS =
  'id, employee_id, start_date, end_date, note, status, manager_note, reviewed_by, reviewed_at, holiday_year, created_at, updated_at, leave_type'

export async function loadPortalLeave(employeeId: string, today: string = getTodayIsoDate()): Promise<PortalLeaveData> {
  const admin = createAdminClient()
  const settings = await getRotaSettings()
  const { holidayYearStartMonth: month, holidayYearStartDay: day } = settings
  const holidayYear = getHolidayYear(today, month, day)
  const current = getHolidayYearBounds(holidayYear, month, day)
  // History covers this holiday year and the one before; anything older is for a manager to look up.
  const historyFrom = getHolidayYearBounds(holidayYear - 1, month, day).startDate

  const [requestsResult, dayRowsResult, allowanceConsuming] = await Promise.all([
    admin
      .from('leave_requests')
      .select(REQUEST_COLUMNS)
      .eq('employee_id', employeeId)
      .gte('end_date', historyFrom)
      .order('created_at', { ascending: false }),
    admin
      .from('leave_days')
      .select('leave_date, leave_requests!inner(status, leave_type)')
      .eq('employee_id', employeeId)
      .gte('leave_date', current.startDate)
      .lte('leave_date', current.endDate),
    getAllowanceConsumingTypes(admin).catch(() => null),
  ])

  const errors: string[] = []
  if (requestsResult.error) {
    console.error('[portal leave] Failed to load leave requests:', {
      code: requestsResult.error.code,
      message: requestsResult.error.message,
    })
    errors.push('Your holiday requests could not be loaded. Refresh the page to try again.')
  }

  let usedDays: number | null = null
  if (dayRowsResult.error || !allowanceConsuming) {
    if (dayRowsResult.error) {
      console.error('[portal leave] Failed to load holiday days:', {
        code: dayRowsResult.error.code,
        message: dayRowsResult.error.message,
      })
    }
    errors.push('Your holiday total could not be loaded. Refresh the page to try again.')
  } else {
    type DayRow = {
      leave_date: string
      leave_requests:
        | { status: string; leave_type: string | null }
        | { status: string; leave_type: string | null }[]
        | null
    }
    // Approved days only, counted per day inside this holiday year, as the manager screens count them.
    usedDays = countAllowanceDays(
      ((dayRowsResult.data ?? []) as DayRow[]).flatMap((row) => {
        const request = Array.isArray(row.leave_requests) ? row.leave_requests[0] : row.leave_requests
        if (!request || request.status !== 'approved') return []
        return [{ leave_date: String(row.leave_date), consumes_allowance: consumesAllowance(request.leave_type, allowanceConsuming) }]
      }),
    )
  }

  return {
    holidayYearLabel: formatHolidayYear(holidayYear, month, day),
    requests: requestsResult.error ? null : ((requestsResult.data ?? []) as LeaveRequest[]),
    usedDays,
    errors,
  }
}
