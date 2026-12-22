'use server'

import { checkUserPermission } from './rbac'
import { EmployeeService, type EmployeeRosterEmployee } from '@/services/employees'
import { clampEmployeeRosterPageSize } from '@/lib/employees/roster-paging'

type EmployeeStatus = 'all' | 'Active' | 'Former' | 'Onboarding' | 'Started Separation'

interface EmployeeRosterRequest {
  page?: number
  pageSize?: number
  searchTerm?: string
  statusFilter?: EmployeeStatus
}

interface EmployeeRosterPagination {
  page: number
  pageSize: number
  totalCount: number
  totalPages: number
}

interface EmployeeStatusCounts {
  all: number
  /** The Active status only; staff on notice are in startedSeparation, not here. */
  active: number
  former: number
  onboarding: number
  startedSeparation: number
  /** Active plus on notice: everyone still working. Optional so older callers and fixtures still fit. */
  working?: number
}

interface EmployeeRosterFilters {
  statusFilter: EmployeeStatus
  searchTerm: string
}

export interface EmployeeRosterResult {
  employees: EmployeeRosterEmployee[]
  pagination: EmployeeRosterPagination
  statusCounts: EmployeeStatusCounts
  filters: EmployeeRosterFilters
  error?: string
}

export async function getEmployeesRoster(
  request: EmployeeRosterRequest = {}
): Promise<EmployeeRosterResult> {
  const canView = await checkUserPermission('employees', 'view')

  const pageSize = clampEmployeeRosterPageSize(request.pageSize)
  const requestedPage = typeof request.page === 'number' && request.page > 0 ? request.page : 1
  const rawStatus = request.statusFilter ?? 'Active'
  const statusFilter: EmployeeStatus = rawStatus === 'all' ? 'all' : (['Active', 'Former', 'Onboarding', 'Started Separation'].includes(rawStatus) ? rawStatus : 'Active')
  const searchTerm = (request.searchTerm ?? '').trim()

  const emptyResult = {
    employees: [],
    pagination: {
      page: requestedPage,
      pageSize,
      totalCount: 0,
      totalPages: 0
    },
    statusCounts: {
      all: 0,
      active: 0,
      former: 0,
      onboarding: 0,
      startedSeparation: 0,
      working: 0
    },
    filters: {
      statusFilter,
      searchTerm
    },
    error: canView ? undefined : 'Insufficient permissions to view employees.'
  }

  if (!canView) {
    return emptyResult
  }

  try {
    const result = await EmployeeService.getEmployeesRoster({
      page: requestedPage,
      pageSize,
      searchTerm,
      statusFilter
    })

    return result;
  } catch (error: unknown) {
    // The service throws raw Postgres and paging errors ("roster holiday days failed: canceling
    // statement due to statement timeout"). That text is for the log; the list banner says it
    // plainly, and its Try Again button runs the read again. The error itself is logged, so a
    // thrown TypeError keeps its stack.
    console.error('[getEmployeesRoster] Failed to fetch employees roster:', error)
    return {
      ...emptyResult,
      error: 'The employee list could not be loaded. Please try again.'
    }
  }
}
