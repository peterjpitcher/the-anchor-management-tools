import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))
vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(),
}))
vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn(),
}))

import { createTimeEntry, getEntries, updateEntry } from '../entries'
import { createClient } from '@/lib/supabase/server'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'

const mockCheckUserPermission = vi.mocked(checkUserPermission)
const mockCreateClient = vi.mocked(createClient)
const mockLogAuditEvent = vi.mocked(logAuditEvent)

function makeFormData(fields: Record<string, string>): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) fd.set(k, v)
  return fd
}

function makeSupabaseMock() {
  return {
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: { id: 'user-1', email: 'test@test.com' } },
      }),
    },
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'oj_vendor_billing_settings') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { hourly_rate_ex_vat: 75, vat_rate: 20, mileage_rate: 0.55 },
          }),
        }
      }
      if (table === 'oj_projects') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          single: vi.fn().mockResolvedValue({
            data: { id: 'b0000000-0000-0000-0000-000000000001', vendor_id: 'a0000000-0000-0000-0000-000000000001', status: 'active' },
            error: null,
          }),
        }
      }
      if (table === 'oj_work_types') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: null }),
        }
      }
      return {
        insert: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        single: vi.fn().mockResolvedValue({
          data: {
            id: 'entry-1',
            project_id: 'b0000000-0000-0000-0000-000000000001',
            entry_date: '2026-03-12',
            duration_minutes_rounded: 60,
            start_at: null,
            end_at: null,
          },
          error: null,
        }),
      }
    }),
  }
}

describe('createTimeEntry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckUserPermission.mockResolvedValue(true)
    mockLogAuditEvent.mockResolvedValue(undefined)
  })

  it('should create a time entry with null start_at and end_at', async () => {
    const supabaseMock = makeSupabaseMock()
    mockCreateClient.mockResolvedValue(supabaseMock as any)

    const fd = makeFormData({
      vendor_id: 'a0000000-0000-0000-0000-000000000001',
      project_id: 'b0000000-0000-0000-0000-000000000001',
      entry_date: '2026-03-12',
      duration_minutes: '60',
    })

    const result = await createTimeEntry(fd)

    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
  })

  it('should ignore start_time if passed in FormData', async () => {
    const supabaseMock = makeSupabaseMock()
    mockCreateClient.mockResolvedValue(supabaseMock as any)

    const fd = makeFormData({
      vendor_id: 'a0000000-0000-0000-0000-000000000001',
      project_id: 'b0000000-0000-0000-0000-000000000001',
      entry_date: '2026-03-12',
      duration_minutes: '60',
      start_time: '09:00',
    })

    const result = await createTimeEntry(fd)
    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
  })

  it('should return an error when the user lacks permission', async () => {
    mockCheckUserPermission.mockResolvedValue(false)

    const fd = makeFormData({
      vendor_id: 'a0000000-0000-0000-0000-000000000001',
      project_id: 'b0000000-0000-0000-0000-000000000001',
      entry_date: '2026-03-12',
      duration_minutes: '60',
    })

    const result = await createTimeEntry(fd)
    expect(result.error).toBeDefined()
  })

  it('should reject entries against a selected closed retainer project', async () => {
    mockCreateClient.mockResolvedValue({
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: 'user-1', email: 'test@test.com' } },
        }),
      },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'oj_projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            single: vi.fn().mockResolvedValue({
              data: {
                id: 'b0000000-0000-0000-0000-000000000001',
                vendor_id: 'a0000000-0000-0000-0000-000000000001',
                status: 'completed',
                is_retainer: true,
              },
              error: null,
            }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    } as any)

    const fd = makeFormData({
      vendor_id: 'a0000000-0000-0000-0000-000000000001',
      project_id: 'b0000000-0000-0000-0000-000000000001',
      entry_date: '2026-03-12',
      duration_minutes: '60',
    })

    const result = await createTimeEntry(fd)
    expect(result).toEqual({ error: 'Cannot add entries to a closed retainer' })
  })

  it('should reject selected retainer projects that do not match the entry month', async () => {
    mockCreateClient.mockResolvedValue({
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: 'user-1', email: 'test@test.com' } },
        }),
      },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'oj_projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            single: vi.fn().mockResolvedValue({
              data: {
                id: 'b0000000-0000-0000-0000-000000000001',
                vendor_id: 'a0000000-0000-0000-0000-000000000001',
                status: 'active',
                is_retainer: true,
                retainer_period_yyyymm: '2026-05',
              },
              error: null,
            }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    } as any)

    const fd = makeFormData({
      vendor_id: 'a0000000-0000-0000-0000-000000000001',
      project_id: 'b0000000-0000-0000-0000-000000000001',
      entry_date: '2026-06-02',
      duration_minutes: '450',
    })

    const result = await createTimeEntry(fd)
    expect(result).toEqual({
      error: 'Selected retainer does not match the entry date. Use Current retainer / General Work to route this entry to the correct monthly retainer.',
    })
  })

  it('should reject auto-routed entries when the matching monthly retainer is closed', async () => {
    mockCreateClient.mockResolvedValue({
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: 'user-1', email: 'test@test.com' } },
        }),
      },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'oj_vendor_billing_settings') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                hourly_rate_ex_vat: 75,
                vat_rate: 20,
                mileage_rate: 0.55,
                retainer_included_hours_per_month: 10,
              },
              error: null,
            }),
          }
        }
        if (table === 'oj_projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: 'b0000000-0000-0000-0000-000000000001',
                status: 'archived',
              },
              error: null,
            }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    } as any)

    const fd = makeFormData({
      vendor_id: 'a0000000-0000-0000-0000-000000000001',
      entry_date: '2026-03-12',
      duration_minutes: '60',
    })

    const result = await createTimeEntry(fd)
    expect(result).toEqual({ error: 'Cannot add entries to a closed retainer' })
  })
})

function makeUpdateSupabaseMock(existingStartAt: string | null, existingEndAt: string | null) {
  return {
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: { id: 'user-1', email: 'test@test.com' } },
      }),
    },
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'oj_vendor_billing_settings') {
        return { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data: { hourly_rate_ex_vat: 75, vat_rate: 20 } }) }
      }
      if (table === 'oj_projects') {
        return { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), single: vi.fn().mockResolvedValue({ data: { id: 'b0000000-0000-0000-0000-000000000001', vendor_id: 'a0000000-0000-0000-0000-000000000001', status: 'active' }, error: null }) }
      }
      if (table === 'oj_work_types') {
        return { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data: null }) }
      }
      if (table === 'oj_entries') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          single: vi.fn().mockResolvedValue({ data: { id: 'entry-1', status: 'unbilled', start_at: existingStartAt, end_at: existingEndAt }, error: null }),
          update: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'entry-1', entry_type: 'time', duration_minutes_rounded: 60, start_at: existingStartAt, end_at: existingEndAt }, error: null }),
        }
      }
      return {}
    }),
  }
}

describe('updateEntry (time entry)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckUserPermission.mockResolvedValue(true)
    mockLogAuditEvent.mockResolvedValue(undefined)
  })

  it('should preserve existing start_at/end_at when editing a historical entry', async () => {
    const supabaseMock = makeUpdateSupabaseMock('2026-01-15T09:00:00.000Z', '2026-01-15T10:30:00.000Z')
    mockCreateClient.mockResolvedValue(supabaseMock as any)

    const fd = makeFormData({
      id: 'c0000000-0000-0000-0000-000000000001',
      entry_type: 'time',
      vendor_id: 'a0000000-0000-0000-0000-000000000001',
      project_id: 'b0000000-0000-0000-0000-000000000001',
      entry_date: '2026-03-12',
      duration_minutes: '60',
    })

    const result = await updateEntry(fd)
    expect(result.error).toBeUndefined()
    expect(result).toMatchObject({ success: true })
  })

  it('should succeed when entry has no existing timestamps', async () => {
    const supabaseMock = makeUpdateSupabaseMock(null, null)
    mockCreateClient.mockResolvedValue(supabaseMock as any)

    const fd = makeFormData({
      id: 'c0000000-0000-0000-0000-000000000001',
      entry_type: 'time',
      vendor_id: 'a0000000-0000-0000-0000-000000000001',
      project_id: 'b0000000-0000-0000-0000-000000000001',
      entry_date: '2026-03-12',
      duration_minutes: '60',
    })

    const result = await updateEntry(fd)
    expect(result.error).toBeUndefined()
    expect(result).toMatchObject({ success: true })
  })
})

describe('getEntries pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckUserPermission.mockResolvedValue(true)
  })

  it('uses a counted range for paged entry lists', async () => {
    const range = vi.fn().mockResolvedValue({
      data: [{ id: 'entry-51' }],
      error: null,
      count: 125,
    })
    const order = vi.fn().mockReturnThis()
    const select = vi.fn().mockReturnValue({
      order,
      range,
    })
    order.mockReturnValue({ order, range })

    mockCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'oj_entries') {
          throw new Error(`Unexpected table: ${table}`)
        }
        return { select }
      }),
    } as any)

    const result = await getEntries({ page: 2, pageSize: 50 })

    expect(select).toHaveBeenCalledWith(expect.any(String), { count: 'exact' })
    expect(range).toHaveBeenCalledWith(50, 99)
    expect(result).toMatchObject({
      entries: [{ id: 'entry-51' }],
      total: 125,
      page: 2,
      pageSize: 50,
    })
  })

  it('applies entry filters before selecting the requested page', async () => {
    const range = vi.fn().mockResolvedValue({ data: [], error: null, count: 4 })
    const query = {
      order: vi.fn(),
      eq: vi.fn(),
      range,
    }
    query.order.mockReturnValue(query)
    query.eq.mockReturnValue(query)

    mockCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'oj_entries') throw new Error(`Unexpected table: ${table}`)
        return { select: vi.fn().mockReturnValue(query) }
      }),
    } as any)

    const result = await getEntries({
      page: 2,
      pageSize: 10,
      vendorId: 'vendor-1',
      projectId: 'project-1',
      status: 'unbilled',
      entryType: 'time',
      billing: 'billable',
    })

    expect(query.eq.mock.calls).toEqual(expect.arrayContaining([
      ['vendor_id', 'vendor-1'],
      ['project_id', 'project-1'],
      ['status', 'unbilled'],
      ['entry_type', 'time'],
      ['billable', true],
    ]))
    expect(range).toHaveBeenCalledWith(10, 19)
    expect(result).toMatchObject({ total: 4, page: 2, pageSize: 10 })
  })

  /** A lookup read: every filter returns the query, and `limit` answers. */
  function lookupQuery(limit: ReturnType<typeof vi.fn>) {
    const q: Record<string, ReturnType<typeof vi.fn>> = { limit }
    for (const method of ['select', 'or', 'ilike', 'order']) q[method] = vi.fn(() => q)
    return q
  }

  it('searches related records and filters the counted entry query before pagination', async () => {
    const projectLimit = vi.fn().mockResolvedValue({ data: [{ id: 'project-1' }], error: null })
    const vendorLimit = vi.fn().mockResolvedValue({ data: [{ id: 'vendor-1' }], error: null })
    const invoiceLimit = vi.fn().mockResolvedValue({ data: [{ id: 'invoice-1' }], error: null })
    const invoiceLookup = lookupQuery(invoiceLimit)
    const mainRange = vi.fn().mockResolvedValue({ data: [{ id: 'entry-1' }], error: null, count: 1 })
    const mainQuery = {
      order: vi.fn(),
      or: vi.fn(),
      range: mainRange,
    }
    mainQuery.order.mockReturnValue(mainQuery)
    mainQuery.or.mockReturnValue(mainQuery)

    mockCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table === 'oj_projects') return lookupQuery(projectLimit)
        if (table === 'invoice_vendors') return lookupQuery(vendorLimit)
        if (table === 'invoices') return invoiceLookup
        if (table === 'oj_entries') return { select: vi.fn().mockReturnValue(mainQuery) }
        throw new Error(`Unexpected table: ${table}`)
      }),
    } as any)

    const result = await getEntries({ search: 'Golden', page: 1, pageSize: 50 })

    expect(mainQuery.or).toHaveBeenCalledWith(expect.stringContaining('description.ilike."%Golden%"'))
    expect(mainQuery.or).toHaveBeenCalledWith(expect.stringContaining('project_id.in.(project-1)'))
    expect(mainQuery.or).toHaveBeenCalledWith(expect.stringContaining('vendor_id.in.(vendor-1)'))
    expect(mainQuery.or).toHaveBeenCalledWith(expect.stringContaining('invoice_id.in.(invoice-1)'))
    expect(mainRange).toHaveBeenCalledWith(0, 49)
    expect(result).toMatchObject({ entries: [{ id: 'entry-1' }], total: 1 })
    // Bounded, and only OJ Projects invoices, so the id lists stay short.
    expect(invoiceLookup.ilike).toHaveBeenCalledWith('reference', 'OJ Projects %')
    expect(invoiceLimit).toHaveBeenCalledWith(50)
    expect(projectLimit).toHaveBeenCalledWith(50)
  })

  it('filters by invoice number before pagination', async () => {
    const invoiceLimit = vi.fn().mockResolvedValue({ data: [{ id: 'invoice-1' }], error: null })
    const range = vi.fn().mockResolvedValue({ data: [], error: null, count: 2 })
    const query = {
      order: vi.fn(),
      in: vi.fn(),
      range,
    }
    query.order.mockReturnValue(query)
    query.in.mockReturnValue(query)

    mockCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table === 'invoices') return lookupQuery(invoiceLimit)
        if (table === 'oj_entries') return { select: vi.fn().mockReturnValue(query) }
        throw new Error(`Unexpected table: ${table}`)
      }),
    } as any)

    await getEntries({ invoiceSearch: 'INV-003W9', page: 1, pageSize: 50 })

    expect(query.in).toHaveBeenCalledWith('invoice_id', ['invoice-1'])
    expect(range).toHaveBeenCalledWith(0, 49)
  })
})
