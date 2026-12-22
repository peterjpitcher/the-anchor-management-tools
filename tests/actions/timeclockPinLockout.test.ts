// The public kiosk counts wrong PINs per employee and per address and locks PIN entry after
// 5 wrong PINs for one employee (or 30 from one address) in 15 minutes. An employee with no PIN
// set can still use the last four digits of their phone, under the same lockout.
// Upstash is not configured here, so the per-server-copy counter is the one in use.

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ ip: '203.0.113.1', pinHash: null as string | null, mobile: null as string | null }))

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': state.ip }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn(async () => false) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: vi.fn(async () => ({ user: null })) }))
vi.mock('@/lib/employees/right-to-work-loader', () => ({
  // A correct PIN gets past the identity check and stops here, before any write.
  loadRightToWorkVerdictsByIds: vi.fn(async () => ({ ok: false })),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table !== 'employees') throw new Error(`unexpected table ${table}`)
      return {
        select: () => ({
          eq: (_column: string, employeeId: string) => ({
            single: async () => ({
              data: { employee_id: employeeId, status: 'Active', employment_end_date: null, timeclock_pin_hash: state.pinHash, mobile_number: state.mobile },
              error: null,
            }),
          }),
        }),
      }
    },
  }),
}))

import { clockIn, clockOut } from '@/app/actions/timeclock'
import { hashTimeclockPin } from '@/lib/timeclock/pin'

const PIN_HASH = hashTimeclockPin('1234')
const WRONG = 'That PIN is not right. Try again, or ask a manager.'
const LOCKED = 'Too many wrong PINs. Try again in 15 minutes, or ask a manager.'
const PAST_IDENTITY = 'Clocking in is not available right now. Please see a manager.'

let run = 0
beforeEach(() => {
  run += 1
  state.ip = `203.0.113.${run}`
  state.pinHash = PIN_HASH
  state.mobile = null
})

describe('timeclock wrong-PIN lockout', () => {
  it('locks one employee after 5 wrong PINs, even against the right PIN', async () => {
    const employee = `emp-lock-${run}`
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(clockIn(employee, '9999')).resolves.toEqual({ success: false, error: WRONG })
    }

    await expect(clockIn(employee, '1234')).resolves.toEqual({ success: false, error: LOCKED })
    await expect(clockOut(employee, '1234')).resolves.toEqual({ success: false, error: LOCKED })
  })

  it('lets the right PIN through after fewer than 5 wrong ones', async () => {
    const employee = `emp-ok-${run}`
    for (let attempt = 0; attempt < 4; attempt++) {
      await clockIn(employee, '9999')
    }

    await expect(clockIn(employee, '1234')).resolves.toEqual({ success: false, error: PAST_IDENTITY })
  })

  it('does not lock a colleague on the same kiosk', async () => {
    const employee = `emp-a-${run}`
    for (let attempt = 0; attempt < 5; attempt++) await clockIn(employee, '9999')

    await expect(clockIn(`emp-b-${run}`, '1234')).resolves.toEqual({ success: false, error: PAST_IDENTITY })
  })

  it('locks the address after 30 wrong PINs across many employees', async () => {
    for (let index = 0; index < 30; index++) {
      await expect(clockIn(`emp-spray-${run}-${index}`, '9999')).resolves.toEqual({ success: false, error: WRONG })
    }

    await expect(clockIn(`emp-fresh-${run}`, '1234')).resolves.toEqual({ success: false, error: LOCKED })
  })

  it('accepts the phone last four when no PIN is set, and locks after 5 wrong tries', async () => {
    state.pinHash = null
    state.mobile = '07700 900123'
    const employee = `emp-nopin-${run}`

    await expect(clockIn(employee, '0123')).resolves.toEqual({ success: false, error: PAST_IDENTITY })
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(clockIn(employee, '9999')).resolves.toEqual({ success: false, error: WRONG })
    }
    await expect(clockIn(employee, '0123')).resolves.toEqual({ success: false, error: LOCKED })
  })
})
