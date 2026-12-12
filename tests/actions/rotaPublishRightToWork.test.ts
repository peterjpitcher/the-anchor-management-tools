import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', () => ({ after: vi.fn((fn: () => void) => fn()) }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn(async () => true) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/rota/send-rota-emails', () => ({ sendRotaWeekEmails: vi.fn(), sendRotaWeekChangeEmails: vi.fn() }))
vi.mock('@/lib/rota/last-working-day-guard', () => ({ shiftAfterLastWorkingDayRefusal: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/rota/right-to-work-guard', () => ({ shiftWithoutRightToWorkRefusal: vi.fn() }))
vi.mock('@/lib/employees/right-to-work-loader', () => ({ loadRightToWorkVerdicts: vi.fn(), loadRightToWorkVerdictsByIds: vi.fn() }))

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { shiftWithoutRightToWorkRefusal } from '@/lib/rota/right-to-work-guard'
import { publishRotaWeek } from '@/app/actions/rota'

/** Publishing refuses while anyone on the week has no recorded right to work check (owner decision, 12 December 2026). */

const rpc = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  const shifts = [
    { id: 's1', employee_id: 'emp-a', is_open_shift: false, status: 'scheduled' },
    { id: 's2', employee_id: null, is_open_shift: true, status: 'scheduled' },
    { id: 's3', employee_id: 'emp-sick', is_open_shift: false, status: 'sick' },
  ]
  const client = {
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'u1' } } })) },
    from: vi.fn((table: string) => {
      const c: Record<string, unknown> = {}
      c.select = () => c
      c.eq = () => c
      c.neq = async () => ({ data: shifts, error: null })
      c.single = async () => ({ data: { week_start: '2026-12-14', status: 'draft' }, error: null })
      if (table !== 'rota_weeks' && table !== 'rota_shifts') throw new Error(`Unexpected table ${table}`)
      return c
    }),
    rpc,
  }
  vi.mocked(createClient).mockResolvedValue(client as never)
  vi.mocked(createAdminClient).mockReturnValue({ from: vi.fn(), rpc } as never)
})

describe('publishRotaWeek and right to work', () => {
  it('refuses with the guard\'s message and publishes nothing', async () => {
    vi.mocked(shiftWithoutRightToWorkRefusal).mockResolvedValue('No right to work check recorded for Sam. Record it on their employee page first.')
    const result = await publishRotaWeek('week-1')
    expect(result).toEqual({ success: false, error: 'No right to work check recorded for Sam. Record it on their employee page first.' })
    // Only named, working people are checked: not the open shift and not the sick one.
    expect(shiftWithoutRightToWorkRefusal).toHaveBeenCalledWith(expect.anything(), ['emp-a'])
    expect(rpc).not.toHaveBeenCalled()
  })
})
