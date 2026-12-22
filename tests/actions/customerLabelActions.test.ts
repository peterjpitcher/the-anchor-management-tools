import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/supabase/current-user', () => ({
  getCurrentUser: vi.fn(async () => ({ user: { id: 'user-1', email: 'staff@example.com' }, error: null })),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { checkUserPermission } from '@/app/actions/rbac'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  assignLabelToCustomer,
  createCustomerLabel,
  removeLabelFromCustomer,
} from '@/app/actions/customer-labels'
import { getBulkCustomerLabels } from '@/app/actions/customer-labels-bulk'

const mockedPermission = checkUserPermission as unknown as Mock
const mockedCreateAdminClient = createAdminClient as unknown as Mock

const CUSTOMER_ID = '0b6f6a52-3c55-4f4e-9b9e-1f2a3b4c5d6e'
const LABEL_ID = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f'

const insert = vi.fn(async () => ({ error: null }))

beforeEach(() => {
  vi.clearAllMocks()
  mockedCreateAdminClient.mockReturnValue({
    from: () => ({
      insert,
      delete: () => ({
        eq: () => ({ eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: { customer_id: CUSTOMER_ID }, error: null }) }) }) }),
      }),
    }),
  })
})

describe('customer label permissions', () => {
  it('lets customers:manage assign and remove a label without customers:edit', async () => {
    mockedPermission.mockImplementation(async (_module: string, action: string) => action === 'manage')

    const assigned = await assignLabelToCustomer({ customer_id: CUSTOMER_ID, label_id: LABEL_ID })
    const removed = await removeLabelFromCustomer(CUSTOMER_ID, LABEL_ID)

    expect(assigned).toEqual({ success: true })
    expect(removed).toEqual({ success: true })
  })

  it('still lets customers:edit assign a label', async () => {
    mockedPermission.mockImplementation(async (_module: string, action: string) => action === 'edit')

    expect(await assignLabelToCustomer({ customer_id: CUSTOMER_ID, label_id: LABEL_ID })).toEqual({ success: true })
  })

  it('refuses someone with view only', async () => {
    mockedPermission.mockImplementation(async (_module: string, action: string) => action === 'view')

    expect(await assignLabelToCustomer({ customer_id: CUSTOMER_ID, label_id: LABEL_ID })).toEqual({
      error: 'Insufficient permissions',
    })
    expect(insert).not.toHaveBeenCalled()
  })
})

describe('customer label validation', () => {
  beforeEach(() => {
    mockedPermission.mockResolvedValue(true)
  })

  it('returns the first validation message instead of a generic failure', async () => {
    const result = await createCustomerLabel({ name: '', color: '#123456' })

    expect(result).toEqual({ error: 'Label name is required' })
  })

  it('refuses ids that are not uuids', async () => {
    expect(await assignLabelToCustomer({ customer_id: 'nope', label_id: LABEL_ID })).toEqual({
      error: 'Invalid customer id',
    })
    expect(await getBulkCustomerLabels(['nope'])).toEqual({ error: 'Invalid customer id' })
  })

  it('caps the bulk label read', async () => {
    const ids = Array.from({ length: 501 }, () => CUSTOMER_ID)

    const result = await getBulkCustomerLabels(ids)

    expect(result.error).toContain('at most 500')
  })
})
