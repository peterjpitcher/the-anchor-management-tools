import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(),
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn(),
}))

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { createOJClient, deleteOJClient, updateOJClient } from '@/app/actions/oj-projects/clients'
import { upsertVendorBillingSettings } from '@/app/actions/oj-projects/vendor-settings'

const mockedCreateClient = vi.mocked(createClient)
const mockedPermission = vi.mocked(checkUserPermission)
const mockedAudit = vi.mocked(logAuditEvent)
const mockedRevalidatePath = vi.mocked(revalidatePath)

function form(fields: Record<string, string>): FormData {
  const fd = new FormData()
  for (const [key, value] of Object.entries(fields)) fd.set(key, value)
  return fd
}

const user = { id: 'user-1', email: 'manager@test.com' }

describe('OJ client CRUD actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedPermission.mockResolvedValue(true)
    mockedAudit.mockResolvedValue(undefined)
  })

  it('creates a client with OJ permission, audit and revalidation', async () => {
    const insert = vi.fn((payload) => ({
      select: vi.fn(() => ({
        single: vi.fn().mockResolvedValue({
          data: { id: '550e8400-e29b-41d4-a716-446655440000', ...payload },
          error: null,
        }),
      })),
    }))

    const settingsUpsert = vi.fn().mockResolvedValue({ error: null })

    mockedCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
      from: vi.fn((table: string) => {
        if (table === 'oj_vendor_billing_settings') return { upsert: settingsUpsert }
        expect(table).toBe('invoice_vendors')
        return { insert }
      }),
    } as any)

    const result = await createOJClient(form({
      name: 'Acme Ltd',
      email: 'accounts@acme.test',
      payment_terms: '14',
    }))

    expect(result.success).toBe(true)
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Acme Ltd',
      email: 'accounts@acme.test',
      payment_terms: 14,
      is_active: true,
    }))
    // A new client must get billing settings, or billing silently uses defaults.
    expect(settingsUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        vendor_id: '550e8400-e29b-41d4-a716-446655440000',
        client_code: 'A',
        billing_mode: 'full',
        hourly_rate_ex_vat: 62.5,
        vat_rate: 20,
        mileage_rate: 0.55,
      }),
      expect.objectContaining({ onConflict: 'vendor_id' })
    )
    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'create',
      resource_type: 'oj_client',
    }))
    expect(mockedRevalidatePath).toHaveBeenCalledWith('/oj-projects/clients')
  })

  it('updates a client and records old and new values', async () => {
    const before = { id: '550e8400-e29b-41d4-a716-446655440000', name: 'Old Name' }
    const update = vi.fn((payload) => ({
      eq: vi.fn(() => ({
        select: vi.fn(() => ({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: before.id, ...payload },
            error: null,
          }),
        })),
      })),
    }))
    const select = vi.fn(() => ({
      eq: vi.fn(() => ({
        maybeSingle: vi.fn().mockResolvedValue({ data: before, error: null }),
      })),
    }))

    mockedCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
      from: vi.fn(() => ({ select, update })),
    } as any)

    const result = await updateOJClient(form({
      id: before.id,
      name: 'New Name',
      payment_terms: '30',
    }))

    expect(result.success).toBe(true)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ name: 'New Name' }))
    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'update',
      old_values: before,
      new_values: expect.objectContaining({ name: 'New Name' }),
    }))
  })

  it('deactivates clients with linked projects instead of hard deleting', async () => {
    const chargeVendorEq = vi.fn(() => ({
      eq: vi.fn(() => ({
        select: vi.fn().mockResolvedValue({ data: [{ id: 'charge-1' }, { id: 'charge-2' }], error: null }),
      })),
    }))
    const chargeUpdate = vi.fn(() => ({ eq: chargeVendorEq }))
    const update = vi.fn(() => ({
      eq: vi.fn(() => ({
        select: vi.fn(() => ({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: '550e8400-e29b-41d4-a716-446655440000', name: 'Acme Ltd' },
            error: null,
          }),
        })),
      })),
    }))

    mockedCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
      from: vi.fn((table: string) => {
        if (table === 'oj_projects') {
          return { select: vi.fn(() => ({ eq: vi.fn(() => ({ limit: vi.fn().mockResolvedValue({ data: [{ id: 'project-1' }], error: null }) })) })) }
        }
        if (table === 'invoices') {
          return { select: vi.fn(() => ({ eq: vi.fn(() => ({ is: vi.fn(() => ({ limit: vi.fn().mockResolvedValue({ data: [], error: null }) })) })) })) }
        }
        if (table === 'oj_vendor_recurring_charges') {
          return {
            update: chargeUpdate,
          }
        }
        if (table === 'oj_recurring_charge_instances') {
          return {
            delete: vi.fn(() => ({
              eq: vi.fn(() => ({
                eq: vi.fn(() => ({
                  is: vi.fn(() => ({
                    select: vi.fn().mockResolvedValue({ data: [{ id: 'instance-1' }], error: null }),
                  })),
                })),
              })),
            })),
          }
        }
        if (table === 'oj_entries') {
          return {
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn().mockResolvedValue({ count: 3, error: null }),
                })),
              })),
            })),
          }
        }
        return { update }
      }),
    } as any)

    const result = await deleteOJClient(form({ id: '550e8400-e29b-41d4-a716-446655440000' }))

    expect(result).toMatchObject({
      success: true,
      action: 'deactivate',
      deactivation: { endedChargeCount: 2, discardedInstanceCount: 1, unbilledEntryCount: 3 },
    })
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ is_active: false }))
    // A deactivated client is no longer billed, so its recurring charges are ended.
    expect(chargeUpdate).toHaveBeenCalledWith(expect.objectContaining({ is_active: false }))
    expect(chargeVendorEq).toHaveBeenCalledWith('vendor_id', '550e8400-e29b-41d4-a716-446655440000')
    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'deactivate',
      resource_type: 'oj_client',
    }))
  })
})

describe('OJ vendor billing settings action', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedPermission.mockResolvedValue(true)
    mockedAudit.mockResolvedValue(undefined)
  })

  it('audits and revalidates billing settings updates', async () => {
    const before = {
      vendor_id: '550e8400-e29b-41d4-a716-446655440000',
      billing_mode: 'full',
      hourly_rate_ex_vat: 75,
    }
    const saved = {
      ...before,
      billing_mode: 'cap',
      monthly_cap_inc_vat: 600,
      vat_rate: 20,
      mileage_rate: 0.55,
      retainer_included_hours_per_month: 8,
      statement_mode: true,
    }
    const upsert = vi.fn(() => ({
      select: vi.fn(() => ({
        single: vi.fn().mockResolvedValue({ data: saved, error: null }),
      })),
    }))
    const select = vi.fn(() => ({
      eq: vi.fn(() => ({
        maybeSingle: vi.fn().mockResolvedValue({ data: before, error: null }),
      })),
    }))
    const statusIn = vi.fn().mockResolvedValue({ data: null, error: null })
    const periodEq = vi.fn(() => ({ in: statusIn }))
    const retainerEq = vi.fn(() => ({ eq: periodEq }))
    const vendorEq = vi.fn(() => ({ eq: retainerEq }))
    const updateProject = vi.fn(() => ({ eq: vendorEq }))

    mockedCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) },
      from: vi.fn((table: string) => {
        if (table === 'oj_vendor_billing_settings') return { select, upsert }
        if (table === 'oj_projects') return { update: updateProject }
        throw new Error(`Unexpected table: ${table}`)
      }),
    } as any)

    const result = await upsertVendorBillingSettings(form({
      vendor_id: '550e8400-e29b-41d4-a716-446655440000',
      billing_mode: 'cap',
      monthly_cap_inc_vat: '600',
      hourly_rate_ex_vat: '90',
      vat_rate: '20',
      mileage_rate: '0.55',
      retainer_included_hours_per_month: '8',
      statement_mode: 'true',
    }))

    expect(result.success).toBe(true)
    expect(upsert).toHaveBeenCalled()
    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'update',
      resource_type: 'oj_vendor_billing_settings',
      old_values: before,
      new_values: saved,
    }))
    expect(updateProject).toHaveBeenCalledWith(expect.objectContaining({
      budget_hours: 8,
      updated_at: expect.any(String),
    }))
    expect(vendorEq).toHaveBeenCalledWith('vendor_id', saved.vendor_id)
    expect(retainerEq).toHaveBeenCalledWith('is_retainer', true)
    expect(periodEq).toHaveBeenCalledWith('retainer_period_yyyymm', expect.stringMatching(/^\d{4}-\d{2}$/))
    expect(statusIn).toHaveBeenCalledWith('status', ['active', 'paused'])
    expect(mockedRevalidatePath).toHaveBeenCalledWith('/oj-projects/entries')
  })
})
