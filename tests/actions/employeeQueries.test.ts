import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(),
}))

vi.mock('@/services/employees', () => ({
  EmployeeService: {
    getEmployeesRoster: vi.fn(),
  },
}))

import { checkUserPermission } from '@/app/actions/rbac'
import { getEmployeesRoster } from '@/app/actions/employeeQueries'
import { EmployeeService } from '@/services/employees'

describe('getEmployeesRoster action', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns roster employees with current-year holiday counts', async () => {
    ;(checkUserPermission as unknown as Mock).mockResolvedValue(true)
    ;(EmployeeService.getEmployeesRoster as unknown as Mock).mockResolvedValue({
      employees: [
        {
          employee_id: 'employee-1',
          first_name: 'Alex',
          last_name: 'Rowe',
          email_address: 'alex@example.com',
          job_title: 'Server',
          employment_start_date: '2024-01-10',
          status: 'Active',
          created_at: '2024-01-01T00:00:00Z',
          updated_at: '2024-01-01T00:00:00Z',
          holiday_days_current_year: 7,
        },
      ],
      pagination: {
        page: 1,
        pageSize: 50,
        totalCount: 1,
        totalPages: 1,
      },
      statusCounts: {
        all: 1,
        active: 1,
        former: 0,
        onboarding: 0,
        startedSeparation: 0,
      },
      filters: {
        statusFilter: 'Active',
        searchTerm: '',
      },
    })

    const result = await getEmployeesRoster({ page: 1, pageSize: 50 })

    expect(EmployeeService.getEmployeesRoster).toHaveBeenCalledWith({
      page: 1,
      pageSize: 50,
      searchTerm: '',
      statusFilter: 'Active',
    })
    expect(result.employees[0].holiday_days_current_year).toBe(7)
  })

  // siblings#9: the list banner showed raw Postgres text, including the FF-50 paging error.
  it.each([
    ['a Postgres error object', { code: '57014', message: 'canceling statement due to statement timeout' }],
    ['the paged holiday read', new Error('roster holiday days failed: canceling statement due to statement timeout')],
  ])('shows a plain message when %s fails, and logs the detail', async (_label, failure) => {
    ;(checkUserPermission as unknown as Mock).mockResolvedValue(true)
    ;(EmployeeService.getEmployeesRoster as unknown as Mock).mockRejectedValue(failure)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await getEmployeesRoster({ page: 1, pageSize: 50 })

    expect(result.error).toBe('The employee list could not be loaded. Please try again.')
    expect(result.employees).toEqual([])
    expect(consoleError).toHaveBeenCalledWith(
      '[getEmployeesRoster] Failed to fetch employees roster:',
      expect.objectContaining({ message: expect.stringContaining('statement timeout') }),
    )
    consoleError.mockRestore()
  })

  it('logs a thrown error itself, so a bug keeps its stack', async () => {
    const bug = new TypeError("Cannot read properties of undefined (reading 'employee_id')")
    ;(checkUserPermission as unknown as Mock).mockResolvedValue(true)
    ;(EmployeeService.getEmployeesRoster as unknown as Mock).mockRejectedValue(bug)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await getEmployeesRoster({ page: 1, pageSize: 50 })

    expect(result.error).toBe('The employee list could not be loaded. Please try again.')
    expect(consoleError).toHaveBeenCalledWith('[getEmployeesRoster] Failed to fetch employees roster:', bug)
    expect(bug.stack).toContain('TypeError')
    consoleError.mockRestore()
  })

  it('never asks the service for more than 100 rows a page', async () => {
    ;(checkUserPermission as unknown as Mock).mockResolvedValue(true)
    ;(EmployeeService.getEmployeesRoster as unknown as Mock).mockResolvedValue({ employees: [] })

    await getEmployeesRoster({ page: 1, pageSize: 100000 })
    await getEmployeesRoster({ page: 1, pageSize: -3 })

    const calls = (EmployeeService.getEmployeesRoster as unknown as Mock).mock.calls
    expect(calls[0][0]).toMatchObject({ pageSize: 100 })
    expect(calls[1][0]).toMatchObject({ pageSize: 50 })
  })

  it('does not call the service without employees:view permission', async () => {
    ;(checkUserPermission as unknown as Mock).mockResolvedValue(false)

    const result = await getEmployeesRoster()

    expect(EmployeeService.getEmployeesRoster).not.toHaveBeenCalled()
    expect(result.error).toBe('Insufficient permissions to view employees.')
    expect(result.employees).toEqual([])
  })
})
