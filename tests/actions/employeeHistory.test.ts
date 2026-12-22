// getEmployeeChangesSummary checks permission through checkUserPermission, like the rest of the
// Employees section (it used to call the user_has_permission RPC itself), and caps the rows read
// when a limit is given, so the Recent Changes panel asks for five rather than keeping five of 30
// days.
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

import { checkUserPermission } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server'
import { getEmployeeChangesSummary } from '@/app/actions/employee-history'

const EMPLOYEE_ID = '00000000-0000-4000-8000-000000000001'

function rpcClient(rows: unknown[]) {
  const limit = vi.fn().mockResolvedValue({ data: rows, error: null })
  const query = { limit, then: (resolve: (value: unknown) => unknown) => resolve({ data: rows, error: null }) }
  const rpc = vi.fn().mockReturnValue(query)
  ;(createClient as Mock).mockResolvedValue({ rpc })
  return { rpc, limit }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('getEmployeeChangesSummary', () => {
  it('checks employees view with checkUserPermission and never calls the permission RPC', async () => {
    ;(checkUserPermission as Mock).mockResolvedValue(true)
    const { rpc } = rpcClient([])

    await getEmployeeChangesSummary(EMPLOYEE_ID)

    expect(checkUserPermission).toHaveBeenCalledWith('employees', 'view')
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0][0]).toBe('get_employee_changes_summary')
  })

  it('refuses without employees view, before reading', async () => {
    ;(checkUserPermission as Mock).mockResolvedValue(false)
    const { rpc } = rpcClient([])
    const result = await getEmployeeChangesSummary(EMPLOYEE_ID)
    expect(result.error).toMatch(/Insufficient permissions/)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('caps the rows read when a limit is given', async () => {
    ;(checkUserPermission as Mock).mockResolvedValue(true)
    const { limit } = rpcClient([{ summary: 'Note added' }])
    const result = await getEmployeeChangesSummary(EMPLOYEE_ID, undefined, undefined, 5)
    expect(limit).toHaveBeenCalledWith(5)
    expect(result.data).toHaveLength(1)
  })
})
