// Marking someone as Former removes their birthday from the shared operations calendar.
//
// The yearly birthday entry was only removed when the status was edited by hand or the record was
// deleted, so everyone who left through finalizeEmployeeSeparation (the nightly job included) kept
// appearing on the calendar. Found on 11 December 2026 when a one-shift leaver's birthday showed up.
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/google-calendar-birthdays', () => ({ deleteBirthdayCalendarEvent: vi.fn() }))

import { deleteBirthdayCalendarEvent } from '@/lib/google-calendar-birthdays'
import { finalizeEmployeeSeparation } from '@/lib/employees/separation'
import type { createAdminClient } from '@/lib/supabase/admin'

const mockedDeleteBirthday = deleteBirthdayCalendarEvent as unknown as ReturnType<typeof vi.fn>

type AdminClient = ReturnType<typeof createAdminClient>
type QueryCall = { table: string; method: string; args: unknown[] }

const EMPLOYEE_ID = '00000000-0000-4000-8000-000000000001'
const AUTH_USER_ID = '00000000-0000-4000-8000-0000000000aa'
const TODAY = '2026-11-02'


/**
 * An admin client whose query chains record their calls and resolve on await. The employee has a
 * login, every check finds nothing blocking unless told otherwise, and every write succeeds.
 */
function adminClientFor(options: {
  deleteUserError?: { message: string } | null
  futureShifts?: Array<{ id: string; shift_date: string }>
  futureLeave?: Array<{ leave_date: string }>
}) {
  const calls: QueryCall[] = []

  function query(table: string) {
    const methods: string[] = []
    const chain: object = new Proxy({}, {
      get(_target, property) {
        if (property === 'then') {
          let result: unknown = { data: [], error: null }
          if (table === 'employees' && methods.includes('maybeSingle')) {
            result = {
              data: { auth_user_id: AUTH_USER_ID, email_address: 'alex@example.com', status: 'Started Separation', employment_end_date: TODAY },
              error: null,
            }
          } else if (table === 'employees' && methods.includes('update') && methods.includes('select')) {
            result = { data: [{ employee_id: EMPLOYEE_ID }], error: null }
          } else if (table === 'rota_shifts') {
            result = { data: options.futureShifts ?? [], error: null }
          } else if (table === 'leave_days') {
            result = { data: options.futureLeave ?? [], error: null }
          } else if (methods.includes('update') || methods.includes('delete') || methods.includes('insert')) {
            result = { data: null, error: null }
          }
          return (resolve: (value: unknown) => unknown) => resolve(result)
        }
        return (...args: unknown[]) => {
          calls.push({ table, method: String(property), args })
          methods.push(String(property))
          return chain
        }
      },
    })
    return chain
  }

  const deleteUser = vi.fn().mockResolvedValue({ error: options.deleteUserError ?? null })
  const client = {
    from: vi.fn((table: string) => query(table)),
    auth: { admin: { deleteUser } },
  }
  return { client: client as unknown as AdminClient, calls, deleteUser }
}

describe('finalizeEmployeeSeparation and the birthday calendar', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('removes the birthday entry once they are marked as Former', async () => {
    mockedDeleteBirthday.mockResolvedValue(true)
    const { client } = adminClientFor({})

    const result = await finalizeEmployeeSeparation(EMPLOYEE_ID, { adminClient: client, todayIso: TODAY, source: 'automatic' })

    expect(result.success).toBe(true)
    expect(mockedDeleteBirthday).toHaveBeenCalledWith(EMPLOYEE_ID)
  })

  it('still marks them as Former when the calendar delete fails', async () => {
    // The helper reports a failure by returning false; it does not throw.
    mockedDeleteBirthday.mockResolvedValue(false)
    const { client } = adminClientFor({})

    const result = await finalizeEmployeeSeparation(EMPLOYEE_ID, { adminClient: client, todayIso: TODAY })

    expect(result).toEqual({ success: true, employmentEndDate: TODAY, authUserDeleted: true })
  })

  it('leaves the birthday alone when the separation is refused', async () => {
    const { client } = adminClientFor({ futureShifts: [{ id: 'shift-1', shift_date: '2026-11-05' }] })

    const result = await finalizeEmployeeSeparation(EMPLOYEE_ID, { adminClient: client, todayIso: TODAY })

    expect(result.success).toBe(false)
    expect(mockedDeleteBirthday).not.toHaveBeenCalled()
  })
})
