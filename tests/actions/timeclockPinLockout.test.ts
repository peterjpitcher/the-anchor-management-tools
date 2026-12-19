import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The public kiosk's PIN check: everyone needs their own PIN (no phone-number fallback), and a run
// of wrong PINs locks out the person and the device. Counted per server copy here: Upstash is not
// configured in tests, which is the same fallback production uses when Redis is down.

vi.mock('@/lib/employees/right-to-work-loader', () => ({
  loadRightToWorkVerdicts: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map() })),
  loadRightToWorkVerdictsByIds: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map(), people: new Map() })),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn(async () => false) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn() }))
vi.mock('@/lib/rota/payroll-approval-invalidation', () => ({ clearPayrollApprovalsForDate: vi.fn(async () => true) }))

const requestHeaders = vi.hoisted(() => ({ address: '203.0.113.1' }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': requestHeaders.address }),
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { createClient as createServerClient } from '@/lib/supabase/server'
import { clockIn } from '@/app/actions/timeclock'
import { hashTimeclockPin } from '@/lib/timeclock/pin'

const PIN_HASH = hashTimeclockPin('2468')
const inserts: unknown[] = []

function fakeAdmin(employee: Record<string, unknown>) {
  const from = vi.fn((table: string) => {
    const c: Record<string, unknown> = {}
    let action = 'select'
    for (const method of ['select', 'eq', 'is', 'limit', 'order', 'gte', 'lte']) c[method] = () => c
    c.insert = (row: unknown) => {
      action = 'insert'
      inserts.push(row)
      return c
    }
    c.update = () => {
      action = 'update'
      return c
    }
    const answer = () => {
      if (table === 'employees') return { data: employee, error: null }
      if (table === 'rota_shifts') return { data: [], error: null }
      if (action === 'insert' || action === 'update') {
        return { data: { id: 'sess-1', employee_id: employee.employee_id, clock_in_at: '2026-12-19T10:00:00.000Z' }, error: null }
      }
      return { data: null, error: null }
    }
    c.single = async () => answer()
    c.maybeSingle = async () => answer()
    c.then = (resolve: (value: unknown) => unknown) => Promise.resolve(answer()).then(resolve)
    return c
  })
  vi.mocked(createAdminClient).mockReturnValue({ from } as never)
}

function person(id: string, pinHash: string | null = PIN_HASH) {
  return { employee_id: id, status: 'Active', employment_end_date: null, timeclock_pin_hash: pinHash }
}

const savedUpstash = { url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN }

beforeAll(() => {
  delete process.env.UPSTASH_REDIS_REST_URL
  delete process.env.UPSTASH_REDIS_REST_TOKEN
})

afterAll(() => {
  if (savedUpstash.url) process.env.UPSTASH_REDIS_REST_URL = savedUpstash.url
  if (savedUpstash.token) process.env.UPSTASH_REDIS_REST_TOKEN = savedUpstash.token
})

let addressCounter = 0

beforeEach(() => {
  vi.clearAllMocks()
  inserts.length = 0
  // A fresh device address per test, so one test's wrong PINs never lock out the next.
  addressCounter += 1
  requestHeaders.address = `203.0.113.${addressCounter}`
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(createServerClient).mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }) },
  } as never)
})

describe('kiosk PIN check', () => {
  it('tells someone with no PIN to ask a manager, and never accepts their phone digits', async () => {
    fakeAdmin({ ...person('emp-no-pin', null), mobile_number: '07700902468' })

    await expect(clockIn('emp-no-pin', '2468')).resolves.toEqual({
      success: false,
      error: "You don't have a PIN yet. Ask a manager to set one.",
    })
    expect(inserts).toHaveLength(0)
  })

  it('clocks in with the right PIN', async () => {
    fakeAdmin(person('emp-ok'))
    await expect(clockIn('emp-ok', '2468')).resolves.toMatchObject({ success: true })
  })

  it('locks a person out after five wrong PINs, even with the right PIN, and logs each wrong one', async () => {
    fakeAdmin(person('emp-guessed'))

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect(clockIn('emp-guessed', '1111')).resolves.toEqual({ success: false, error: 'Timeclock PIN did not match.' })
    }
    // The fifth wrong PIN uses up the allowance and says so straight away.
    await expect(clockIn('emp-guessed', '1111')).resolves.toEqual({
      success: false,
      error: 'Too many wrong PINs. Try again in 15 minutes or ask a manager.',
    })
    await expect(clockIn('emp-guessed', '2468')).resolves.toEqual({
      success: false,
      error: 'Too many wrong PINs. Try again in 15 minutes or ask a manager.',
    })
    expect(inserts).toHaveLength(0)
    expect(console.warn).toHaveBeenCalledTimes(5)
  })

  it('locks out a device that guesses across many people', async () => {
    for (let index = 0; index < 30; index += 1) {
      fakeAdmin(person(`emp-sweep-${index}`))
      await clockIn(`emp-sweep-${index}`, '1111')
    }

    // Someone else, never guessed at, from the same device.
    fakeAdmin(person('emp-innocent'))
    await expect(clockIn('emp-innocent', '2468')).resolves.toEqual({
      success: false,
      error: 'Too many wrong PINs. Try again in 15 minutes or ask a manager.',
    })

    // The same person from another device is still let in.
    requestHeaders.address = '198.51.100.7'
    await expect(clockIn('emp-innocent', '2468')).resolves.toMatchObject({ success: true })
  })
})
