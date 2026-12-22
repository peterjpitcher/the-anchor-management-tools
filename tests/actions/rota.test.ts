import { beforeEach, describe, expect, it, vi } from 'vitest'

// Right to work (owner decision, 12 December 2026): the rule has its own tests
// (tests/lib/employees/right-to-work.test.ts, tests/lib/rotaRightToWorkGuard.test.ts). Here the
// guard is a stub, so the tests below can show what the actions do with its answer.
vi.mock('@/lib/employees/right-to-work-loader', () => ({
  loadRightToWorkVerdicts: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map() })),
  loadRightToWorkVerdictsByIds: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map(), people: new Map() })),
}))
vi.mock('@/lib/rota/right-to-work-guard', () => ({
  shiftWithoutRightToWorkRefusal: vi.fn().mockResolvedValue(null),
}))
import type { Mock } from 'vitest'

// ---------------------------------------------------------------------------
// Module mocks — must be declared before imports
// ---------------------------------------------------------------------------

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}))

vi.mock('next/server', () => ({
  after: vi.fn((fn: () => void) => fn()),
}))

vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn(),
}))

vi.mock('@/lib/rota/send-rota-emails', () => ({
  sendRotaWeekEmails: vi.fn(),
  sendRotaWeekChangeEmails: vi.fn(),
}))

// The last-working-day check reads employees; it has its own tests (rotaLastWorkingDay.test.ts).
vi.mock('@/lib/rota/last-working-day-guard', () => ({
  shiftAfterLastWorkingDayRefusal: vi.fn().mockResolvedValue(null),
}))

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { checkUserPermission } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/app/actions/audit'
import { shiftWithoutRightToWorkRefusal } from '@/lib/rota/right-to-work-guard'
import {
  getOrCreateRotaWeek,
  getWeekShifts,
  createShift,
  deleteShift,
  updateShift,
  acceptPortalShift,
  markEmployeeCouldntWork,
  markShiftSick,
  getActiveEmployeesForRota,
  getShiftAuditTrail,
} from '@/app/actions/rota'

const mockedPermission = checkUserPermission as unknown as Mock
const mockedCreateClient = createClient as unknown as Mock
const mockedCreateAdminClient = createAdminClient as unknown as Mock
const mockedLogAuditEvent = logAuditEvent as unknown as Mock

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockSupabaseClient(overrides: Record<string, unknown> = {}) {
  const client = {
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: { id: 'user-1', email: 'staff@example.com' } },
        error: null,
      }),
    },
    from: vi.fn().mockReturnValue({
      insert: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({ data: null, error: { code: '', message: 'Permission denied' } }),
        }),
      }),
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({ data: null, error: null }),
          gte: vi.fn().mockReturnValue({
            lte: vi.fn().mockReturnValue({
              order: vi.fn().mockReturnValue({
                order: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null }),
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({ data: null, error: null }),
          }),
        }),
      }),
      delete: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ error: null }),
      }),
    }),
    // Every rota write goes through write_rota_shifts_with_leave_guard now, so the
    // admin double needs an rpc. The default answer is "written, no conflicts".
    rpc: vi.fn().mockImplementation((_name: string, args: { p_shifts?: Array<{ ref: string }> }) =>
      Promise.resolve({
        data: {
          status: 'written',
          shifts: (args?.p_shifts ?? []).map(entry => ({ ref: entry.ref, shift_id: 'shift-new' })),
          conflicts: [],
          reason: null,
        },
        error: null,
      }),
    ),
    ...overrides,
  }
  mockedCreateClient.mockResolvedValue(client)
  mockedCreateAdminClient.mockReturnValue(client)
  return client
}

function makeEqChain(depth: number, terminal: unknown): unknown {
  let chain = terminal
  for (let i = 0; i < depth; i += 1) {
    chain = { eq: vi.fn().mockReturnValue(chain) }
  }
  return chain
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Rota actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('getActiveEmployeesForRota', () => {
    it('excludes a separating employee released from all remaining shifts', async () => {
      mockedPermission.mockResolvedValue(true)
      const employeeRows = [
        { employee_id: 'active', first_name: 'Ada', last_name: 'Active', preferred_name: null, job_title: 'Bar', separation_shift_policy: null, status: 'Active', employment_end_date: null },
        { employee_id: 'legacy', first_name: 'Lee', last_name: 'Legacy', preferred_name: null, job_title: 'Bar', separation_shift_policy: null, status: 'Started Separation', employment_end_date: null },
        { employee_id: 'working', first_name: 'Will', last_name: 'Work', preferred_name: null, job_title: 'Bar', separation_shift_policy: 'work_remaining', status: 'Started Separation', employment_end_date: '2099-12-31' },
        { employee_id: 'released', first_name: 'Rae', last_name: 'Lease', preferred_name: null, job_title: 'Bar', separation_shift_policy: 'release_remaining', status: 'Started Separation', employment_end_date: '2099-12-31' },
      ]
      const employeeOrder = vi.fn().mockResolvedValue({ data: employeeRows, error: null })
      const employeeQuery = {
        select: vi.fn().mockReturnValue({
          in: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({ order: employeeOrder }),
          }),
        }),
      }
      const settingsQuery = {
        select: vi.fn().mockReturnValue({
          in: vi.fn().mockResolvedValue({ data: [], error: null }),
        }),
      }
      const client = mockSupabaseClient()
      client.from = vi.fn((table: string) => table === 'employees' ? employeeQuery : settingsQuery)

      const result = await getActiveEmployeesForRota()

      expect(result.success).toBe(true)
      if (!result.success) return
      expect(result.data.map(employee => employee.employee_id)).toEqual(['active', 'legacy', 'working'])
      expect(employeeQuery.select).toHaveBeenCalledWith(
        'employee_id, first_name, last_name, preferred_name, job_title, separation_shift_policy, status, employment_end_date, onboarding_completed_at, created_at',
      )
    })
  })

  // -----------------------------------------------------------------------
  // getOrCreateRotaWeek
  // -----------------------------------------------------------------------

  describe('getOrCreateRotaWeek', () => {
    it('should return permission denied when user lacks rota view permission', async () => {
      mockedPermission.mockResolvedValue(false)

      const result = await getOrCreateRotaWeek('2026-04-06')
      expect(result).toEqual({ success: false, error: 'Permission denied' })
    })

    it('should reject a weekStart that is not a Monday', async () => {
      mockedPermission.mockResolvedValue(true)

      const result = await getOrCreateRotaWeek('2026-04-08') // Wednesday
      expect(result).toEqual({ success: false, error: 'weekStart must be a Monday' })
    })

    const existingWeek = {
      id: 'week-1',
      week_start: '2026-04-06',
      status: 'draft',
      published_at: null,
      published_by: null,
      has_unpublished_changes: false,
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    }

    /**
     * A rota_weeks double: `maybeSingle` answers the first read, `single` the read after a
     * unique violation, and `insert` the write.
     */
    function mockWeekTable(options: {
      firstRead: { data: unknown; error: unknown }
      insert?: { data: unknown; error: unknown }
      reread?: { data: unknown; error: unknown }
    }) {
      const maybeSingle = vi.fn().mockResolvedValue(options.firstRead)
      const single = vi.fn().mockResolvedValue(options.reread ?? { data: null, error: null })
      const insertSingle = vi.fn().mockResolvedValue(options.insert ?? { data: null, error: null })
      const insert = vi.fn().mockReturnValue({ select: vi.fn().mockReturnValue({ single: insertSingle }) })
      const eq = vi.fn().mockReturnValue({ maybeSingle, single })
      const client = mockSupabaseClient()
      client.from = vi.fn().mockReturnValue({ insert, select: vi.fn().mockReturnValue({ eq }) })
      return { insert, maybeSingle, single }
    }

    it('returns an existing week from one read without trying to insert', async () => {
      mockedPermission.mockResolvedValue(true)
      const table = mockWeekTable({ firstRead: { data: existingWeek, error: null } })

      const result = await getOrCreateRotaWeek('2026-04-06')

      expect(result).toEqual({ success: true, data: existingWeek })
      expect(table.insert).not.toHaveBeenCalled()
      // Only the view check ran: an existing week needs no edit permission.
      expect(mockedPermission).toHaveBeenCalledTimes(1)
      expect(mockedPermission).toHaveBeenCalledWith('rota', 'view')
    })

    it('creates a missing week for an editor', async () => {
      mockedPermission.mockResolvedValue(true)
      const table = mockWeekTable({
        firstRead: { data: null, error: null },
        insert: { data: existingWeek, error: null },
      })

      const result = await getOrCreateRotaWeek('2026-04-06')

      expect(result).toEqual({ success: true, data: existingWeek })
      expect(table.insert).toHaveBeenCalledWith({ week_start: '2026-04-06' })
      expect(mockedPermission).toHaveBeenCalledWith('rota', 'edit')
      expect(table.single).not.toHaveBeenCalled()
    })

    it('refuses to create a missing week for a viewer without edit permission', async () => {
      mockedPermission
        .mockResolvedValueOnce(true) // view
        .mockResolvedValueOnce(false) // edit
      const table = mockWeekTable({ firstRead: { data: null, error: null } })

      const result = await getOrCreateRotaWeek('2026-04-06')

      expect(result).toEqual({ success: false, error: 'Permission denied' })
      expect(table.insert).not.toHaveBeenCalled()
    })

    it('returns the read error rather than inserting when the first read fails', async () => {
      mockedPermission.mockResolvedValue(true)
      const table = mockWeekTable({ firstRead: { data: null, error: { code: 'XX000', message: 'read failed' } } })

      const result = await getOrCreateRotaWeek('2026-04-06')

      expect(result).toEqual({ success: false, error: 'read failed' })
      expect(table.insert).not.toHaveBeenCalled()
    })

    it('reads the week another request created when the insert hits a unique violation', async () => {
      mockedPermission.mockResolvedValue(true)
      const table = mockWeekTable({
        firstRead: { data: null, error: null },
        insert: { data: null, error: { code: '23505', message: 'duplicate key' } },
        reread: { data: existingWeek, error: null },
      })

      const result = await getOrCreateRotaWeek('2026-04-06')

      expect(result).toEqual({ success: true, data: existingWeek })
      expect(table.insert).toHaveBeenCalledTimes(1)
      expect(table.maybeSingle).toHaveBeenCalledTimes(1)
      expect(table.single).toHaveBeenCalledTimes(1)
    })

    it('returns any other insert error', async () => {
      mockedPermission.mockResolvedValue(true)
      const table = mockWeekTable({
        firstRead: { data: null, error: null },
        insert: { data: null, error: { code: '42501', message: 'insert refused' } },
      })

      const result = await getOrCreateRotaWeek('2026-04-06')

      expect(result).toEqual({ success: false, error: 'insert refused' })
      expect(table.single).not.toHaveBeenCalled()
    })
  })

  // -----------------------------------------------------------------------
  // getShiftAuditTrail
  // -----------------------------------------------------------------------

  describe('getShiftAuditTrail', () => {
    const SHIFT_ID = '11111111-1111-4111-8111-111111111111'
    const EMPLOYEE_ID = '22222222-2222-4222-8222-222222222222'

    it('refuses without rota view permission and reads nothing', async () => {
      mockedPermission.mockResolvedValue(false)
      const client = mockSupabaseClient()

      const result = await getShiftAuditTrail(SHIFT_ID)

      expect(result).toEqual({ success: false, error: 'Permission denied' })
      expect(client.from).not.toHaveBeenCalled()
    })

    it('refuses an id that is not a uuid', async () => {
      mockedPermission.mockResolvedValue(true)
      const client = mockSupabaseClient()

      const result = await getShiftAuditTrail('not-a-shift')

      expect(result).toEqual({ success: false, error: 'Invalid shift id' })
      expect(client.from).not.toHaveBeenCalled()
    })

    it("reads one shift's successful rota audit rows and names the people in them", async () => {
      mockedPermission.mockResolvedValue(true)
      const auditRow = {
        id: 'audit-1',
        created_at: '2026-10-02T23:10:00Z',
        user_email: 'manager@example.com',
        user_id: 'user-9',
        operation_type: 'update',
        resource_id: SHIFT_ID,
        old_values: { employee_id: null },
        new_values: { employee_id: EMPLOYEE_ID },
        additional_info: null,
      }
      const auditLimit = vi.fn().mockResolvedValue({ data: [auditRow], error: null })
      const auditOrder = vi.fn().mockReturnValue({ limit: auditLimit })
      const auditEq = vi.fn()
      const auditChain = { eq: auditEq, order: auditOrder }
      auditEq.mockReturnValue(auditChain)
      const employeesIn = vi.fn().mockResolvedValue({
        data: [{ employee_id: EMPLOYEE_ID, first_name: 'Amanda', last_name: 'Jones', preferred_name: null }],
        error: null,
      })
      const profilesIn = vi.fn().mockResolvedValue({
        data: [{ id: 'user-9', full_name: 'Billy', email: 'billy@example.com' }],
        error: null,
      })
      const client = mockSupabaseClient()
      client.from = vi.fn((table: string) => {
        if (table === 'audit_logs') return { select: vi.fn().mockReturnValue(auditChain) }
        if (table === 'employees') return { select: vi.fn().mockReturnValue({ in: employeesIn }) }
        if (table === 'profiles') return { select: vi.fn().mockReturnValue({ in: profilesIn }) }
        throw new Error(`unexpected table ${table}`)
      })

      const result = await getShiftAuditTrail(SHIFT_ID)

      expect(mockedPermission).toHaveBeenCalledWith('rota', 'view')
      expect(auditEq).toHaveBeenCalledWith('resource_type', 'rota_shift')
      expect(auditEq).toHaveBeenCalledWith('operation_status', 'success')
      expect(auditEq).toHaveBeenCalledWith('resource_id', SHIFT_ID)
      expect(employeesIn).toHaveBeenCalledWith('employee_id', [EMPLOYEE_ID])
      expect(profilesIn).toHaveBeenCalledWith('id', ['user-9'])
      expect(result).toEqual({
        success: true,
        data: {
          entries: [{
            id: 'audit-1',
            shift_id: SHIFT_ID,
            created_at: '2026-10-02T23:10:00Z',
            user_email: 'manager@example.com',
            user_id: 'user-9',
            user_name: 'Billy',
            operation_type: 'update',
            old_values: { employee_id: null },
            new_values: { employee_id: EMPLOYEE_ID },
            additional_info: null,
          }],
          valueLabels: { [EMPLOYEE_ID]: 'Amanda' },
        },
      })
    })

    it('returns the error when the audit read fails', async () => {
      mockedPermission.mockResolvedValue(true)
      const auditEq = vi.fn()
      const auditChain = {
        eq: auditEq,
        order: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue({ data: null, error: { message: 'audit down' } }) }),
      }
      auditEq.mockReturnValue(auditChain)
      const client = mockSupabaseClient()
      client.from = vi.fn().mockReturnValue({ select: vi.fn().mockReturnValue(auditChain) })

      const result = await getShiftAuditTrail(SHIFT_ID)

      expect(result).toEqual({ success: false, error: 'audit down' })
    })
  })

  // -----------------------------------------------------------------------
  // getWeekShifts
  // -----------------------------------------------------------------------

  describe('getWeekShifts', () => {
    it('should return permission denied when user lacks rota view permission', async () => {
      mockedPermission.mockResolvedValue(false)

      const result = await getWeekShifts('2026-04-06')
      expect(result).toEqual({ success: false, error: 'Permission denied' })
    })

    it('should return shifts for valid week', async () => {
      mockedPermission.mockResolvedValue(true)

      const shifts = [
        { id: 'shift-1', shift_date: '2026-04-06', start_time: '09:00' },
        { id: 'shift-2', shift_date: '2026-04-07', start_time: '10:00' },
      ]

      const client = mockSupabaseClient()
      client.from = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          gte: vi.fn().mockReturnValue({
            lte: vi.fn().mockReturnValue({
              order: vi.fn().mockReturnValue({
                order: vi.fn().mockResolvedValue({ data: shifts, error: null }),
              }),
            }),
          }),
        }),
      })

      const result = await getWeekShifts('2026-04-06')
      expect(result).toEqual({ success: true, data: shifts })
    })

    it('should keep returning shifts if the sick reason migration is not applied yet', async () => {
      mockedPermission.mockResolvedValue(true)

      const shifts = [
        { id: 'shift-1', shift_date: '2026-04-06', start_time: '09:00' },
        { id: 'shift-2', shift_date: '2026-04-07', start_time: '10:00' },
      ]

      const makeQueryResult = (result: unknown) => ({
        gte: vi.fn().mockReturnValue({
          lte: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue(result),
            }),
          }),
        }),
      })

      const select = vi
        .fn()
        .mockReturnValueOnce(makeQueryResult({
          data: null,
          error: { code: '42703', message: 'column rota_shifts.sick_reason does not exist' },
        }))
        .mockReturnValueOnce(makeQueryResult({ data: shifts, error: null }))

      const client = mockSupabaseClient()
      client.from = vi.fn().mockReturnValue({ select })

      const result = await getWeekShifts('2026-04-06')

      expect(result).toEqual({
        success: true,
        data: shifts.map(shift => ({ ...shift, sick_reason: null })),
      })
      expect(select).toHaveBeenCalledTimes(2)
    })

    it('should keep returning shifts if the acceptance migration is not applied yet', async () => {
      mockedPermission.mockResolvedValue(true)

      const shifts = [
        { id: 'shift-1', shift_date: '2026-04-06', start_time: '09:00', status: 'scheduled' },
        { id: 'shift-2', shift_date: '2026-04-07', start_time: '10:00', status: 'scheduled' },
      ]

      const makeQueryResult = (result: unknown) => ({
        gte: vi.fn().mockReturnValue({
          lte: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue(result),
            }),
          }),
        }),
      })

      const select = vi
        .fn()
        .mockReturnValueOnce(makeQueryResult({
          data: null,
          error: { code: '42703', message: 'column rota_shifts.acceptance_status does not exist' },
        }))
        .mockReturnValueOnce(makeQueryResult({ data: shifts, error: null }))

      const client = mockSupabaseClient()
      client.from = vi.fn().mockReturnValue({ select })

      const result = await getWeekShifts('2026-04-06')

      expect(result).toEqual({
        success: true,
        data: shifts.map(shift => ({
          ...shift,
          acceptance_status: null,
          acceptance_decided_at: null,
          acceptance_decided_by: null,
          acceptance_note: null,
          auto_accept_reason: null,
          auto_accept_warning_sent_at: null,
        })),
      })
      expect(select).toHaveBeenCalledTimes(2)
    })

    it('should return error when Supabase query fails', async () => {
      mockedPermission.mockResolvedValue(true)

      const client = mockSupabaseClient()
      client.from = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          gte: vi.fn().mockReturnValue({
            lte: vi.fn().mockReturnValue({
              order: vi.fn().mockReturnValue({
                order: vi.fn().mockResolvedValue({ data: null, error: { message: 'DB error' } }),
              }),
            }),
          }),
        }),
      })

      const result = await getWeekShifts('2026-04-06')
      expect(result).toEqual({ success: false, error: 'DB error' })
    })
  })

  // -----------------------------------------------------------------------
  // acceptPortalShift
  // -----------------------------------------------------------------------

  describe('acceptPortalShift', () => {
    it('returns the real update error when the shift is found but acceptance cannot be saved', async () => {
      const shiftId = '550e8400-e29b-41d4-a716-446655440001'
      const employeeId = '660e8400-e29b-41d4-a716-446655440001'
      const employee = {
        employee_id: employeeId,
        first_name: 'Peter',
        last_name: 'Pitcher',
        email_address: 'peter@example.com',
        status: 'Active',
        employment_end_date: null,
      }
      const shift = {
        id: shiftId,
        week_id: '770e8400-e29b-41d4-a716-446655440001',
        employee_id: employeeId,
        shift_date: '2099-01-01',
        start_time: '09:00',
        end_time: '17:00',
        unpaid_break_minutes: 30,
        department: 'bar',
        status: 'scheduled',
        is_open_shift: false,
        acceptance_status: 'pending',
      }

      const serverClient = {
        auth: {
          getUser: vi.fn().mockResolvedValue({
            data: { user: { id: 'user-1', email: 'staff@example.com' } },
            error: null,
          }),
        },
        from: vi.fn().mockImplementation((table: string) => {
          if (table === 'employees') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  in: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: employee, error: null }),
                  }),
                }),
              }),
            }
          }
          throw new Error(`Unexpected table: ${table}`)
        }),
      }

      const publishedUpdateError = 'column rota_published_shifts.acceptance_status does not exist'
      const publishedUpdateMaybeSingle = vi.fn().mockResolvedValue({
        data: null,
        error: { message: publishedUpdateError },
      })
      // id, employee and the acceptance status it was read with.
      const publishedUpdate = vi.fn().mockReturnValue(makeEqChain(3, {
        select: vi.fn().mockReturnValue({
          maybeSingle: publishedUpdateMaybeSingle,
        }),
      }))
      const liveUpdate = vi.fn()
      const adminClient = {
        from: vi.fn().mockImplementation((table: string) => {
          // The portal worker is resolved with the service role.
          if (table === 'employees') return serverClient.from('employees')
          if (table === 'rota_published_shifts') {
            return {
              select: vi.fn().mockReturnValue(makeEqChain(4, {
                maybeSingle: vi.fn().mockResolvedValue({ data: shift, error: null }),
              })),
              update: publishedUpdate,
            }
          }
          if (table === 'rota_shifts') {
            return { update: liveUpdate }
          }
          throw new Error(`Unexpected table: ${table}`)
        }),
      }

      mockedCreateClient.mockResolvedValue(serverClient)
      mockedCreateAdminClient.mockReturnValue(adminClient)

      const result = await acceptPortalShift(shiftId)

      expect(result).toEqual({ success: false, error: publishedUpdateError })
      expect(liveUpdate).not.toHaveBeenCalled()
    })
  })

  // -----------------------------------------------------------------------
  // createShift
  // -----------------------------------------------------------------------

  describe('createShift', () => {
    const validInput = {
      weekId: '550e8400-e29b-41d4-a716-446655440000',
      employeeId: '660e8400-e29b-41d4-a716-446655440000',
      shiftDate: '2026-04-06',
      startTime: '09:00',
      endTime: '17:00',
      unpaidBreakMinutes: 30,
      department: 'FOH',
      isOpenShift: false,
      isOvernight: false,
    }

    it('should return permission denied when user lacks rota create permission', async () => {
      mockedPermission.mockResolvedValue(false)

      const result = await createShift(validInput)
      expect(result).toEqual({ success: false, error: 'Permission denied' })
    })

    it('should reject invalid input (missing department)', async () => {
      mockedPermission.mockResolvedValue(true)

      const result = await createShift({
        ...validInput,
        department: '', // invalid — min length 1
      })

      expect(result.success).toBe(false)
    })

    it('should reject shift date outside rota week range', async () => {
      mockedPermission.mockResolvedValue(true)

      const client = mockSupabaseClient()
      // Mock week lookup returning week_start of 2026-04-06
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'rota_weeks') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { week_start: '2026-04-06' },
                  error: null,
                }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ error: null }),
              }),
            }),
          }
        }
        return {
          insert: vi.fn().mockReturnValue({
            select: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({ data: null, error: null }),
            }),
          }),
        }
      })

      const result = await createShift({
        ...validInput,
        shiftDate: '2026-04-20', // outside week range
      })

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toContain('Shift date must be within this rota week')
      }
    })

    it('should create shift successfully and log audit event', async () => {
      mockedPermission.mockResolvedValue(true)

      const createdShift = { id: 'shift-new', ...validInput }

      const client = mockSupabaseClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'rota_weeks') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { week_start: '2026-04-06' },
                  error: null,
                }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ error: null }),
              }),
            }),
          }
        }
        if (table === 'rota_shifts') {
          // The guarded write returns the new id; the action then reads the row back.
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: createdShift, error: null }),
              }),
            }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      })

      const result = await createShift(validInput)
      expect(result.success).toBe(true)
      // The leave guard is the only thing stopping a shift landing on approved
      // leave (decision D1), so assert the write actually went through it.
      expect(client.rpc).toHaveBeenCalledWith(
        'write_rota_shifts_with_leave_guard',
        expect.objectContaining({ p_shifts: expect.any(Array) }),
      )
      expect(mockedLogAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          operation_type: 'create',
          resource_type: 'rota_shift',
        }),
      )
    })

    it('refuses a shift for someone with no right to work check recorded, and writes nothing', async () => {
      mockedPermission.mockResolvedValue(true)
      vi.mocked(shiftWithoutRightToWorkRefusal).mockResolvedValueOnce(
        'No right to work check recorded for Sam. Record it on their employee page first.',
      )
      const client = mockSupabaseClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'rota_weeks') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: { week_start: '2026-04-06' }, error: null }),
              }),
            }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      })

      const result = await createShift(validInput)

      expect(result).toEqual({
        success: false,
        error: 'No right to work check recorded for Sam. Record it on their employee page first.',
      })
      expect(shiftWithoutRightToWorkRefusal).toHaveBeenCalledWith(expect.anything(), [validInput.employeeId])
      expect(client.rpc).not.toHaveBeenCalled()
    })

    it('should refuse when the guard reports approved leave', async () => {
      mockedPermission.mockResolvedValue(true)

      const client = mockSupabaseClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'rota_weeks') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: { week_start: '2026-04-06' }, error: null }),
              }),
            }),
          }
        }
        if (table === 'employees') {
          return {
            select: vi.fn().mockReturnValue({
              in: vi.fn().mockResolvedValue({
                data: [{ employee_id: validInput.employeeId, first_name: 'Billy', last_name: 'Summers', preferred_name: null }],
                error: null,
              }),
            }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      })
      client.rpc = vi.fn().mockResolvedValue({
        data: {
          status: 'leave_conflict',
          shifts: [],
          conflicts: [{ ref: 'shift', employee_id: validInput.employeeId, conflict_date: '2026-04-06' }],
          reason: 'employee_on_leave',
        },
        error: null,
      })

      const result = await createShift(validInput)
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toContain('approved leave')
      }
    })
  })

  // -----------------------------------------------------------------------
  // deleteShift
  // -----------------------------------------------------------------------

  describe('deleteShift', () => {
    it('should return permission denied when user lacks rota delete permission', async () => {
      mockedPermission.mockResolvedValue(false)

      const result = await deleteShift('shift-1')
      expect(result).toEqual({ success: false, error: 'Permission denied' })
    })

    it('should delete shift and log audit event', async () => {
      mockedPermission.mockResolvedValue(true)

      const client = mockSupabaseClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'rota_shifts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { week_id: 'week-1', employee_id: 'emp-1', shift_date: '2026-04-06' },
                  error: null,
                }),
              }),
            }),
            delete: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ error: null }),
            }),
          }
        }
        if (table === 'rota_weeks') {
          return {
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ error: null }),
              }),
            }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      })

      const result = await deleteShift('shift-1')
      expect(result).toEqual({ success: true })
      expect(mockedLogAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          operation_type: 'delete',
          resource_type: 'rota_shift',
          resource_id: 'shift-1',
        }),
      )
    })

    it('should return error when Supabase delete fails', async () => {
      mockedPermission.mockResolvedValue(true)

      const client = mockSupabaseClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'rota_shifts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { week_id: 'week-1', employee_id: 'emp-1', shift_date: '2026-04-06' },
                  error: null,
                }),
              }),
            }),
            delete: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ error: { message: 'FK violation' } }),
            }),
          }
        }
        return {}
      })

      const result = await deleteShift('shift-1')
      expect(result).toEqual({ success: false, error: 'FK violation' })
    })
  })

  // -----------------------------------------------------------------------
  // updateShift
  // -----------------------------------------------------------------------

  describe('updateShift', () => {
    it('should return permission denied when user lacks rota edit permission', async () => {
      mockedPermission.mockResolvedValue(false)

      const result = await updateShift('shift-1', { start_time: '10:00' })
      expect(result).toEqual({ success: false, error: 'Permission denied' })
    })

    it('should update shift successfully', async () => {
      mockedPermission.mockResolvedValue(true)

      const updatedShift = {
        id: 'shift-1',
        week_id: 'week-1',
        start_time: '10:00',
        end_time: '17:00',
      }

      const currentShift = {
        employee_id: 'employee-1',
        is_open_shift: false,
        status: 'scheduled',
        shift_date: '2026-04-06',
        start_time: '09:00',
        end_time: '17:00',
      }

      const client = mockSupabaseClient()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'rota_shifts') {
          // The action reads the current row with a named column list, writes through
          // the guarded RPC, then reads the result back with select('*').
          return {
            select: vi.fn().mockImplementation((columns: string) => ({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: columns === '*' ? updatedShift : currentShift,
                  error: null,
                }),
              }),
            })),
          }
        }
        if (table === 'payroll_periods') {
          // A time change clears the covering payroll approval; no period covers this date.
          return {
            select: vi.fn().mockReturnValue({
              lte: vi.fn().mockReturnValue({ gte: vi.fn().mockResolvedValue({ data: [], error: null }) }),
            }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      })

      const result = await updateShift('shift-1', { start_time: '10:00' })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.start_time).toBe('10:00')
      }
      expect(client.rpc).toHaveBeenCalledWith(
        'write_rota_shifts_with_leave_guard',
        expect.objectContaining({
          p_shifts: [expect.objectContaining({
            shift_id: 'shift-1',
            // is_overnight is always set from the times on the server.
            values: expect.objectContaining({ start_time: '10:00', is_overnight: false }),
          })],
        }),
      )
    })
  })

  // -----------------------------------------------------------------------
  // markShiftSick
  // -----------------------------------------------------------------------

  describe('markShiftSick', () => {
    it("should require a Couldn't Work reason", async () => {
      mockedPermission.mockResolvedValue(true)

      const result = await markShiftSick('shift-1', '   ')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toBe("Couldn't Work reason is required")
      }
      expect(mockedCreateClient).not.toHaveBeenCalled()
    })

    it("should add a Couldn't Work marker and move assigned shifts to open shifts without deleting them", async () => {
      mockedPermission.mockResolvedValue(true)

      const weekId = '550e8400-e29b-41d4-a716-446655440000'
      const employeeId = '660e8400-e29b-41d4-a716-446655440000'
      const currentShift = {
        id: 'shift-1',
        week_id: weekId,
        employee_id: employeeId,
        shift_date: '2026-04-06',
        start_time: '09:00',
        end_time: '17:00',
        status: 'scheduled',
        is_open_shift: false,
        sick_reason: null,
      }
      const markerShift = {
        id: 'couldnt-work-1',
        week_id: weekId,
        employee_id: employeeId,
        shift_date: '2026-04-06',
        start_time: '00:00',
        end_time: '00:00',
        unpaid_break_minutes: 0,
        department: 'bar',
        status: 'sick',
        sick_reason: 'Flu',
        is_open_shift: false,
        name: "Couldn't Work",
      }

      const client = mockSupabaseClient()
      let rotaShiftSelectCall = 0
      const rotaShiftSelect = vi.fn().mockImplementation(() => {
        rotaShiftSelectCall += 1
        if (rotaShiftSelectCall === 1) {
          return makeEqChain(1, {
            single: vi.fn().mockResolvedValue({ data: currentShift, error: null }),
          })
        }
        if (rotaShiftSelectCall === 2) {
          return makeEqChain(4, {
            order: vi.fn().mockResolvedValue({ data: [], error: null }),
          })
        }
        if (rotaShiftSelectCall === 3) {
          return makeEqChain(5, Promise.resolve({ data: [{ id: currentShift.id }], error: null }))
        }
        throw new Error(`Unexpected rota_shifts select call: ${rotaShiftSelectCall}`)
      })
      const insertMarkerShift = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({ data: markerShift, error: null }),
        }),
      })
      const moveShiftToOpenIn = vi.fn().mockResolvedValue({ error: null })
      const moveShiftToOpen = vi.fn().mockReturnValue({ in: moveShiftToOpenIn })
      const rotaShiftDelete = vi.fn()

      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'rota_shifts') {
          return {
            select: rotaShiftSelect,
            insert: insertMarkerShift,
            update: moveShiftToOpen,
            delete: rotaShiftDelete,
          }
        }
        if (table === 'rota_weeks') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { week_start: '2026-04-06' },
                  error: null,
                }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ error: null }),
              }),
            }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      })

      const publishedSnapshotIn = vi.fn().mockResolvedValue({ error: null })
      const publishedSnapshotUpdate = vi.fn().mockReturnValue({ in: publishedSnapshotIn })
      const publishedSnapshotDelete = vi.fn()
      mockedCreateAdminClient.mockReturnValue({
        from: vi.fn().mockReturnValue({
          update: publishedSnapshotUpdate,
          delete: publishedSnapshotDelete,
        }),
      })

      const result = await markShiftSick('shift-1', 'Flu')

      expect(result).toEqual({ success: true, data: markerShift })
      expect(insertMarkerShift).toHaveBeenCalledWith(expect.objectContaining({
        week_id: weekId,
        employee_id: employeeId,
        shift_date: '2026-04-06',
        status: 'sick',
        sick_reason: 'Flu',
        name: "Couldn't Work",
      }))
      expect(moveShiftToOpen).toHaveBeenCalledWith(expect.objectContaining({
        employee_id: null,
        is_open_shift: true,
        reassigned_from_id: employeeId,
        reassignment_reason: 'Couldn\'t Work: Flu',
      }))
      expect(moveShiftToOpenIn).toHaveBeenCalledWith('id', ['shift-1'])
      expect(publishedSnapshotUpdate).toHaveBeenCalledWith(expect.objectContaining({
        employee_id: null,
        is_open_shift: true,
      }))
      expect(publishedSnapshotIn).toHaveBeenCalledWith('id', ['shift-1'])
      expect(rotaShiftDelete).not.toHaveBeenCalled()
      expect(publishedSnapshotDelete).not.toHaveBeenCalled()
      expect(mockedLogAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          operation_type: 'mark_sick',
          resource_type: 'rota_shift',
          resource_id: 'couldnt-work-1',
          new_values: { status: 'sick', sick_reason: 'Flu', employee_id: employeeId },
          additional_info: expect.objectContaining({
            moved_shift_ids_to_open: ['shift-1'],
          }),
        }),
      )
      expect(mockedLogAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          operation_type: 'update',
          resource_type: 'employee',
          resource_id: employeeId,
          additional_info: expect.objectContaining({
            action: 'mark_shift_sick',
            sick_reason: 'Flu',
            moved_shift_ids_to_open: ['shift-1'],
          }),
        }),
      )
    })
  })

  describe('markEmployeeCouldntWork', () => {
    it("should create a Couldn't Work record when there is no existing shift", async () => {
      mockedPermission.mockResolvedValue(true)

      const weekId = '550e8400-e29b-41d4-a716-446655440000'
      const employeeId = '660e8400-e29b-41d4-a716-446655440000'
      const createdShift = {
        id: 'shift-1',
        week_id: weekId,
        employee_id: employeeId,
        shift_date: '2026-04-06',
        start_time: '00:00',
        end_time: '00:00',
        unpaid_break_minutes: 0,
        department: 'bar',
        status: 'sick',
        sick_reason: 'Family emergency',
        is_open_shift: false,
        name: "Couldn't Work",
      }

      const insertShift = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({ data: createdShift, error: null }),
        }),
      })

      const client = mockSupabaseClient()
      const rotaShiftSelect = vi
        .fn()
        .mockReturnValueOnce(makeEqChain(4, {
          order: vi.fn().mockResolvedValue({ data: [], error: null }),
        }))
        .mockReturnValueOnce(makeEqChain(5, Promise.resolve({ data: [], error: null })))
      const rotaShiftDelete = vi.fn()
      client.from = vi.fn().mockImplementation((table: string) => {
        if (table === 'rota_weeks') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { week_start: '2026-04-06' },
                  error: null,
                }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ error: null }),
              }),
            }),
          }
        }
        if (table === 'rota_shifts') {
          return {
            select: rotaShiftSelect,
            insert: insertShift,
            delete: rotaShiftDelete,
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      })

      const result = await markEmployeeCouldntWork({
        weekId,
        employeeId,
        shiftDate: '2026-04-06',
        reason: 'Family emergency',
      })

      expect(result).toEqual({ success: true, data: createdShift })
      expect(insertShift).toHaveBeenCalledWith(expect.objectContaining({
        week_id: weekId,
        employee_id: employeeId,
        shift_date: '2026-04-06',
        start_time: '00:00',
        end_time: '00:00',
        unpaid_break_minutes: 0,
        status: 'sick',
        sick_reason: 'Family emergency',
        name: "Couldn't Work",
      }))
      expect(mockedLogAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          operation_type: 'mark_sick',
          resource_type: 'rota_shift',
          resource_id: 'shift-1',
        }),
      )
      expect(mockedLogAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          operation_type: 'update',
          resource_type: 'employee',
          resource_id: employeeId,
          additional_info: expect.objectContaining({
            created_from_empty_cell: true,
            sick_reason: 'Family emergency',
          }),
        }),
      )
      expect(rotaShiftDelete).not.toHaveBeenCalled()
    })
  })
})
