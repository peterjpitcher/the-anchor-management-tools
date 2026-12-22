// The employee record page: bank and health rows are read only for a viewer allowed to see them,
// and always with named columns rather than select('*').
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ queries: [] as Array<{ table: string; select: unknown }> }))

function client() {
  return {
    from: (table: string) => {
      const entry = { table, select: undefined as unknown }
      state.queries.push(entry)
      const builder: Record<string, unknown> = {}
      for (const method of ['eq', 'in', 'order', 'limit']) builder[method] = () => builder
      builder.select = (columns: unknown) => { entry.select = columns; return builder }
      builder.maybeSingle = async () => (table === 'employees'
        ? { data: { employee_id: 'employee-1', first_name: 'Alex' }, error: null }
        : { data: null, error: null })
      builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: [], error: null })
      return builder
    },
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()) }))

import { EmployeeService } from '@/services/employees'

const tables = () => state.queries.map((query) => query.table)

beforeEach(() => {
  state.queries = []
})

describe('getEmployeeByIdWithDetails sensitive reads', () => {
  it('does not read the bank or health rows when the viewer may not see them', async () => {
    const result = await EmployeeService.getEmployeeByIdWithDetails('employee-1', { includeFinancial: false, includeHealth: false })

    expect(tables()).not.toContain('employee_financial_details')
    expect(tables()).not.toContain('employee_health_records')
    expect(result.financialDetails).toBeNull()
    expect(result.healthRecord).toBeNull()
    expect(result.loadErrors.financial).toBeUndefined()
  })

  it('reads them with named columns for a viewer who may see them', async () => {
    await EmployeeService.getEmployeeByIdWithDetails('employee-1')

    for (const table of ['employee_financial_details', 'employee_health_records']) {
      const query = state.queries.find((entry) => entry.table === table)
      expect(query).toBeDefined()
      expect(query!.select).not.toBe('*')
      expect(String(query!.select)).toContain('employee_id')
    }
  })
})
