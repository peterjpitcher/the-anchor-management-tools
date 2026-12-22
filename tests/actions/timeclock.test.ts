import { beforeEach, describe, expect, it, vi } from 'vitest'

// Right to work (owner decision, 12 December 2026) has its own tests; here nobody is blocked.
vi.mock('@/lib/employees/right-to-work-loader', () => ({
  loadRightToWorkVerdicts: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map() })),
  loadRightToWorkVerdictsByIds: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map(), people: new Map() })),
}))
import type { Mock } from 'vitest'

// ---------------------------------------------------------------------------
// Module mocks — must be declared before imports
// ---------------------------------------------------------------------------

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}))

vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn(),
}))

vi.mock('date-fns-tz', () => ({
  toZonedTime: vi.fn((d: Date) => d),
  fromZonedTime: vi.fn((d: Date | string) => new Date(d)),
  formatInTimeZone: vi.fn((_d: Date, _tz: string, fmt: string) => {
    if (fmt === 'yyyy-MM-dd') return '2026-04-06'
    if (fmt === 'HH:mm') return '09:00'
    return '2026-04-06'
  }),
}))

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { checkUserPermission } from '@/app/actions/rbac'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient as createServerClient } from '@/lib/supabase/server'
import { logAuditEvent } from '@/app/actions/audit'
import {
  clockIn,
  clockOut,
  getOpenSessions,
  createTimeclockSession,
  deleteTimeclockSession,
  approveTimeclockSession,
} from '@/app/actions/timeclock'
import { hashTimeclockPin } from '@/lib/timeclock/pin'

const PIN_1234_HASH = hashTimeclockPin('1234')

const mockedPermission = checkUserPermission as unknown as Mock
const mockedCreateAdminClient = createAdminClient as unknown as Mock
const mockedCreateServerClient = createServerClient as unknown as Mock
const mockedLogAuditEvent = logAuditEvent as unknown as Mock

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockAdminClient(overrides: Record<string, unknown> = {}) {
  const client = {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({ data: null, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          order: vi.fn().mockReturnValue({
            order: vi.fn().mockResolvedValue({ data: [], error: null }),
          }),
        }),
        is: vi.fn().mockReturnValue({
          order: vi.fn().mockResolvedValue({ data: [], error: null }),
          limit: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          }),
        }),
      }),
      insert: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({ data: null, error: null }),
        }),
      }),
      update: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({ data: null, error: null }),
          }),
        }),
      }),
      delete: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ error: null }),
      }),
    }),
    ...overrides,
  }
  mockedCreateAdminClient.mockReturnValue(client)
  return client
}

/** A query chain where every builder method returns the chain and awaiting it gives `result`. */
function chainResolving(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'neq', 'is', 'or', 'lt', 'gte', 'lte', 'order', 'limit']) {
    chain[method] = vi.fn(() => chain)
  }
  chain.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve)
  return chain
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Timeclock actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedCreateServerClient.mockResolvedValue({
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
      },
    })
  })

  // -----------------------------------------------------------------------
  // clockIn
  // -----------------------------------------------------------------------

  describe('clockIn', () => {
    it('should return error when employee is not found', async () => {
      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'employees') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: null, error: null }),
              }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await clockIn('nonexistent-id')
      expect(result).toEqual({ success: false, error: 'Employee not found' })
    })

    it('should return error when employee is not active', async () => {
      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'employees') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { employee_id: 'emp-1', status: 'Inactive' },
                  error: null,
                }),
              }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await clockIn('emp-1')
      expect(result).toEqual({ success: false, error: 'Employee is not active' })
    })

    it('should return error when employee is already clocked in', async () => {
      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'employees') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { employee_id: 'emp-1', status: 'Active', timeclock_pin_hash: PIN_1234_HASH },
                  error: null,
                }),
              }),
            }),
          }
        }
        if (table === 'timeclock_sessions') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: { id: 'session-existing' },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await clockIn('emp-1', '1234')
      expect(result).toEqual({
        success: false,
        error: 'Already clocked in. Please clock out first.',
      })
    })

    it.each(['Active', 'Started Separation'])('should clock in %s employees and log audit event', async (status) => {
      const session = {
        id: 'session-1',
        employee_id: 'emp-1',
        work_date: '2026-04-06',
        clock_in_at: '2026-04-06T08:00:00Z',
        clock_out_at: null,
      }

      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'employees') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { employee_id: 'emp-1', status, timeclock_pin_hash: PIN_1234_HASH },
                  error: null,
                }),
              }),
            }),
          }
        }
        if (table === 'timeclock_sessions') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                  }),
                }),
                single: vi.fn().mockResolvedValue({ data: null, error: null }),
              }),
            }),
            insert: vi.fn().mockReturnValue({
              select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: session, error: null }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ error: null }),
            }),
          }
        }
        if (table === 'rota_shifts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                gte: vi.fn().mockReturnValue({
                  lte: vi.fn().mockReturnValue({
                    eq: vi.fn().mockResolvedValue({ data: [], error: null }),
                  }),
                }),
              }),
            }),
          }
        }
        if (table === 'payroll_periods') {
          return {
            select: vi.fn().mockReturnValue({
              lte: vi.fn().mockReturnValue({
                gte: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await clockIn('emp-1', '1234')
      expect(result.success).toBe(true)
      expect(mockedLogAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          operation_type: 'clock_in',
          resource_type: 'timeclock_session',
        }),
      )
    })

    it('should allow the manager FOH kiosk account to clock staff in without a PIN', async () => {
      mockedPermission.mockImplementation(async (moduleName: string, action: string, userId?: string) => {
        return moduleName === 'table_bookings' && action === 'view' && userId === 'manager-user'
      })
      mockedCreateServerClient.mockResolvedValue({
        auth: {
          getUser: vi.fn().mockResolvedValue({
            data: { user: { id: 'manager-user', email: 'manager@the-anchor.pub' } },
            error: null,
          }),
        },
      })

      const session = {
        id: 'session-1',
        employee_id: 'emp-1',
        work_date: '2026-04-06',
        clock_in_at: '2026-04-06T08:00:00Z',
        clock_out_at: null,
      }

      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'employees') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { employee_id: 'emp-1', status: 'Active', timeclock_pin_hash: PIN_1234_HASH },
                  error: null,
                }),
              }),
            }),
          }
        }
        if (table === 'timeclock_sessions') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                  }),
                }),
                single: vi.fn().mockResolvedValue({ data: null, error: null }),
              }),
            }),
            insert: vi.fn().mockReturnValue({
              select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: session, error: null }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ error: null }),
            }),
          }
        }
        if (table === 'rota_shifts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                gte: vi.fn().mockReturnValue({
                  lte: vi.fn().mockReturnValue({
                    eq: vi.fn().mockResolvedValue({ data: [], error: null }),
                  }),
                }),
              }),
            }),
          }
        }
        if (table === 'payroll_periods') {
          return {
            select: vi.fn().mockReturnValue({
              lte: vi.fn().mockReturnValue({
                gte: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await clockIn('emp-1')

      expect(result.success).toBe(true)
      expect(mockedPermission).toHaveBeenCalledWith('table_bookings', 'view', 'manager-user')
    })
  })

  // -----------------------------------------------------------------------
  // clockOut
  // -----------------------------------------------------------------------

  describe('clockOut', () => {
    it('should return error when no open session found', async () => {
      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'employees') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { employee_id: 'emp-1', status: 'Active', timeclock_pin_hash: PIN_1234_HASH },
                  error: null,
                }),
              }),
            }),
          }
        }
        if (table === 'timeclock_sessions') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: 'not found' } }),
                  }),
                }),
              }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await clockOut('emp-1', '1234')
      expect(result).toEqual({ success: false, error: 'No open clock-in session found.' })
    })

    it('should clock out successfully', async () => {
      const updatedSession = {
        id: 'session-1',
        employee_id: 'emp-1',
        work_date: '2026-04-06',
        clock_out_at: '2026-04-06T17:00:00Z',
      }

      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'employees') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { employee_id: 'emp-1', status: 'Active', timeclock_pin_hash: PIN_1234_HASH },
                  error: null,
                }),
              }),
            }),
          }
        }
        if (table === 'timeclock_sessions') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: { id: 'session-1', work_date: '2026-04-06' },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockReturnValue({
                  select: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: updatedSession, error: null }),
                  }),
                }),
              }),
            }),
          }
        }
        if (table === 'payroll_periods') {
          return {
            select: vi.fn().mockReturnValue({
              lte: vi.fn().mockReturnValue({
                gte: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await clockOut('emp-1', '1234')
      expect(result.success).toBe(true)
      expect(mockedLogAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          operation_type: 'clock_out',
          resource_type: 'timeclock_session',
        }),
      )
    })
  })

  // -----------------------------------------------------------------------
  // createTimeclockSession (manual entry)
  // -----------------------------------------------------------------------

  describe('createTimeclockSession', () => {
    it('should return permission denied when user cannot manage timeclock', async () => {
      mockedPermission.mockResolvedValue(false)

      const result = await createTimeclockSession('emp-1', '2026-04-06', '09:00', '17:00')
      expect(result).toEqual({ success: false, error: 'Permission denied' })
    })

    it('should reject invalid clock-in time format', async () => {
      mockedPermission.mockResolvedValue(true)

      const result = await createTimeclockSession('emp-1', '2026-04-06', 'invalid', '17:00')
      expect(result).toEqual({ success: false, error: 'Invalid clock-in time' })
    })

    it('should reject invalid clock-out time format', async () => {
      mockedPermission.mockResolvedValue(true)

      const result = await createTimeclockSession('emp-1', '2026-04-06', '09:00', 'bad')
      expect(result).toEqual({ success: false, error: 'Invalid clock-out time' })
    })

    it('should create session successfully', async () => {
      mockedPermission.mockResolvedValue(true)

      const sessionData = {
        id: 'session-new',
        employee_id: 'emp-1',
        work_date: '2026-04-06',
        clock_in_at: '2026-04-06T08:00:00Z',
        clock_out_at: '2026-04-06T16:00:00Z',
        employees: { first_name: 'John', last_name: 'Doe', preferred_name: 'Johnny' },
      }

      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'timeclock_sessions') {
          return {
            // The overlap check finds no other session.
            select: vi.fn(() => chainResolving({ data: [], error: null })),
            insert: vi.fn().mockReturnValue({
              select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: sessionData, error: null }),
              }),
            }),
          }
        }
        if (table === 'rota_shifts') {
          return { select: vi.fn(() => chainResolving({ data: [], error: null })) }
        }
        if (table === 'payroll_periods') {
          return {
            select: vi.fn().mockReturnValue({
              lte: vi.fn().mockReturnValue({
                gte: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await createTimeclockSession('emp-1', '2026-04-06', '09:00', '17:00')
      expect(result.success).toBe(true)
      if (result.success) {
        // The kiosk confirms by the name the person goes by, not their legal name.
        expect(result.data.employee_name).toBe('Johnny')
      }
    })
  })

  // -----------------------------------------------------------------------
  // deleteTimeclockSession
  // -----------------------------------------------------------------------

  describe('approveTimeclockSession', () => {
    function approvalClient(rows: Array<{ id: string }>) {
      const select = vi.fn().mockResolvedValue({ data: rows, error: null })
      const not = vi.fn().mockReturnValue({ select })
      const eq = vi.fn().mockReturnValue({ not })
      const update = vi.fn().mockReturnValue({ eq })
      mockAdminClient({ from: vi.fn().mockReturnValue({ update }) })
      return { update, eq, not }
    }

    it('marks the clock-in as checked and its clock times as the times to pay', async () => {
      mockedPermission.mockResolvedValue(true)
      const { update, eq, not } = approvalClient([{ id: 'session-1' }])

      const result = await approveTimeclockSession('session-1')

      expect(result).toEqual({ success: true })
      // Approval is the manager agreeing the times, so time outside the rota is paid too.
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ is_reviewed: true, pay_outside_rota: true }))
      expect(eq).toHaveBeenCalledWith('id', 'session-1')
      expect(not).toHaveBeenCalledWith('clock_out_at', 'is', null)
    })

    it('refuses a clock-in that is still open, so a later clock-out is not paid unchecked', async () => {
      mockedPermission.mockResolvedValue(true)
      approvalClient([])

      const result = await approveTimeclockSession('session-1')

      expect(result).toEqual({
        success: false,
        error: 'This clock-in has no clock-out yet. Add the clock-out time, then approve it.',
      })
    })

    it('changes nothing without permission', async () => {
      mockedPermission.mockResolvedValue(false)
      const update = vi.fn()
      mockAdminClient({ from: vi.fn().mockReturnValue({ update }) })

      const result = await approveTimeclockSession('session-1')

      expect(result).toEqual({ success: false, error: 'Permission denied' })
      expect(update).not.toHaveBeenCalled()
    })
  })

  describe('deleteTimeclockSession', () => {
    it('should return permission denied when user cannot manage timeclock', async () => {
      mockedPermission.mockResolvedValue(false)

      const result = await deleteTimeclockSession('session-1')
      expect(result).toEqual({ success: false, error: 'Permission denied' })
    })

    it('should delete session successfully', async () => {
      mockedPermission.mockResolvedValue(true)

      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'timeclock_sessions') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { work_date: '2026-04-06' },
                  error: null,
                }),
              }),
            }),
            delete: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ error: null }),
            }),
          }
        }
        if (table === 'payroll_periods') {
          return {
            select: vi.fn().mockReturnValue({
              lte: vi.fn().mockReturnValue({
                gte: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
          }
        }
        if (table === 'payroll_month_approvals') {
          return {
            delete: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ error: null }),
              }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await deleteTimeclockSession('session-1')
      expect(result).toEqual({ success: true })
    })

    it('should return error when Supabase delete fails', async () => {
      mockedPermission.mockResolvedValue(true)

      const client = mockAdminClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'timeclock_sessions') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { work_date: '2026-04-06' },
                  error: null,
                }),
              }),
            }),
            delete: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ error: { message: 'constraint error' } }),
            }),
          }
        }
        return { select: vi.fn() }
      })

      const result = await deleteTimeclockSession('session-1')
      expect(result).toEqual({ success: false, error: 'constraint error' })
    })
  })
})
