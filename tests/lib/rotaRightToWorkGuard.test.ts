import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { shiftWithoutRightToWorkRefusal } from '@/lib/rota/right-to-work-guard'

/**
 * The rota's right to work guard (owner decision, 12 December 2026), run against the real rule
 * and a fake database: new starters with no valid check are refused by name, existing staff are
 * not unless the switch is on, open shifts have nobody to check, and a failed read refuses.
 */

type Row = Record<string, unknown>

function fakeAdmin(world: { employees: Row[]; records: Row[]; setting?: unknown; employeesError?: boolean; recordsError?: boolean }) {
  const from = (table: string) => {
    const c: Record<string, unknown> = {}
    const answer = (): { data: unknown; error: unknown } => {
      if (table === 'employees') return world.employeesError ? { data: null, error: { code: 'x', message: 'down' } } : { data: world.employees, error: null }
      if (table === 'employee_right_to_work') return world.recordsError ? { data: null, error: { code: 'x', message: 'down' } } : { data: world.records, error: null }
      if (table === 'system_settings') return { data: world.setting === undefined ? null : { value: world.setting, updated_at: null }, error: null }
      throw new Error(`Unexpected table ${table}`)
    }
    c.select = () => c
    c.eq = () => c
    c.in = () => c
    c.maybeSingle = async () => answer()
    c.then = (resolve: (value: unknown) => unknown) => Promise.resolve(answer()).then(resolve)
    return c
  }
  return { from } as never
}

const person = (id: string, name: string, onboarded: string): Row => ({
  employee_id: id, first_name: name, last_name: 'Test', preferred_name: null, status: 'Active', employment_end_date: null,
  onboarding_completed_at: onboarded, created_at: onboarded,
})
const check = (id: string): Row => ({ employee_id: id, check_method: 'manual', verification_date: '2026-12-14', document_expiry_date: null })

const NEW = '2026-12-14T09:00:00Z'
const OLD = '2026-04-01T09:00:00Z'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('shiftWithoutRightToWorkRefusal', () => {
  it('passes when there is nobody to check (open shifts)', async () => {
    expect(await shiftWithoutRightToWorkRefusal(fakeAdmin({ employees: [], records: [] }), [null, undefined])).toBeNull()
  })

  it('refuses a new starter with no check, in the owner\'s words', async () => {
    const admin = fakeAdmin({ employees: [person('a', 'Sam', NEW)], records: [] })
    expect(await shiftWithoutRightToWorkRefusal(admin, ['a'])).toBe(
      'No right to work check recorded for Sam. Record it on their employee page first.',
    )
  })

  it('passes a new starter once the check is recorded', async () => {
    const admin = fakeAdmin({ employees: [person('a', 'Sam', NEW)], records: [check('a')] })
    expect(await shiftWithoutRightToWorkRefusal(admin, ['a'])).toBeNull()
  })

  it('does not refuse existing staff with no check while the switch is off', async () => {
    const admin = fakeAdmin({ employees: [person('b', 'Old', OLD)], records: [] })
    expect(await shiftWithoutRightToWorkRefusal(admin, ['b'])).toBeNull()
  })

  it('refuses existing staff with no check when the switch is on', async () => {
    const admin = fakeAdmin({ employees: [person('b', 'Old', OLD)], records: [], setting: { value: true } })
    expect(await shiftWithoutRightToWorkRefusal(admin, ['b'])).toContain('No right to work check recorded for Old')
  })

  it('names everyone blocked in one refusal, once each', async () => {
    const admin = fakeAdmin({ employees: [person('a', 'Zed', NEW), person('c', 'Amy', NEW), person('d', 'Fine', NEW)], records: [check('d')] })
    expect(await shiftWithoutRightToWorkRefusal(admin, ['a', 'c', 'd', 'a'])).toBe(
      'No right to work check recorded for Amy, Zed. Record it on their employee pages first.',
    )
  })

  it('refuses, saving nothing, when the records cannot be read', async () => {
    const admin = fakeAdmin({ employees: [person('a', 'Sam', NEW)], records: [], recordsError: true })
    expect(await shiftWithoutRightToWorkRefusal(admin, ['a'])).toBe('Could not check right to work records. Please try again. Nothing was saved.')
  })
})
