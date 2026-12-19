import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn(),
}))

import { checkUserPermission } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server'
import { removeProjectContact } from '@/app/actions/oj-projects/project-contacts'
import { disableWorkType, updateWorkType } from '@/app/actions/oj-projects/work-types'
import { disableRecurringCharge, updateRecurringCharge } from '@/app/actions/oj-projects/recurring-charges'
import { deleteProject, updateProject, updateProjectStatus } from '@/app/actions/oj-projects/projects'
import { deleteEntry, updateEntry } from '@/app/actions/oj-projects/entries'

const mockedPermission = checkUserPermission as unknown as Mock
const mockedCreateClient = createClient as unknown as Mock

const mockGetUser = vi.fn().mockResolvedValue({ data: { user: { id: 'mock-user', email: 'mock@test.com' } } })
const mockAuth = { getUser: mockGetUser }

describe('OJ project action mutation row-effect guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedPermission.mockResolvedValue(true)
    mockGetUser.mockResolvedValue({ data: { user: { id: 'mock-user', email: 'mock@test.com' } } })
  })

  it('returns project-contact-not-found when contact delete affects no rows', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table !== 'oj_project_contacts') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          delete: vi.fn(),
        }
      }),
    })

    const formData = new FormData()
    formData.set('id', 'project-contact-1')

    const result = await removeProjectContact(formData)

    expect(result).toEqual({ error: 'Project contact not found' })
  })

  it('returns work-type-not-found when disable update affects no rows', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const select = vi.fn().mockReturnValue({ maybeSingle })
    const eq = vi.fn().mockReturnValue({ select })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table !== 'oj_work_types') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          update: vi.fn().mockReturnValue({ eq }),
        }
      }),
    })

    const formData = new FormData()
    formData.set('id', 'work-type-1')

    const result = await disableWorkType(formData)

    expect(result).toEqual({ error: 'Work type not found' })
  })

  it('returns work-type-not-found when update affects no rows', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const select = vi.fn().mockReturnValue({ maybeSingle })
    const eq = vi.fn().mockReturnValue({ select })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table !== 'oj_work_types') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          update: vi.fn().mockReturnValue({ eq }),
        }
      }),
    })

    const formData = new FormData()
    formData.set('id', 'work-type-1')
    formData.set('name', 'Ops')
    formData.set('sort_order', '0')
    formData.set('is_active', 'true')

    const result = await updateWorkType(formData)

    expect(result).toEqual({ error: 'Work type not found' })
  })

  it('returns charge-not-found when recurring-charge disable update affects no rows', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const select = vi.fn().mockReturnValue({ maybeSingle })
    const eq = vi.fn().mockReturnValue({ select })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table !== 'oj_vendor_recurring_charges') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          update: vi.fn().mockReturnValue({ eq }),
        }
      }),
    })

    const formData = new FormData()
    formData.set('id', 'charge-1')

    const result = await disableRecurringCharge(formData)

    expect(result).toEqual({ error: 'Charge not found' })
  })

  it('returns charge-not-found when recurring-charge update affects no rows', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const select = vi.fn().mockReturnValue({ maybeSingle })
    const eq = vi.fn().mockReturnValue({ select })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table !== 'oj_vendor_recurring_charges') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          update: vi.fn().mockReturnValue({ eq }),
        }
      }),
    })

    const formData = new FormData()
    formData.set('id', 'charge-1')
    formData.set('vendor_id', '550e8400-e29b-41d4-a716-446655440000')
    formData.set('description', 'Retainer')
    formData.set('amount_ex_vat', '100')
    formData.set('vat_rate', '20')
    formData.set('is_active', 'true')
    formData.set('sort_order', '1')

    const result = await updateRecurringCharge(formData)

    expect(result).toEqual({ error: 'Charge not found' })
  })

  it('preserves false active state when updating a recurring charge', async () => {
    const updatedPayloads: Array<Record<string, unknown>> = []
    const maybeSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'charge-1',
        vendor_id: '550e8400-e29b-41d4-a716-446655440000',
        description: 'Retainer',
        amount_ex_vat: 100,
        vat_rate: 20,
        frequency: 'monthly',
        is_active: false,
        sort_order: 1,
      },
      error: null,
    })
    const select = vi.fn().mockReturnValue({ maybeSingle })
    const eq = vi.fn().mockReturnValue({ select })
    const update = vi.fn((payload: Record<string, unknown>) => {
      updatedPayloads.push(payload)
      return { eq }
    })

    // Deactivating a charge also clears any instance it queued but never billed.
    const instanceFilters: Array<[string, unknown]> = []
    const instanceSelect = vi.fn().mockResolvedValue({ data: [{ id: 'instance-1' }], error: null })
    const instanceIs = vi.fn((column: string, value: unknown) => {
      instanceFilters.push([column, value])
      return { select: instanceSelect }
    })
    const instanceEqStatus = vi.fn((column: string, value: unknown) => {
      instanceFilters.push([column, value])
      return { is: instanceIs }
    })
    const instanceEqCharge = vi.fn((column: string, value: unknown) => {
      instanceFilters.push([column, value])
      return { eq: instanceEqStatus }
    })
    const instanceDelete = vi.fn().mockReturnValue({ eq: instanceEqCharge })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table === 'oj_recurring_charge_instances') {
          return { delete: instanceDelete }
        }
        if (table !== 'oj_vendor_recurring_charges') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return { update }
      }),
    })

    const formData = new FormData()
    formData.set('id', 'charge-1')
    formData.set('vendor_id', '550e8400-e29b-41d4-a716-446655440000')
    formData.set('description', 'Retainer')
    formData.set('amount_ex_vat', '100')
    formData.set('vat_rate', '20')
    formData.set('frequency', 'monthly')
    formData.set('is_active', 'false')
    formData.set('sort_order', '1')

    const result = await updateRecurringCharge(formData)

    expect(result.success).toBe(true)
    expect(updatedPayloads[0]).toEqual(expect.objectContaining({ is_active: false }))
    expect(instanceDelete).toHaveBeenCalledTimes(1)
    expect(instanceFilters).toEqual([
      ['recurring_charge_id', 'charge-1'],
      ['status', 'unbilled'],
      ['invoice_id', null],
    ])
  })

  it('returns project-not-found when deleteProject delete affects no rows after entry precheck', async () => {
    const entriesEq = vi.fn().mockResolvedValue({ count: 0, error: null })

    const deleteMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const deleteSelect = vi.fn().mockReturnValue({ maybeSingle: deleteMaybeSingle })
    const deleteEq = vi.fn().mockReturnValue({ select: deleteSelect })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table === 'oj_entries') {
          return {
            select: vi.fn().mockReturnValue({ eq: entriesEq }),
          }
        }

        if (table === 'oj_projects') {
          return {
            delete: vi.fn().mockReturnValue({ eq: deleteEq }),
          }
        }

        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    const formData = new FormData()
    formData.set('id', 'project-1')

    const result = await deleteProject(formData)

    expect(result).toEqual({ error: 'Project not found' })
  })

  it('returns project-not-found when status update affects no rows', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const select = vi.fn().mockReturnValue({ maybeSingle })
    const eq = vi.fn().mockReturnValue({ select })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table !== 'oj_projects') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          update: vi.fn().mockReturnValue({ eq }),
        }
      }),
    })

    const formData = new FormData()
    formData.set('id', 'project-1')
    formData.set('status', 'active')

    const result = await updateProjectStatus(formData)

    expect(result).toEqual({ error: 'Project not found' })
  })

  it('returns project-not-found when project update affects no rows', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const select = vi.fn().mockReturnValue({ maybeSingle })
    const eq = vi.fn().mockReturnValue({ select })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table !== 'oj_projects') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          update: vi.fn().mockReturnValue({ eq }),
        }
      }),
    })

    const formData = new FormData()
    formData.set('id', '550e8400-e29b-41d4-a716-446655440001')
    formData.set('vendor_id', '550e8400-e29b-41d4-a716-446655440000')
    formData.set('project_name', 'Website refresh')
    formData.set('status', 'active')

    const result = await updateProject(formData)

    expect(result).toEqual({ error: 'Project not found' })
  })

  it('deletes only while the entry is still in the status it was read in, and says so when it moved', async () => {
    const ENTRY_UUID = '550e8400-e29b-41d4-a716-446655440010'

    const prefetchSingle = vi.fn().mockResolvedValue({
      data: {
        id: ENTRY_UUID,
        status: 'unbilled',
      },
      error: null,
    })
    const prefetchEq = vi.fn().mockReturnValue({ single: prefetchSingle })

    const deleteMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const deleteSelect = vi.fn().mockReturnValue({ maybeSingle: deleteMaybeSingle })
    const deleteStatusEq = vi.fn().mockReturnValue({ select: deleteSelect })
    const deleteEq = vi.fn().mockReturnValue({ eq: deleteStatusEq })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table !== 'oj_entries') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: prefetchEq }),
          delete: vi.fn().mockReturnValue({ eq: deleteEq }),
        }
      }),
    })

    const formData = new FormData()
    formData.set('id', ENTRY_UUID)

    const result = await deleteEntry(formData)

    expect(deleteEq).toHaveBeenCalledWith('id', ENTRY_UUID)
    expect(deleteStatusEq).toHaveBeenCalledWith('status', 'unbilled')
    expect(result).toEqual({ error: 'This entry changed while you were working on it (it may have just been billed). Refresh the page and try again.' })
  })

  it('routes billed entry deletes through linked invoice validation', async () => {
    const ENTRY_UUID = '550e8400-e29b-41d4-a716-446655440010'

    const prefetchSingle = vi.fn().mockResolvedValue({
      data: {
        id: ENTRY_UUID,
        status: 'billed',
        invoice_id: null,
        vendor_id: '550e8400-e29b-41d4-a716-446655440000',
        entry_type: 'time',
        entry_date: '2026-02-14',
      },
      error: null,
    })
    const prefetchEq = vi.fn().mockReturnValue({ single: prefetchSingle })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table !== 'oj_entries') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: prefetchEq }),
        }
      }),
    })

    const formData = new FormData()
    formData.set('id', ENTRY_UUID)

    const result = await deleteEntry(formData)

    expect(result).toEqual({ error: 'Billed entry is not linked to an invoice' })
  })

  it('updates a mileage entry only while it is still unbilled, and says so when it moved', async () => {
    const entryFetchSingle = vi.fn().mockResolvedValue({
      data: { id: '550e8400-e29b-41d4-a716-446655440010', status: 'unbilled' },
      error: null,
    })
    const entryFetchEq = vi.fn().mockReturnValue({ single: entryFetchSingle })

    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateStatusEq = vi.fn().mockReturnValue({ select: updateSelect })
    const updateEq = vi.fn().mockReturnValue({ eq: updateStatusEq })

    const projectSingle = vi.fn().mockResolvedValue({
      data: { id: '550e8400-e29b-41d4-a716-446655440200', vendor_id: '550e8400-e29b-41d4-a716-446655440000', status: 'active' },
      error: null,
    })
    const projectEq = vi.fn().mockReturnValue({ single: projectSingle })

    const settingsMaybeSingle = vi.fn().mockResolvedValue({
      data: { hourly_rate_ex_vat: 90, vat_rate: 20, mileage_rate: 0.55 },
      error: null,
    })
    const settingsEq = vi.fn().mockReturnValue({ maybeSingle: settingsMaybeSingle })

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table === 'oj_entries') {
          return {
            select: vi.fn().mockReturnValue({ eq: entryFetchEq }),
            update: vi.fn().mockReturnValue({ eq: updateEq }),
          }
        }

        if (table === 'oj_projects') {
          return {
            select: vi.fn().mockReturnValue({ eq: projectEq }),
          }
        }

        if (table === 'oj_vendor_billing_settings') {
          return {
            select: vi.fn().mockReturnValue({ eq: settingsEq }),
          }
        }

        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    const formData = new FormData()
    formData.set('id', '550e8400-e29b-41d4-a716-446655440010')
    formData.set('entry_type', 'mileage')
    formData.set('vendor_id', '550e8400-e29b-41d4-a716-446655440000')
    formData.set('project_id', '550e8400-e29b-41d4-a716-446655440200')
    formData.set('entry_date', '2026-02-14')
    formData.set('miles', '12.5')
    formData.set('billable', 'true')

    const result = await updateEntry(formData)

    expect(updateStatusEq).toHaveBeenCalledWith('status', 'unbilled')
    expect(result).toEqual({ error: 'This entry changed while you were working on it (it may have just been billed). Refresh the page and try again.' })
  })

  it('refuses to save an entry when the client billing rates cannot be read, instead of using the standard rates', async () => {
    const entryFetchSingle = vi.fn().mockResolvedValue({
      data: { id: '550e8400-e29b-41d4-a716-446655440010', status: 'unbilled' },
      error: null,
    })
    const entryUpdate = vi.fn()
    const projectSingle = vi.fn().mockResolvedValue({
      data: { id: '550e8400-e29b-41d4-a716-446655440200', vendor_id: '550e8400-e29b-41d4-a716-446655440000', status: 'active' },
      error: null,
    })
    const settingsMaybeSingle = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'statement timeout', code: '57014' },
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    mockedCreateClient.mockResolvedValue({
      auth: mockAuth,
      from: vi.fn((table: string) => {
        if (table === 'oj_entries') {
          return {
            select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ single: entryFetchSingle }) }),
            update: entryUpdate,
          }
        }
        if (table === 'oj_projects') {
          return { select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ single: projectSingle }) }) }
        }
        if (table === 'oj_vendor_billing_settings') {
          return { select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ maybeSingle: settingsMaybeSingle }) }) }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    const formData = new FormData()
    formData.set('id', '550e8400-e29b-41d4-a716-446655440010')
    formData.set('entry_type', 'mileage')
    formData.set('vendor_id', '550e8400-e29b-41d4-a716-446655440000')
    formData.set('project_id', '550e8400-e29b-41d4-a716-446655440200')
    formData.set('entry_date', '2026-02-14')
    formData.set('miles', '12.5')
    formData.set('billable', 'true')

    const result = await updateEntry(formData)

    expect(result).toEqual({ error: "Could not read this client's billing rates, so the entry was not saved. Please try again." })
    expect(entryUpdate).not.toHaveBeenCalled()
  })
})
